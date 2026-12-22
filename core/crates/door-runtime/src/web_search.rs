use crate::prompt::load_web_search_prompt;
use crate::runtime::NodeRuntime;
use crate::system_tools::req_str;
use async_trait::async_trait;
use door_proto::{
    DoorError, DoorResult, Tool, ToolContext, ToolDefinition, ToolDisplay, ToolExposure,
    ToolOutput, WebSearchConfig,
};
use futures::future::join_all;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderValue, LOCATION, USER_AGENT};
use reqwest::{Client, Url, redirect};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{OnceLock, Weak};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GEMINI_API_KEY_ENV: &str = "GEMINI_API_KEY";
const DEFAULT_GEMINI_THINKING_LEVEL: &str = "minimal";
const REDIRECT_PREFIX: &str = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const MAX_PROVIDER_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const USER_AGENT_VALUE: &str = "door-web-search";

static WEB_SEARCH_CLIENT: OnceLock<Client> = OnceLock::new();

fn http_client() -> &'static Client {
    WEB_SEARCH_CLIENT.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(redirect::Policy::none())
            .build()
            .expect("failed to build web_search HTTP client")
    })
}

/// Built-in eager tool for running a Gemini `generateContent` call with native
/// `google_search` grounding when `[web_search] enabled = true`.
pub struct WebSearchTool {
    runtime: Weak<NodeRuntime>,
}

impl WebSearchTool {
    pub fn new(runtime: Weak<NodeRuntime>) -> Self {
        Self { runtime }
    }
}

#[derive(Debug, Deserialize)]
struct GenerateContentResponse {
    #[serde(default)]
    candidates: Vec<Candidate>,
    error: Option<GeminiErrorBody>,
}

#[derive(Debug, Deserialize)]
struct GeminiErrorBody {
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Candidate {
    content: Option<CandidateContent>,
    #[serde(rename = "groundingMetadata")]
    grounding_metadata: Option<GroundingMetadata>,
}

#[derive(Debug, Deserialize)]
struct CandidateContent {
    #[serde(default)]
    parts: Vec<CandidatePart>,
}

#[derive(Debug, Deserialize)]
struct CandidatePart {
    text: Option<String>,
    #[serde(default)]
    thought: bool,
}

#[derive(Debug, Deserialize)]
struct GroundingMetadata {
    #[serde(rename = "groundingChunks", default)]
    grounding_chunks: Vec<GroundingChunk>,
}

#[derive(Debug, Deserialize)]
struct GroundingChunk {
    web: Option<GroundingWeb>,
}

#[derive(Debug, Deserialize)]
struct GroundingWeb {
    uri: Option<String>,
    title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WebSearchSource {
    title: String,
    url: String,
}

#[async_trait]
impl Tool for WebSearchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "web_search".to_string(),
            description: "Performs a web search for a given query. Returns a summary of relevant information with URL citations.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query"
                    },
                    "domain": {
                        "type": "string",
                        "description": "Optional domain to recommend the search prioritize"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let query = match req_str(&args, "query") {
            Ok(q) => q.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };
        let domain = args
            .get("domain")
            .and_then(Value::as_str)
            .and_then(normalize_domain);

        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;

        let cfg = rt.config_snapshot();
        if !cfg.web_search.enabled {
            return Ok(ToolOutput::error(
                "web_search is disabled. Enable [web_search] in ~/.config/door/config.toml (enabled = true, provider = \"...\", model = \"...\").",
            ));
        }

        let (endpoint_url, api_key) = match resolve_endpoint_and_key(&rt, &cfg.web_search) {
            Ok(pair) => pair,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        let system_prompt = load_web_search_prompt(&rt.paths().config_dir);
        let input = match domain {
            Some(ref d) => format!("{query}\n\nPrioritize results from domain: {d}"),
            None => query,
        };

        let mut body = json!({
            "systemInstruction": {
                "parts": [{ "text": system_prompt }]
            },
            "contents": [{
                "role": "user",
                "parts": [{ "text": input }]
            }],
            "tools": [{ "google_search": {} }]
        });
        if let Some(level) = resolve_thinking_level(cfg.web_search.thinking_level.as_deref()) {
            body["generationConfig"] = json!({
                "thinkingConfig": {
                    "thinkingLevel": level
                }
            });
        }

        let timeout = Duration::from_millis(cfg.web_search.timeout_ms.max(1));
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(USER_AGENT, HeaderValue::from_static(USER_AGENT_VALUE));
        if let Some(ref key) = api_key {
            match HeaderValue::from_str(key) {
                Ok(val) => {
                    headers.insert("x-goog-api-key", val);
                }
                Err(_) => {
                    return Ok(ToolOutput::error(
                        "web_search API key contains invalid HTTP header characters.",
                    ));
                }
            }
        }

        let request_fut = async {
            let mut resp = http_client()
                .post(&endpoint_url)
                .headers(headers)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("web_search request failed: {e}"))?;

            let status = resp.status();
            let raw = read_bounded_body(&mut resp, MAX_PROVIDER_RESPONSE_BYTES).await?;
            Ok::<_, String>((status, raw))
        };

        let (status, raw_text) = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(DoorError::Aborted),
            res = tokio::time::timeout(timeout, request_fut) => match res {
                Ok(Ok(pair)) => pair,
                Ok(Err(msg)) => return Ok(ToolOutput::error(msg)),
                Err(_) => {
                    return Ok(ToolOutput::error(format!(
                        "web_search request failed: timed out after {}ms",
                        timeout.as_millis()
                    )));
                }
            }
        };

        if status.is_redirection() {
            return Ok(ToolOutput::error(format!(
                "web_search provider returned unexpected redirect HTTP {}",
                status.as_u16()
            )));
        }

        if !status.is_success() {
            let detail = serde_json::from_str::<GenerateContentResponse>(&raw_text)
                .ok()
                .and_then(|parsed| parsed.error)
                .and_then(|err| err.message)
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| raw_text.clone());
            return Ok(ToolOutput::error(format!(
                "web_search provider HTTP {}: {}",
                status.as_u16(),
                sanitize_diagnostic(&detail, 300)
            )));
        }

        let parsed: GenerateContentResponse = match serde_json::from_str(&raw_text) {
            Ok(p) => p,
            Err(_) => {
                return Ok(ToolOutput::error(format!(
                    "web_search received non-JSON response (HTTP {}): {}",
                    status.as_u16(),
                    sanitize_diagnostic(&raw_text, 300)
                )));
            }
        };

        let (answer, raw_sources) = extract_answer_and_sources(&parsed);
        let redirect_timeout = Duration::from_millis(cfg.web_search.redirect_timeout_ms.max(1));
        let sources = collect_sources(
            http_client(),
            raw_sources,
            cfg.web_search.resolve_redirects,
            redirect_timeout,
            cfg.web_search.max_redirect_resolves,
            &ctx.cancel,
        )
        .await;

        if answer.is_empty() && sources.is_empty() {
            return Ok(ToolOutput::error("web_search returned an empty response."));
        }

        let formatted = format_result(&answer, &sources);
        Ok(ToolOutput::text(formatted).with_display(ToolDisplay::Markdown))
    }
}

fn resolve_endpoint_and_key(
    rt: &NodeRuntime,
    cfg: &WebSearchConfig,
) -> Result<(String, Option<String>), String> {
    let model = cfg
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "web_search is enabled but no model is configured. Set web_search.model in config.toml."
                .to_string()
        })?;

    let explicit_endpoint = cfg
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let provider = cfg
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(provider_name) = provider {
        let catalog = rt.catalog_snapshot();
        let resolved = catalog.resolve(provider_name, model).map_err(|err| {
            format!("web_search model resolution failed for {provider_name}/{model}: {err}")
        })?;
        let base_url = match explicit_endpoint {
            Some(ep) => ep.to_string(),
            None => normalize_provider_gemini_base_url(&resolved.base_url),
        };
        let api_key = resolved
            .api_key
            .filter(|k| !k.trim().is_empty())
            .or_else(|| {
                cfg.api_key_env
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|env_name| std::env::var(env_name).ok())
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty())
            });
        let url = build_generate_content_url(&base_url, model);
        return Ok((url, api_key));
    }

    let base_url = explicit_endpoint.unwrap_or(DEFAULT_GEMINI_BASE_URL);
    let env_name = cfg
        .api_key_env
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GEMINI_API_KEY_ENV);
    let api_key = std::env::var(env_name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            format!(
                "Missing API key for web_search. Set {env_name} or configure web_search.provider in config.toml."
            )
        })?;

    let url = build_generate_content_url(base_url, model);
    Ok((url, Some(api_key)))
}

fn normalize_provider_gemini_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/v1beta") || trimmed.ends_with("/v1alpha") {
        trimmed.to_string()
    } else if let Some(prefix) = trimmed.strip_suffix("/v1") {
        format!("{prefix}/v1beta")
    } else {
        format!("{trimmed}/v1beta")
    }
}

fn build_generate_content_url(base_url: &str, model: &str) -> String {
    let trimmed_base = base_url.trim().trim_end_matches('/');
    if trimmed_base.contains(":generateContent") {
        return trimmed_base.to_string();
    }
    let clean_model = model.trim().trim_start_matches("models/");
    let encoded_model = clean_model
        .split('/')
        .map(percent_encode_path_segment)
        .collect::<Vec<_>>()
        .join("/");
    format!("{trimmed_base}/models/{encoded_model}:generateContent")
}

fn percent_encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for byte in seg.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn normalize_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://") {
        &trimmed[8..]
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("http://") {
        &trimmed[7..]
    } else {
        trimmed
    };
    let host = without_scheme.split('/').next().unwrap_or("").trim();
    if host.is_empty() {
        None
    } else {
        Some(host.to_string())
    }
}

fn resolve_thinking_level(raw: Option<&str>) -> Option<&'static str> {
    match raw.map(str::trim) {
        None => Some(DEFAULT_GEMINI_THINKING_LEVEL),
        Some("") | Some("off") | Some("none") => None,
        Some("minimal") => Some("minimal"),
        Some("low") => Some("low"),
        Some("medium") => Some("medium"),
        Some("high") => Some("high"),
        Some(_) => Some(DEFAULT_GEMINI_THINKING_LEVEL),
    }
}

async fn read_bounded_body(resp: &mut reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("web_search response read failed: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "web_search response exceeded {max_bytes} byte limit"
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn sanitize_diagnostic(text: &str, max_chars: usize) -> String {
    let mut cleaned = String::new();
    let mut prev_ws = false;
    for ch in text.chars() {
        let is_ctrl_or_ws = ch.is_control() || ch.is_whitespace();
        if is_ctrl_or_ws {
            if !prev_ws && !cleaned.is_empty() {
                cleaned.push(' ');
                prev_ws = true;
            }
        } else {
            cleaned.push(ch);
            prev_ws = false;
        }
        if cleaned.chars().count() >= max_chars {
            break;
        }
    }
    cleaned.trim().to_string()
}

fn extract_answer_and_sources(resp: &GenerateContentResponse) -> (String, Vec<WebSearchSource>) {
    let Some(candidate) = resp.candidates.first() else {
        return (String::new(), Vec::new());
    };

    let mut answer = String::new();
    if let Some(ref content) = candidate.content {
        for part in &content.parts {
            if !part.thought
                && let Some(ref text) = part.text
            {
                answer.push_str(text);
            }
        }
    }

    let mut sources = Vec::new();
    if let Some(ref gm) = candidate.grounding_metadata {
        for chunk in &gm.grounding_chunks {
            if let Some(ref web) = chunk.web
                && let Some(uri) = web.uri.as_deref().map(str::trim).filter(|u| !u.is_empty())
            {
                let title = web
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .unwrap_or(uri)
                    .to_string();
                sources.push(WebSearchSource {
                    title,
                    url: uri.to_string(),
                });
            }
        }
    }

    (answer.trim().to_string(), sources)
}

fn unique_sources(items: Vec<WebSearchSource>) -> Vec<WebSearchSource> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if !item.url.is_empty() && seen.insert(item.url.clone()) {
            out.push(item);
        }
    }
    out
}

pub(crate) fn is_safe_public_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(raw_host);
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => !is_private_ipv4(ip),
        Ok(IpAddr::V6(ip)) => !is_private_ipv6(ip),
        Err(_) => !is_private_domain(host),
    }
}

fn is_private_domain(domain: &str) -> bool {
    let host = domain.trim_end_matches('.').to_ascii_lowercase();
    host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 0
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_unspecified()
        || (a == 100 && (64..=127).contains(&b))
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    let seg0 = ip.segments()[0];
    // Unique local (fc00::/7) or link-local (fe80::/10)
    if (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80 {
        return true;
    }
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible
    ip.to_ipv4_mapped().is_some() || ip.to_ipv4().is_some()
}

async fn resolve_redirect_url(
    client: &Client,
    uri: &str,
    redirect_prefix: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Option<String> {
    if !is_safe_public_url(uri) {
        return None;
    }
    if !uri.starts_with(redirect_prefix) {
        return Some(uri.to_string());
    }

    let probe = async {
        client
            .head(uri)
            .header(USER_AGENT, USER_AGENT_VALUE)
            .send()
            .await
    };

    let resp = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Some(uri.to_string()),
        res = tokio::time::timeout(timeout, probe) => match res {
            Ok(Ok(r)) => r,
            _ => return Some(uri.to_string()),
        }
    };

    if resp.status().is_redirection()
        && let Some(location) = resp
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return is_safe_public_url(location).then(|| location.to_string());
    }

    Some(uri.to_string())
}

async fn collect_sources(
    client: &Client,
    raw_sources: Vec<WebSearchSource>,
    resolve_redirects: bool,
    redirect_timeout: Duration,
    max_redirect_resolves: usize,
    cancel: &CancellationToken,
) -> Vec<WebSearchSource> {
    let unique_raw = unique_sources(raw_sources);
    if unique_raw.is_empty() {
        return Vec::new();
    }

    let resolved: Vec<WebSearchSource> = if resolve_redirects {
        let futs = unique_raw.into_iter().enumerate().map(|(idx, entry)| async move {
            if idx >= max_redirect_resolves {
                return is_safe_public_url(&entry.url).then_some(entry);
            }
            let url = resolve_redirect_url(
                client,
                &entry.url,
                REDIRECT_PREFIX,
                redirect_timeout,
                cancel,
            )
            .await?;
            Some(WebSearchSource {
                title: entry.title,
                url,
            })
        });
        join_all(futs).await.into_iter().flatten().collect()
    } else {
        unique_raw
            .into_iter()
            .filter(|entry| is_safe_public_url(&entry.url))
            .collect()
    };

    unique_sources(resolved)
}

fn escape_markdown_label(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut prev_nl = false;
    for ch in title.chars() {
        match ch {
            '\r' | '\n' => {
                if !prev_nl {
                    out.push(' ');
                    prev_nl = true;
                }
            }
            '\\' | '[' | ']' => {
                prev_nl = false;
                out.push('\\');
                out.push(ch);
            }
            _ => {
                prev_nl = false;
                out.push(ch);
            }
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "source".to_string()
    } else {
        trimmed.to_string()
    }
}

fn encode_markdown_url(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            ' ' => out.push_str("%20"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            '"' => out.push_str("%22"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_result(answer: &str, sources: &[WebSearchSource]) -> String {
    let body = if answer.is_empty() {
        "No search results returned."
    } else {
        answer
    };
    if sources.is_empty() {
        return body.to_string();
    }
    let lines = sources
        .iter()
        .map(|s| {
            format!(
                "- [{}]({})",
                escape_markdown_label(&s.title),
                encode_markdown_url(&s.url)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("{body}\n\nSources:\n{lines}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_domain() {
        assert_eq!(normalize_domain("https://docs.rs/tokio/latest"), Some("docs.rs".to_string()));
        assert_eq!(normalize_domain("HTTP://Example.COM/foo"), Some("Example.COM".to_string()));
        assert_eq!(normalize_domain("  rust-lang.org  "), Some("rust-lang.org".to_string()));
        assert_eq!(normalize_domain("   "), None);
    }

    #[test]
    fn test_build_generate_content_url() {
        assert_eq!(
            build_generate_content_url("http://127.0.0.1:8080/v1beta", "google/gemini-3.5-flash-lite"),
            "http://127.0.0.1:8080/v1beta/models/google/gemini-3.5-flash-lite:generateContent"
        );
        assert_eq!(
            build_generate_content_url("https://generativelanguage.googleapis.com/v1beta/", "models/gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            normalize_provider_gemini_base_url("http://127.0.0.1:8080"),
            "http://127.0.0.1:8080/v1beta"
        );
        assert_eq!(
            normalize_provider_gemini_base_url("http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1beta"
        );
        assert_eq!(
            normalize_provider_gemini_base_url("http://127.0.0.1:8080/v1beta"),
            "http://127.0.0.1:8080/v1beta"
        );
    }

    #[test]
    fn test_is_safe_public_url() {
        assert!(is_safe_public_url("https://doc.rust-lang.org/book/"));
        assert!(is_safe_public_url("http://1.1.1.1/test"));
        assert!(!is_safe_public_url("http://127.0.0.1/secret"));
        assert!(!is_safe_public_url("http://localhost:8080"));
        assert!(!is_safe_public_url("http://foo.local/bar"));
        assert!(!is_safe_public_url("http://192.168.1.1:8080"));
        assert!(!is_safe_public_url("http://10.0.0.1"));
        assert!(!is_safe_public_url("http://169.254.169.254/latest/meta-data/"));
        assert!(!is_safe_public_url("http://100.64.0.1"));
        assert!(!is_safe_public_url("http://[::1]/"));
        assert!(!is_safe_public_url("http://[::ffff:127.0.0.1]/"));
        assert!(!is_safe_public_url("https://user:pass@example.com"));
        assert!(!is_safe_public_url("file:///etc/passwd"));
    }

    #[test]
    fn test_extract_and_format_skips_thoughts_and_escapes_sources() {
        let parsed: GenerateContentResponse = serde_json::from_value(json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "internal thinking", "thought": true },
                        { "text": "Rust 1.89 adds edition 2024 improvements." }
                    ]
                },
                "groundingMetadata": {
                    "groundingChunks": [
                        { "web": { "uri": "https://blog.rust-lang.org/2025/rust-1.89", "title": "Rust [1.89]\nBlog" } },
                        { "web": { "uri": "https://blog.rust-lang.org/2025/rust-1.89", "title": "Duplicate" } },
                        { "web": { "uri": "http://127.0.0.1/internal", "title": "Private" } }
                    ]
                }
            }]
        }))
        .unwrap();

        let (answer, raw_sources) = extract_answer_and_sources(&parsed);
        assert_eq!(answer, "Rust 1.89 adds edition 2024 improvements.");
        let filtered: Vec<WebSearchSource> = unique_sources(raw_sources)
            .into_iter()
            .filter(|s| is_safe_public_url(&s.url))
            .collect();
        let formatted = format_result(&answer, &filtered);
        assert_eq!(
            formatted,
            "Rust 1.89 adds edition 2024 improvements.\n\nSources:\n- [Rust \\[1.89\\] Blog](https://blog.rust-lang.org/2025/rust-1.89)"
        );
    }
}
