use bytes::Bytes;
use door_proto::{DoorError, DoorResult, LlmEventStream, LlmStreamEvent};
use eventsource_stream::Eventsource;
use futures::stream::{self, Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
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
    for &candidate in &THINKING_LEVEL_ORDER[req_idx..] {
        if levels.iter().any(|l| l == candidate) {
            return candidate.to_string();
        }
    }
    for &candidate in THINKING_LEVEL_ORDER[..req_idx].iter().rev() {
        if levels.iter().any(|l| l == candidate) {
            return candidate.to_string();
        }
    }
    levels[0].clone()
}

/// Glob-style wildcard matcher supporting `*` (0+ chars) and `?` (single char).
pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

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
        _ => json!({
            "type": "object",
            "properties": {}
        }),
    }
}

/// Applies user-specified extra headers onto an HTTP `HeaderMap`.
pub fn apply_extra_headers(
    headers: &mut HeaderMap,
    extra: &HashMap<String, String>,
    provider: &str,
) -> DoorResult<()> {
    for (k, v) in extra {
        let name = HeaderName::from_bytes(k.as_bytes()).map_err(|e| DoorError::Llm {
            provider: provider.to_string(),
            status: None,
            message: format!("invalid header name '{k}': {e}"),
        })?;
        let value = HeaderValue::from_str(v).map_err(|e| DoorError::Llm {
            provider: provider.to_string(),
            status: None,
            message: format!("invalid header value for '{k}': {e}"),
        })?;
        headers.insert(name, value);
    }
    Ok(())
}

/// Extracts a human-readable error message from a JSON or plain-text HTTP error body.
pub fn extract_error_message(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return "empty error response".to_string();
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(msg) = val
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
        {
            if let Some(err_type) = val
                .get("error")
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str)
            {
                return format!("{err_type}: {msg}");
            }
            return msg.to_string();
        }
        if let Some(msg) = val.get("error").and_then(Value::as_str) {
            return msg.to_string();
        }
        if let Some(msg) = val.get("message").and_then(Value::as_str) {
            return msg.to_string();
        }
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
    let sse = byte_stream.eventsource();

    struct State<P, S> {
        sse: S,
        parser: P,
        provider: String,
        cancel: CancellationToken,
        pending: VecDeque<DoorResult<LlmStreamEvent>>,
        terminated: bool,
    }

    let initial = State {
        sse,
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
                    let emitted = state.parser.feed(&evt.event, &evt.data);
                    for item in emitted {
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
                        Err(DoorError::Llm {
                            provider: state.provider.clone(),
                            status: None,
                            message: format!("SSE stream error: {err}"),
                        }),
                        state,
                    ));
                }
                None => {
                    state.terminated = true;
                    for item in state.parser.finish() {
                        state.pending.push_back(item);
                    }
                    if let Some(item) = state.pending.pop_front() {
                        return Some((item, state));
                    }
                    return None;
                }
            }
        }
    })
    .boxed()
}
