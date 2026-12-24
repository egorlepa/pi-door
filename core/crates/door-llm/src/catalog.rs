use crate::util::{
    apply_extra_headers, clamp_thinking_level, join_v1_endpoint, llm_error, wildcard_match,
};
use door_proto::{
    DefaultModelRef, DoorConfig, DoorError, DoorResult, DraftModelOption, DraftModelsResponse,
    LlmMessage, LlmRequest, ModelConfig, ModelRef, ProtocolRoute, ProviderConfig, ProvidersConfig,
    TokenUsage, ToolDefinition, WireProtocol,
};
use reqwest::Client;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

const DEFAULT_CONTEXT_WINDOW: usize = 128_000;
const DEFAULT_MAX_TOKENS: u32 = 16_384;
const DEFAULT_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(3);

/// Per-token pricing in USD per 1M tokens.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ModelPricing {
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub cache_read_per_million: Option<f64>,
    pub cache_write_per_million: Option<f64>,
}

impl ModelPricing {
    /// Estimates cost in USD for the given `TokenUsage` if at least one rate is configured.
    pub fn estimate_cost(&self, usage: &TokenUsage) -> Option<f64> {
        let pairs = [
            (usage.input, self.input_per_million),
            (usage.output, self.output_per_million),
            (usage.cache_read, self.cache_read_per_million),
            (usage.cache_write, self.cache_write_per_million),
        ];
        if pairs.iter().all(|(_, r)| r.is_none()) {
            return None;
        }
        Some(
            pairs
                .into_iter()
                .filter_map(|(tokens, rate)| rate.map(|r| (tokens as f64 / 1_000_000.0) * r))
                .sum(),
        )
    }
}

/// Model metadata discovered dynamically from a provider's `/v1/models` endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredModel {
    pub id: String,
    pub name: Option<String>,
    pub reasoning: Option<bool>,
    pub thinking_levels: Option<Vec<String>>,
    pub context_window: Option<usize>,
    pub max_tokens: Option<u32>,
}

/// Fully resolved model configuration ready to construct an `LlmRequest`.
#[derive(Clone, PartialEq)]
pub struct ResolvedModel {
    pub provider: String,
    pub model_id: String,
    pub name: Option<String>,
    pub protocol: WireProtocol,
    pub base_url: String,
    pub api_key: Option<String>,
    pub extra_headers: HashMap<String, String>,
    pub supports_mid_convo_system_messages: bool,
    pub context_window: usize,
    pub max_tokens: u32,
    pub reasoning: bool,
    pub thinking_levels: Vec<String>,
    pub pricing: ModelPricing,
}

impl fmt::Debug for ResolvedModel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut header_keys: Vec<&str> = self.extra_headers.keys().map(String::as_str).collect();
        header_keys.sort_unstable();
        f.debug_struct("ResolvedModel")
            .field("provider", &self.provider)
            .field("model_id", &self.model_id)
            .field("name", &self.name)
            .field("protocol", &self.protocol)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("extra_headers", &header_keys)
            .field("supports_mid_convo_system_messages", &self.supports_mid_convo_system_messages)
            .field("context_window", &self.context_window)
            .field("max_tokens", &self.max_tokens)
            .field("reasoning", &self.reasoning)
            .field("thinking_levels", &self.thinking_levels)
            .field("pricing", &self.pricing)
            .finish()
    }
}

impl ResolvedModel {
    /// Builds an `LlmRequest` using this model's resolved transport parameters.
    pub fn into_request(
        &self,
        system_prompt: String,
        messages: Vec<LlmMessage>,
        tools: Vec<ToolDefinition>,
        thinking_level: &str,
        cache_key: Option<String>,
    ) -> LlmRequest {
        LlmRequest {
            provider: self.provider.clone(),
            model_id: self.model_id.clone(),
            protocol: self.protocol,
            base_url: self.base_url.clone(),
            api_key: self.api_key.clone(),
            extra_headers: self.extra_headers.clone(),
            system_prompt,
            messages,
            tools,
            thinking_level: clamp_thinking_level(&self.thinking_levels, thinking_level),
            reasoning: self.reasoning,
            max_tokens: self.max_tokens,
            supports_mid_convo_system_messages: self.supports_mid_convo_system_messages,
            cache_key,
        }
    }

    /// Converts this resolved model into a `ModelRef` DTO.
    pub fn to_model_ref(&self) -> ModelRef {
        ModelRef {
            provider: self.provider.clone(),
            id: self.model_id.clone(),
            name: self.name.clone(),
            reasoning: Some(self.reasoning),
            context_window: Some(self.context_window),
            max_tokens: Some(self.max_tokens),
        }
    }
}

/// Provider and model catalog supporting static TOML config and optional live `/v1/models` discovery.
#[derive(Debug, Clone)]
pub struct ModelCatalog {
    config: ProvidersConfig,
    discovered: HashMap<String, Vec<DiscoveredModel>>,
}

impl Default for ModelCatalog {
    fn default() -> Self {
        Self::default_magpie()
    }
}

fn route(
    pattern: &str,
    protocol: WireProtocol,
    levels: &[&str],
    context_window: usize,
    max_tokens: u32,
) -> ProtocolRoute {
    ProtocolRoute {
        pattern: pattern.to_string(),
        protocol,
        base_url: None,
        reasoning: Some(true),
        thinking_levels: Some(levels.iter().map(|s| (*s).to_string()).collect()),
        context_window: Some(context_window),
        max_tokens: Some(max_tokens),
    }
}

impl ModelCatalog {
    /// Creates a `ModelCatalog` from an explicit `ProvidersConfig`.
    pub fn new(config: ProvidersConfig) -> Self {
        Self { config, discovered: HashMap::new() }
    }

    /// Returns a default catalog configured for a local `magpie` gateway on `http://127.0.0.1:3425`.
    pub fn default_magpie() -> Self {
        let mut providers = HashMap::new();
        providers.insert(
            "magpie".to_string(),
            ProviderConfig {
                base_url: "http://127.0.0.1:3425".to_string(),
                default_protocol: WireProtocol::OpenaiCompletions,
                api_key_env: None,
                api_key_cmd: None,
                headers: HashMap::new(),
                supports_mid_convo_system_messages: true,
                discover_models: true,
                protocol_routes: vec![
                    route("*agy-cli/*", WireProtocol::AnthropicMessages, &["off", "low", "medium", "high", "xhigh"], 1_000_000, 65_536),
                    route("*claude*", WireProtocol::AnthropicMessages, &["off", "low", "medium", "high", "max"], 200_000, 32_768),
                    route("*codex/*", WireProtocol::OpenaiResponses, &["off", "low", "medium", "high", "xhigh"], 400_000, 32_768),
                    route("*openai/*", WireProtocol::OpenaiResponses, &["off", "low", "medium", "high"], 200_000, 32_768),
                ],
                models: Vec::new(),
            },
        );
        Self::new(ProvidersConfig { providers })
    }

    /// Parses a `ModelCatalog` from TOML text matching `ProvidersConfig`.
    pub fn from_toml_str(input: &str) -> DoorResult<Self> {
        let cfg: ProvidersConfig = toml::from_str(input).map_err(|e| {
            DoorError::InvalidArgument(format!("failed to parse providers TOML: {e}"))
        })?;
        Ok(Self::new(cfg))
    }

    /// Loads a `ModelCatalog` from a TOML file.
    pub fn from_toml_file(path: &Path) -> DoorResult<Self> {
        Self::from_toml_str(&std::fs::read_to_string(path)?)
    }

    /// Loads a `ModelCatalog` from `path` if it exists, or returns `default_magpie()`.
    pub fn load_or_default(path: &Path) -> DoorResult<Self> {
        if path.exists() { Self::from_toml_file(path) } else { Ok(Self::default_magpie()) }
    }

    /// Returns the underlying `ProvidersConfig`.
    pub fn config(&self) -> &ProvidersConfig {
        &self.config
    }

    /// Injects or replaces discovered models for a provider.
    pub fn set_discovered(&mut self, provider: impl Into<String>, models: Vec<DiscoveredModel>) {
        self.discovered.insert(provider.into(), models);
    }

    /// Probes `/v1/models` on all providers with `discover_models = true`.
    /// Offline or failing providers are logged and fall back to static `models`.
    pub async fn discover(&mut self, client: &Client) {
        self.discover_with_timeout(client, DEFAULT_DISCOVERY_TIMEOUT).await;
    }

    /// Probes `/v1/models` with a custom per-provider HTTP timeout.
    pub async fn discover_with_timeout(&mut self, client: &Client, timeout: Duration) {
        let targets: Vec<(String, ProviderConfig)> = self
            .config
            .providers
            .iter()
            .filter(|(_, cfg)| cfg.discover_models)
            .map(|(name, cfg)| (name.clone(), cfg.clone()))
            .collect();

        for (provider_name, provider_cfg) in targets {
            let url = join_v1_endpoint(&provider_cfg.base_url, "models");
            let mut headers = HeaderMap::new();

            match resolve_api_key(&provider_name, &provider_cfg) {
                Ok(Some(key)) => {
                    if let Ok(val) = HeaderValue::from_str(&format!("Bearer {key}")) {
                        headers.insert(AUTHORIZATION, val);
                    }
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(provider = %provider_name, error = %err, "skipping auth header for model discovery");
                }
            }
            if let Err(err) = apply_extra_headers(&mut headers, &provider_cfg.headers, &provider_name) {
                tracing::warn!(provider = %provider_name, error = %err, "skipping invalid header for model discovery");
            }

            let resp = match client.get(&url).headers(headers).timeout(timeout).send().await {
                Ok(r) if r.status().is_success() => r,
                Ok(r) => {
                    tracing::warn!(provider = %provider_name, url = %url, status = r.status().as_u16(), "model discovery returned non-success status; falling back to static models");
                    continue;
                }
                Err(err) => {
                    tracing::warn!(provider = %provider_name, url = %url, error = %err, "model discovery request failed; falling back to static models");
                    continue;
                }
            };

            match resp.json::<Value>().await {
                Ok(payload) => {
                    let parsed = parse_discovered_models(&payload);
                    if !parsed.is_empty() {
                        self.discovered.insert(provider_name, parsed);
                    }
                }
                Err(err) => {
                    tracing::warn!(provider = %provider_name, error = %err, "failed to parse /v1/models JSON; falling back to static models");
                }
            }
        }
    }

    /// Resolves `(provider, model_id)` to a full `ResolvedModel`, including API key resolution.
    pub fn resolve(&self, provider: &str, model_id: &str) -> DoorResult<ResolvedModel> {
        let provider_cfg = self
            .config
            .providers
            .get(provider)
            .ok_or_else(|| DoorError::NotFound(format!("unknown provider: {provider}")))?;
        let api_key = resolve_api_key(provider, provider_cfg)?;
        Ok(self.resolve_metadata(provider, provider_cfg, model_id, api_key))
    }

    fn resolve_metadata(
        &self,
        provider: &str,
        provider_cfg: &ProviderConfig,
        model_id: &str,
        api_key: Option<String>,
    ) -> ResolvedModel {
        let sm: Option<&ModelConfig> = provider_cfg.models.iter().find(|m| m.id == model_id);
        let dm: Option<&DiscoveredModel> = self
            .discovered
            .get(provider)
            .and_then(|list| list.iter().find(|m| m.id == model_id));
        let rt: Option<&ProtocolRoute> = provider_cfg
            .protocol_routes
            .iter()
            .find(|r| wildcard_match(&r.pattern, model_id));

        let protocol = sm
            .and_then(|m| m.protocol)
            .or_else(|| rt.map(|r| r.protocol))
            .unwrap_or(provider_cfg.default_protocol);
        let base_url = sm
            .and_then(|m| m.base_url.clone())
            .or_else(|| rt.and_then(|r| r.base_url.clone()))
            .unwrap_or_else(|| provider_cfg.base_url.clone());
        let name = sm.and_then(|m| m.name.clone()).or_else(|| dm.and_then(|d| d.name.clone()));

        let explicit_levels = sm
            .and_then(|m| m.thinking_levels.clone())
            .or_else(|| rt.and_then(|r| r.thinking_levels.clone()))
            .or_else(|| dm.and_then(|d| d.thinking_levels.clone()));
        let inferred_reasoning = rt
            .and_then(|r| r.reasoning)
            .or_else(|| dm.and_then(|d| d.reasoning));
        let reasoning = match sm {
            Some(m) if m.reasoning => true,
            Some(m) if m.thinking_levels.is_some() => {
                m.thinking_levels.as_ref().is_some_and(|l| l.iter().any(|x| x != "off"))
            }
            Some(_) => inferred_reasoning.unwrap_or(false),
            None => inferred_reasoning
                .or_else(|| explicit_levels.as_ref().map(|l| l.iter().any(|x| x != "off")))
                .unwrap_or(false),
        };

        let mut thinking_levels = match explicit_levels {
            Some(levels) if !levels.is_empty() => levels,
            _ if reasoning => ["off", "low", "medium", "high"].into_iter().map(str::to_string).collect(),
            _ => vec!["off".to_string()],
        };
        if !thinking_levels.iter().any(|l| l == "off") {
            thinking_levels.insert(0, "off".to_string());
        }

        let context_window = sm
            .and_then(|m| m.context_window)
            .or_else(|| rt.and_then(|r| r.context_window))
            .or_else(|| dm.and_then(|d| d.context_window))
            .unwrap_or(DEFAULT_CONTEXT_WINDOW);

        let ctx_u32 = u32::try_from(context_window).unwrap_or(u32::MAX);
        let default_cap = if ctx_u32 <= 4096 {
            (ctx_u32 / 2).max(256).min(ctx_u32.max(1))
        } else {
            ctx_u32.saturating_sub(256).max(256)
        };
        let max_tokens = sm
            .and_then(|m| m.max_tokens)
            .or_else(|| rt.and_then(|r| r.max_tokens))
            .or_else(|| dm.and_then(|d| d.max_tokens))
            .map_or(DEFAULT_MAX_TOKENS.min(default_cap), |m| m.min(ctx_u32.max(1)));

        let pricing = sm
            .map(|m| ModelPricing {
                input_per_million: m.input_cost_per_million,
                output_per_million: m.output_cost_per_million,
                cache_read_per_million: m.cache_read_cost_per_million,
                cache_write_per_million: m.cache_write_cost_per_million,
            })
            .unwrap_or_default();

        ResolvedModel {
            provider: provider.to_string(),
            model_id: model_id.to_string(),
            name,
            protocol,
            base_url,
            api_key,
            extra_headers: provider_cfg.headers.clone(),
            supports_mid_convo_system_messages: provider_cfg.supports_mid_convo_system_messages,
            context_window,
            max_tokens,
            reasoning,
            thinking_levels,
            pricing,
        }
    }

    /// Resolves a raw model reference supporting:
    /// - configured alias (`cfg.model_aliases`),
    /// - `provider/model_id` (when `provider` is a configured provider),
    /// - or bare `model_id` (including slash-bearing model IDs like `remote/agy-cli/gemini-2.5-pro`).
    pub fn resolve_alias(&self, cfg: &DoorConfig, raw: &str) -> (String, String) {
        let mut current = raw.trim().to_string();
        let mut seen = HashSet::new();
        for _ in 0..8 {
            if !seen.insert(current.clone()) {
                break;
            }
            let Some(target) = cfg.model_aliases.get(&current) else {
                break;
            };
            current = target.trim().to_string();
        }

        if let Some((prefix, rest)) = current.split_once('/')
            && self.config.providers.contains_key(prefix)
            && !rest.is_empty()
        {
            return (prefix.to_string(), rest.to_string());
        }
        if self.has_model(&cfg.default_provider, &current) {
            return (cfg.default_provider.clone(), current);
        }

        let mut provider_names: Vec<&String> = self.config.providers.keys().collect();
        provider_names.sort();
        if let Some(p) = provider_names.into_iter().find(|p| self.has_model(p, &current)) {
            return (p.clone(), current);
        }

        if self.config.providers.is_empty()
            && let Some((prefix, rest)) = current.split_once('/')
            && !prefix.is_empty()
            && !rest.is_empty()
            && !rest.contains('/')
        {
            return (prefix.to_string(), rest.to_string());
        }

        (cfg.default_provider.clone(), current)
    }

    fn has_model(&self, provider: &str, model_id: &str) -> bool {
        self.config
            .providers
            .get(provider)
            .is_some_and(|p| p.models.iter().any(|m| m.id == model_id))
            || self
                .discovered
                .get(provider)
                .is_some_and(|list| list.iter().any(|m| m.id == model_id))
    }

    /// Builds a `DraftModelsResponse` for the UI model picker, applying `enabled_models`
    /// filtering, `per_model_thinking` overrides, and clamping `default_thinking_level`.
    pub fn to_draft_models_response(&self, cfg: &DoorConfig) -> DraftModelsResponse {
        let mut provider_names: Vec<&String> = self.config.providers.keys().collect();
        provider_names.sort();
        let mut options = Vec::new();

        for provider_name in provider_names {
            let Some(provider_cfg) = self.config.providers.get(provider_name) else {
                continue;
            };
            let mut seen_ids = HashSet::new();
            let mut model_ids: Vec<String> = provider_cfg
                .models
                .iter()
                .filter(|m| seen_ids.insert(m.id.clone()))
                .map(|m| m.id.clone())
                .collect();
            if let Some(disc) = self.discovered.get(provider_name) {
                let mut extra: Vec<&str> = disc
                    .iter()
                    .filter(|d| !seen_ids.contains(&d.id))
                    .map(|d| d.id.as_str())
                    .collect();
                extra.sort_unstable();
                model_ids.extend(
                    extra
                        .into_iter()
                        .filter(|id| seen_ids.insert((*id).to_string()))
                        .map(ToString::to_string),
                );
            }

            for model_id in model_ids {
                if !is_model_enabled(&cfg.enabled_models, provider_name, &model_id) {
                    continue;
                }
                let resolved = self.resolve_metadata(provider_name, provider_cfg, &model_id, None);
                let default_thinking_level = lookup_per_model_thinking(
                    &cfg.per_model_thinking,
                    provider_name,
                    &model_id,
                )
                .map(|raw| clamp_thinking_level(&resolved.thinking_levels, raw));
                options.push(DraftModelOption {
                    model: resolved.to_model_ref(),
                    thinking_levels: resolved.thinking_levels,
                    default_thinking_level,
                });
            }
        }

        let (default_provider, default_model_id) = if !cfg.default_model.is_empty() {
            self.resolve_alias(cfg, &cfg.default_model)
        } else {
            (cfg.default_provider.clone(), String::new())
        };
        let matched = options
            .iter()
            .find(|o| o.model.provider == default_provider && o.model.id == default_model_id)
            .or_else(|| options.first());
        let default_model = matched.map(|o| DefaultModelRef {
            provider: o.model.provider.clone(),
            id: o.model.id.clone(),
        });
        let default_thinking_level = matched.map_or_else(
            || "off".to_string(),
            |opt| {
                let preferred = opt
                    .default_thinking_level
                    .as_deref()
                    .unwrap_or(&cfg.default_thinking_level);
                clamp_thinking_level(&opt.thinking_levels, preferred)
            },
        );

        DraftModelsResponse { models: options, default_model, default_thinking_level }
    }
}

fn is_model_enabled(patterns: &[String], provider: &str, model_id: &str) -> bool {
    if patterns.is_empty() {
        return true;
    }
    let qualified = format!("{provider}/{model_id}");
    let matches_pat = |p: &str| wildcard_match(p, &qualified) || wildcard_match(p, model_id);
    let (mut has_positive, mut matched_positive) = (false, false);

    for pat in patterns.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if let Some(neg) = pat.strip_prefix('!') {
            if matches_pat(neg) {
                return false;
            }
        } else {
            has_positive = true;
            if matches_pat(pat) {
                matched_positive = true;
            }
        }
    }
    !has_positive || matched_positive
}

fn lookup_per_model_thinking<'a>(
    map: &'a HashMap<String, String>,
    provider: &str,
    model_id: &str,
) -> Option<&'a str> {
    map.get(&format!("{provider}/{model_id}"))
        .or_else(|| map.get(model_id))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
}

fn resolve_api_key(provider: &str, cfg: &ProviderConfig) -> DoorResult<Option<String>> {
    if let Some(env_name) = cfg.api_key_env.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && let Ok(val) = std::env::var(env_name)
    {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }

    if let Some(cmd) = cfg.api_key_cmd.as_ref().filter(|c| !c.is_empty()) {
        let output = Command::new(&cmd[0])
            .args(&cmd[1..])
            .output()
            .map_err(|e| llm_error(provider, format!("failed to run api_key_cmd '{}': {e}", cmd[0])))?;
        if !output.status.success() {
            return Err(llm_error(
                provider,
                format!("api_key_cmd '{}' exited with status {}", cmd[0], output.status),
            ));
        }
        // Never log stdout from api_key_cmd.
        let key = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !key.is_empty() {
            return Ok(Some(key));
        }
    }

    Ok(None)
}

fn first_key<'a>(item: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| item.get(*k))
}

/// Parses an OpenAI-compatible `/v1/models` JSON payload into `DiscoveredModel` entries.
pub fn parse_discovered_models(payload: &Value) -> Vec<DiscoveredModel> {
    let Some(items) = payload.get("data").and_then(Value::as_array).or_else(|| payload.as_array())
    else {
        return Vec::new();
    };

    items
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
            let thinking_levels = first_key(
                item,
                &[
                    "thinking_levels",
                    "thinkingLevels",
                    "supported_reasoning_efforts",
                    "supportedReasoningEfforts",
                ],
            )
            .and_then(Value::as_array)
            .map(|arr| {
                let mut out = Vec::new();
                for raw in arr.iter().filter_map(Value::as_str) {
                    let normalized = match raw.trim().to_ascii_lowercase().as_str() {
                        "" => continue,
                        "none" | "disabled" => "off".to_string(),
                        other => other.to_string(),
                    };
                    if !out.contains(&normalized) {
                        out.push(normalized);
                    }
                }
                out
            })
            .filter(|v| !v.is_empty());
            Some(DiscoveredModel {
                id: id.to_string(),
                name: first_key(item, &["name", "display_name"]).and_then(Value::as_str).map(ToString::to_string),
                reasoning: item.get("reasoning").and_then(Value::as_bool),
                thinking_levels,
                context_window: first_key(
                    item,
                    &[
                        "context_window",
                        "contextWindow",
                        "context_length",
                        "max_model_len",
                        "max_context_length",
                    ],
                )
                    .and_then(Value::as_u64)
                    .map(|v| v as usize),
                max_tokens: first_key(item, &["max_tokens", "maxTokens", "max_output_tokens"])
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
            })
        })
        .collect()
}
