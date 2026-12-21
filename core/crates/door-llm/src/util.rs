use bytes::Bytes;
use door_proto::{
    ContentBlock, DoorError, DoorResult, LlmEventStream, LlmRequest, LlmStreamEvent, StopReason,
    TokenUsage,
};
use eventsource_stream::Eventsource;
use futures::stream::{self, Stream, StreamExt};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use tokio_util::sync::CancellationToken;

/// Canonical ascending order of thinking levels across all protocols.
pub const THINKING_LEVEL_ORDER: &[&str] = &[
    "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

/// Clamps `requested` thinking level to the closest supported level in `levels`.
///
/// Mirrors the UI clamping order: exact match -> next higher supported level ->
/// next lower supported level -> first available level -> `"off"`.
pub fn clamp_thinking_level(levels: &[String], requested: &str) -> String {
    if levels.is_empty() {
        return "off".to_string();
    }
    let req = requested.trim();
    if !req.is_empty() && levels.iter().any(|l| l == req) {
        return req.to_string();
    }
    let Some(req_idx) = THINKING_LEVEL_ORDER.iter().position(|&l| l == req) else {
        return levels[0].clone();
    };
    THINKING_LEVEL_ORDER[req_idx..]
        .iter()
        .chain(THINKING_LEVEL_ORDER[..req_idx].iter().rev())
        .find(|&&c| levels.iter().any(|l| l == c))
        .map_or_else(|| levels[0].clone(), |&c| c.to_string())
}

/// Glob-style wildcard matcher supporting `*` (0+ chars) and `?` (single char).
pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Joins a provider `base_url` with a `/v1/<resource>` path without duplicating `/v1`.
pub fn join_v1_endpoint(base_url: &str, resource: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let base = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    let suffix = resource.trim_start_matches('/');
    format!("{base}/v1/{suffix}")
}

/// Ensures a JSON Schema value is an object schema suitable for LLM tool definitions.
pub fn ensure_object_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) if map.contains_key("type") => schema.clone(),
        Value::Object(map) => {
            let mut out = map.clone();
            out.insert("type".to_string(), Value::String("object".to_string()));
            out.entry("properties".to_string())
                .or_insert_with(|| json!({}));
            Value::Object(out)
        }
        _ => json!({ "type": "object", "properties": {} }),
    }
}

/// Builds a `DoorError::Llm` with no HTTP status code.
pub fn llm_error(provider: &str, message: impl Into<String>) -> DoorError {
    DoorError::Llm {
        provider: provider.to_string(),
        status: None,
        message: message.into(),
    }
}

/// Builds standard JSON/SSE request headers with optional auth and extra headers.
pub fn build_json_sse_headers(
    request: &LlmRequest,
    bearer_auth: bool,
    extra_static: &[(&'static str, &'static str)],
) -> DoorResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    for &(name, value) in extra_static {
        headers.insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    }

    if let Some(key) = request.api_key.as_deref().map(str::trim)
        && !key.is_empty()
    {
        let (header_name, raw, label) = if bearer_auth {
            (AUTHORIZATION, format!("Bearer {key}"), "authorization")
        } else {
            (HeaderName::from_static("x-api-key"), key.to_string(), "api key")
        };
        let val = HeaderValue::from_str(&raw)
            .map_err(|e| llm_error(&request.provider, format!("invalid {label} header: {e}")))?;
        headers.insert(header_name, val);
    }

    apply_extra_headers(&mut headers, &request.extra_headers, &request.provider)?;
    Ok(headers)
}

/// Applies user-specified extra headers onto an HTTP `HeaderMap`.
pub fn apply_extra_headers(
    headers: &mut HeaderMap,
    extra: &HashMap<String, String>,
    provider: &str,
) -> DoorResult<()> {
    for (k, v) in extra {
        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| llm_error(provider, format!("invalid header name '{k}': {e}")))?;
        let value = HeaderValue::from_str(v)
            .map_err(|e| llm_error(provider, format!("invalid header value for '{k}': {e}")))?;
        headers.insert(name, value);
    }
    Ok(())
}

/// Joins all `ContentBlock::Text` entries with newlines.
pub fn join_text_blocks(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Wraps mid-conversation system text for models without native mid-convo system messages.
pub fn wrap_system_update(text: &str) -> String {
    format!("<system-update>\n{text}\n</system-update>")
}

/// Builds a `data:<mime>;base64,...` URI or returns the image URL.
pub fn image_source_url(data: Option<&str>, mime_type: &str, url: Option<&str>) -> Option<String> {
    data.map(|b64| format!("data:{mime_type};base64,{b64}"))
        .or_else(|| url.map(str::to_string))
}

/// Serializes tool-call arguments to a JSON string, passing string arguments through unchanged.
pub fn stringify_tool_args(arguments: &Value) -> String {
    match arguments {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "{}".to_string()),
    }
}

/// Returns a non-empty string field from a JSON object value.
pub fn non_empty_str<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Decodes an SSE JSON payload or returns a single `DoorError::Llm` stream event.
pub fn parse_sse_json(
    provider: &str,
    protocol: &str,
    data: &str,
) -> Result<Value, Vec<DoorResult<LlmStreamEvent>>> {
    serde_json::from_str(data)
        .map_err(|e| vec![Err(llm_error(provider, format!("invalid {protocol} SSE JSON: {e}")))])
}

/// Emits a terminal `Done` event at most once per stream parser.
pub fn emit_done(
    done_emitted: &mut bool,
    stop_reason: StopReason,
    usage: &TokenUsage,
) -> Vec<DoorResult<LlmStreamEvent>> {
    if std::mem::replace(done_emitted, true) {
        return Vec::new();
    }
    vec![Ok(LlmStreamEvent::Done {
        stop_reason,
        usage: usage.clone(),
    })]
}

/// Marks the parser done and constructs a single `DoorError::Llm` stream event.
pub fn emit_sse_error(
    provider: &str,
    done_emitted: &mut bool,
    message: impl Into<String>,
) -> Vec<DoorResult<LlmStreamEvent>> {
    *done_emitted = true;
    vec![Err(llm_error(provider, message))]
}

/// Extracts a human-readable error message from a structured JSON error payload.
pub fn extract_error_message_value(val: &Value) -> Option<String> {
    if let Some(msg) = val.pointer("/error/message").and_then(Value::as_str) {
        let err_type = val.pointer("/error/type").and_then(Value::as_str);
        let err_code = val.pointer("/error/code").and_then(Value::as_str);
        return Some(match (err_type, err_code) {
            (Some(t), Some(c)) if c != t && !msg.contains(c) => format!("{t} ({c}): {msg}"),
            (Some(t), _) => format!("{t}: {msg}"),
            (None, Some(c)) if !msg.contains(c) => format!("{c}: {msg}"),
            (None, _) => msg.to_string(),
        });
    }
    val.get("error")
        .and_then(Value::as_str)
        .or_else(|| val.get("message").and_then(Value::as_str))
        .map(ToString::to_string)
}

/// Extracts a human-readable error message from a JSON or plain-text HTTP error body.
pub fn extract_error_message(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return "empty error response".to_string();
    }
    if let Some(msg) = serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| extract_error_message_value(&v))
    {
        return msg;
    }
    if trimmed.len() > 512 {
        let mut end = 512;
        while !trimmed.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!("{}...", &trimmed[..end])
    } else {
        trimmed.to_string()
    }
}

/// Stateful per-protocol SSE event parser.
pub trait SseProtocolParser: Send + 'static {
    fn feed(&mut self, event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>>;
    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>>;
}

/// Converts a raw HTTP byte stream into a cancellation-aware `LlmEventStream`
/// using `eventsource-stream` and a protocol-specific `SseProtocolParser`.
pub fn parse_sse_byte_stream<P, S, E>(
    byte_stream: S,
    parser: P,
    provider: String,
    cancel: CancellationToken,
) -> LlmEventStream
where
    P: SseProtocolParser,
    S: Stream<Item = Result<Bytes, E>> + Send + Unpin + 'static,
    E: std::fmt::Display + Send + 'static,
{
    struct State<P, S> {
        sse: S,
        parser: P,
        provider: String,
        cancel: CancellationToken,
        pending: VecDeque<DoorResult<LlmStreamEvent>>,
        terminated: bool,
    }

    let initial = State {
        sse: byte_stream.eventsource(),
        parser,
        provider,
        cancel,
        pending: VecDeque::new(),
        terminated: false,
    };

    stream::unfold(initial, |mut state| async move {
        loop {
            if let Some(item) = state.pending.pop_front() {
                return Some((item, state));
            }
            if state.terminated {
                return None;
            }
            if state.cancel.is_cancelled() {
                state.terminated = true;
                return Some((Err(DoorError::Aborted), state));
            }

            let next_item = tokio::select! {
                biased;
                _ = state.cancel.cancelled() => {
                    state.terminated = true;
                    return Some((Err(DoorError::Aborted), state));
                }
                item = state.sse.next() => item,
            };

            match next_item {
                Some(Ok(evt)) => {
                    for item in state.parser.feed(&evt.event, &evt.data) {
                        let is_err = item.is_err();
                        state.pending.push_back(item);
                        if is_err {
                            state.terminated = true;
                            break;
                        }
                    }
                }
                Some(Err(err)) => {
                    state.terminated = true;
                    return Some((
                        Err(llm_error(&state.provider, format!("SSE stream error: {err}"))),
                        state,
                    ));
                }
                None => {
                    state.terminated = true;
                    state.pending.extend(state.parser.finish());
                    return state.pending.pop_front().map(|item| (item, state));
                }
            }
        }
    })
    .boxed()
}
