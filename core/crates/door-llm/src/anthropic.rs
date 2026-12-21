use crate::util::{
    SseProtocolParser, build_json_sse_headers, emit_done, emit_sse_error, ensure_object_schema,
    join_text_blocks, join_v1_endpoint, non_empty_str, parse_sse_json,
    wrap_system_update,
};
use door_proto::{
    ContentBlock, DoorResult, LlmMessage, LlmRequest, LlmRole, LlmStreamEvent, StopReason,
    TokenUsage,
};
use reqwest::header::HeaderMap;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub const ANTHROPIC_VERSION: &str = "2023-06-01";

/// Returns the Anthropic Messages endpoint URL for `base_url`.
pub fn endpoint(base_url: &str) -> String {
    join_v1_endpoint(base_url, "messages")
}

/// Maps a thinking level string to an Anthropic `budget_tokens` value.
pub fn thinking_budget(level: &str) -> Option<u32> {
    match level.trim().to_ascii_lowercase().as_str() {
        "" | "off" => None,
        "minimal" => Some(1024),
        "low" => Some(2048),
        "medium" => Some(8192),
        "high" => Some(16_384),
        "xhigh" => Some(24_576),
        "max" => Some(32_768),
        _ => Some(8192),
    }
}

/// Builds HTTP headers for an Anthropic Messages request.
pub fn build_headers(request: &LlmRequest) -> DoorResult<HeaderMap> {
    build_json_sse_headers(request, false, &[("anthropic-version", ANTHROPIC_VERSION)])
}

/// Serializes an `LlmRequest` to an Anthropic Messages API JSON payload.
///
/// Cache invariants:
/// - Leading `request.system_prompt` is emitted in top-level `system` with
///   `cache_control: {"type": "ephemeral"}`.
/// - Mid-conversation `LlmRole::System` messages in `request.messages` are
///   NEVER collapsed into top-level `system`. When
///   `supports_mid_convo_system_messages` is true, they are emitted in place
///   as `{"role": "system", "content": ...}`; otherwise wrapped as a `user`
///   `<system-update>` message.
/// - Consecutive `ToolResult` (and adjacent `user`) messages are merged into
///   a single `user` message as required by Anthropic.
/// - `cache_control: {"type": "ephemeral"}` is placed on the final content
///   block of the last `user` / `tool_result` message.
pub fn build_request_body(request: &LlmRequest) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model_id));
    body.insert("stream".to_string(), json!(true));

    let (max_tokens, budget) = match thinking_budget(&request.thinking_level) {
        Some(requested) if request.max_tokens > 4096 => (
            request.max_tokens.max(requested.saturating_add(1024)),
            Some(requested),
        ),
        Some(requested) if request.max_tokens > 1024 => {
            // Anthropic requires budget_tokens >= 1024 and max_tokens > budget_tokens.
            let capped = requested
                .min(request.max_tokens.saturating_sub(512).max(1024))
                .min(request.max_tokens - 1);
            (request.max_tokens, Some(capped))
        }
        _ => (request.max_tokens.max(1), None),
    };
    body.insert("max_tokens".to_string(), json!(max_tokens));
    if let Some(budget_tokens) = budget {
        body.insert(
            "thinking".to_string(),
            json!({ "type": "enabled", "budget_tokens": budget_tokens }),
        );
    }

    if !request.system_prompt.is_empty() {
        body.insert(
            "system".to_string(),
            json!([{
                "type": "text",
                "text": request.system_prompt,
                "cache_control": { "type": "ephemeral" }
            }]),
        );
    }

    let mut messages = build_messages(
        &request.messages,
        request.supports_mid_convo_system_messages,
    );
    attach_last_user_cache_control(&mut messages);
    body.insert("messages".to_string(), Value::Array(messages));

    if !request.tools.is_empty() {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": ensure_object_schema(&t.parameters),
                })
            })
            .collect();
        body.insert("tools".to_string(), Value::Array(tools));
    }

    Value::Object(body)
}

fn build_messages(messages: &[LlmMessage], supports_mid_convo_system: bool) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(messages.len());

    for msg in messages {
        match msg.role {
            LlmRole::System => {
                let text = join_text_blocks(&msg.content);
                if supports_mid_convo_system {
                    out.push(json!({ "role": "system", "content": text }));
                } else {
                    let wrapped = json!({ "type": "text", "text": wrap_system_update(&text) });
                    push_or_merge_blocks(&mut out, "user", vec![wrapped]);
                }
            }
            LlmRole::User => {
                let blocks = convert_user_blocks(&msg.content);
                if !blocks.is_empty() {
                    push_or_merge_blocks(&mut out, "user", blocks);
                }
            }
            LlmRole::ToolResult => {
                push_or_merge_blocks(&mut out, "user", vec![convert_tool_result_block(msg)]);
            }
            LlmRole::Assistant => {
                let blocks = convert_assistant_blocks(&msg.content);
                if !blocks.is_empty() {
                    push_or_merge_blocks(&mut out, "assistant", blocks);
                }
            }
        }
    }

    out
}

fn push_or_merge_blocks(out: &mut Vec<Value>, role: &str, mut blocks: Vec<Value>) {
    if let Some(last) = out.last_mut()
        && last.get("role").and_then(Value::as_str) == Some(role)
        && let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut)
    {
        arr.append(&mut blocks);
        return;
    }
    out.push(json!({ "role": role, "content": blocks }));
}

fn attach_last_user_cache_control(messages: &mut [Value]) {
    if let Some(obj) = messages
        .iter_mut()
        .rev()
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        .find_map(|m| m.get_mut("content").and_then(Value::as_array_mut)?.last_mut())
        .and_then(Value::as_object_mut)
    {
        obj.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
    }
}

fn convert_user_blocks(blocks: &[ContentBlock]) -> Vec<Value> {
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block {
            ContentBlock::Text { text } => out.push(json!({ "type": "text", "text": text })),
            ContentBlock::Image { data, mime_type, url, .. } => {
                if let Some(b64) = data {
                    out.push(json!({
                        "type": "image",
                        "source": { "type": "base64", "media_type": mime_type, "data": b64 }
                    }));
                } else if let Some(u) = url {
                    out.push(json!({
                        "type": "image",
                        "source": { "type": "url", "url": u }
                    }));
                }
            }
            ContentBlock::Thinking { .. } | ContentBlock::ToolCall { .. } => {}
        }
    }
    out
}

fn convert_tool_result_block(msg: &LlmMessage) -> Value {
    let content_val = match msg.content.as_slice() {
        [] => Value::String(String::new()),
        [ContentBlock::Text { text }] => Value::String(text.clone()),
        _ => Value::Array(convert_user_blocks(&msg.content)),
    };

    let mut obj = Map::new();
    obj.insert("type".to_string(), json!("tool_result"));
    obj.insert(
        "tool_use_id".to_string(),
        json!(msg.tool_call_id.as_deref().unwrap_or_default()),
    );
    obj.insert("content".to_string(), content_val);
    if msg.is_error {
        obj.insert("is_error".to_string(), json!(true));
    }
    Value::Object(obj)
}

fn convert_assistant_blocks(blocks: &[ContentBlock]) -> Vec<Value> {
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block {
            ContentBlock::Text { text } if !text.is_empty() => {
                out.push(json!({ "type": "text", "text": text }));
            }
            ContentBlock::Thinking { thinking, signature, redacted, .. } => {
                let sig = signature.as_deref().filter(|s| !s.is_empty());
                if *redacted {
                    out.push(json!({
                        "type": "redacted_thinking",
                        "data": sig.unwrap_or(thinking.as_str()),
                    }));
                } else if let Some(sig) = sig {
                    out.push(json!({ "type": "thinking", "thinking": thinking, "signature": sig }));
                }
            }
            ContentBlock::ToolCall { id, name, arguments } => {
                let input = match arguments {
                    Value::Object(_) => arguments.clone(),
                    Value::String(s) => serde_json::from_str::<Value>(s)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({})),
                    _ => json!({}),
                };
                out.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
            }
            _ => {}
        }
    }
    out
}

/// Stateful SSE parser for Anthropic Messages streams.
pub struct AnthropicSseParser {
    provider: String,
    usage: TokenUsage,
    stop_reason: StopReason,
    block_to_tool_index: HashMap<usize, usize>,
    next_tool_index: usize,
    done_emitted: bool,
}

impl AnthropicSseParser {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            usage: TokenUsage::default(),
            stop_reason: StopReason::EndTurn,
            block_to_tool_index: HashMap::new(),
            next_tool_index: 0,
            done_emitted: false,
        }
    }

    fn update_usage(&mut self, usage_val: &Value) {
        for (key, dst) in [
            ("input_tokens", &mut self.usage.input),
            ("output_tokens", &mut self.usage.output),
            ("cache_read_input_tokens", &mut self.usage.cache_read),
            ("cache_creation_input_tokens", &mut self.usage.cache_write),
        ] {
            if let Some(v) = usage_val.get(key).and_then(Value::as_u64) {
                *dst = v;
            }
        }
    }
}

impl SseProtocolParser for AnthropicSseParser {
    fn feed(&mut self, event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let payload = match parse_sse_json(&self.provider, "anthropic", trimmed) {
            Ok(v) => v,
            Err(err) => return err,
        };

        let event_type = payload.get("type").and_then(Value::as_str).unwrap_or(event);
        let mut events = Vec::new();

        match event_type {
            "message_start" => {
                if let Some(usage_val) = payload.pointer("/message/usage") {
                    self.update_usage(usage_val);
                    events.push(Ok(LlmStreamEvent::Usage(self.usage.clone())));
                }
            }
            "content_block_start" => {
                let block_idx = payload.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(cb) = payload.get("content_block") {
                    match cb.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" => {
                            if let Some(t) = non_empty_str(cb, "text") {
                                events.push(Ok(LlmStreamEvent::TextDelta(t.to_string())));
                            }
                        }
                        "thinking" => {
                            if let Some(t) = non_empty_str(cb, "thinking") {
                                events.push(Ok(LlmStreamEvent::ThinkingDelta(t.to_string())));
                            }
                            if let Some(s) = non_empty_str(cb, "signature") {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(s.to_string())));
                            }
                        }
                        "redacted_thinking" => {
                            if let Some(d) = cb.get("data").and_then(Value::as_str) {
                                events.push(Ok(LlmStreamEvent::RedactedThinking(d.to_string())));
                            }
                        }
                        "tool_use" => {
                            let id = cb.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                            let name = cb.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
                            let tool_idx = self.next_tool_index;
                            self.next_tool_index += 1;
                            self.block_to_tool_index.insert(block_idx, tool_idx);
                            events.push(Ok(LlmStreamEvent::ToolCallStart { index: tool_idx, id, name }));
                            if let Some(input) = cb.get("input")
                                && input.as_object().is_some_and(|o| !o.is_empty())
                                && let Ok(partial_json) = serde_json::to_string(input)
                            {
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index: tool_idx,
                                    partial_json,
                                }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let block_idx = payload.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(delta) = payload.get("delta") {
                    match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text_delta" => {
                            if let Some(t) = non_empty_str(delta, "text") {
                                events.push(Ok(LlmStreamEvent::TextDelta(t.to_string())));
                            }
                        }
                        "thinking_delta" => {
                            if let Some(t) = non_empty_str(delta, "thinking") {
                                events.push(Ok(LlmStreamEvent::ThinkingDelta(t.to_string())));
                            }
                        }
                        "signature_delta" => {
                            if let Some(s) = non_empty_str(delta, "signature") {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(s.to_string())));
                            }
                        }
                        "input_json_delta" => {
                            if let Some(p) = non_empty_str(delta, "partial_json") {
                                let index = self.block_to_tool_index.get(&block_idx).copied().unwrap_or(block_idx);
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index,
                                    partial_json: p.to_string(),
                                }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = payload.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = match reason {
                        "tool_use" => StopReason::ToolUse,
                        "max_tokens" => StopReason::MaxTokens,
                        "stop_sequence" => StopReason::StopSequence,
                        _ => StopReason::EndTurn,
                    };
                }
                if let Some(usage_val) = payload.get("usage") {
                    self.update_usage(usage_val);
                    events.push(Ok(LlmStreamEvent::Usage(self.usage.clone())));
                }
            }
            "message_stop" => {
                events.extend(emit_done(&mut self.done_emitted, self.stop_reason.clone(), &self.usage));
            }
            "error" => {
                let err_type = payload.pointer("/error/type").and_then(Value::as_str).unwrap_or("api_error");
                let err_msg = payload.pointer("/error/message").and_then(Value::as_str).unwrap_or("unknown anthropic stream error");
                return emit_sse_error(&self.provider, &mut self.done_emitted, format!("{err_type}: {err_msg}"));
            }
            _ => {}
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        emit_done(&mut self.done_emitted, self.stop_reason.clone(), &self.usage)
    }
}
