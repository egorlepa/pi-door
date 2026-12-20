use crate::util::{
    SseProtocolParser, apply_extra_headers, ensure_object_schema, join_v1_endpoint,
};
use door_proto::{
    ContentBlock, DoorError, DoorResult, LlmMessage, LlmRequest, LlmRole, LlmStreamEvent,
    StopReason, TokenUsage,
};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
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
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    headers.insert(
        HeaderName::from_static("anthropic-version"),
        HeaderValue::from_static(ANTHROPIC_VERSION),
    );

    if let Some(key) = request.api_key.as_deref().map(str::trim)
        && !key.is_empty()
    {
        let val = HeaderValue::from_str(key).map_err(|e| DoorError::Llm {
            provider: request.provider.clone(),
            status: None,
            message: format!("invalid api key header: {e}"),
        })?;
        headers.insert(HeaderName::from_static("x-api-key"), val);
    }

    apply_extra_headers(&mut headers, &request.extra_headers, &request.provider)?;
    Ok(headers)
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

    if let Some(requested_budget) = thinking_budget(&request.thinking_level) {
        if request.max_tokens <= 1024 {
            // Anthropic requires budget_tokens >= 1024 and max_tokens > budget_tokens.
            body.insert("max_tokens".to_string(), json!(request.max_tokens.max(1)));
        } else if request.max_tokens <= 4096 {
            let capped_budget = requested_budget
                .min(request.max_tokens.saturating_sub(512).max(1024))
                .min(request.max_tokens - 1);
            body.insert("max_tokens".to_string(), json!(request.max_tokens));
            body.insert(
                "thinking".to_string(),
                json!({
                    "type": "enabled",
                    "budget_tokens": capped_budget,
                }),
            );
        } else {
            let max_tokens = request
                .max_tokens
                .max(requested_budget.saturating_add(1024));
            body.insert("max_tokens".to_string(), json!(max_tokens));
            body.insert(
                "thinking".to_string(),
                json!({
                    "type": "enabled",
                    "budget_tokens": requested_budget,
                }),
            );
        }
    } else {
        let max_tokens = request.max_tokens.max(1);
        body.insert("max_tokens".to_string(), json!(max_tokens));
    }

    if !request.system_prompt.is_empty() {
        body.insert(
            "system".to_string(),
            json!([
                {
                    "type": "text",
                    "text": request.system_prompt,
                    "cache_control": { "type": "ephemeral" }
                }
            ]),
        );
    }

    let mut messages = build_messages(
        &request.messages,
        request.supports_mid_convo_system_messages,
    );

    // Attach incremental prompt-cache breakpoint to the last user/tool_result content block.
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
                    out.push(json!({
                        "role": "system",
                        "content": text,
                    }));
                } else {
                    let wrapped = json!({
                        "type": "text",
                        "text": format!("<system-update>\n{text}\n</system-update>"),
                    });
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
                let block = convert_tool_result_block(msg);
                push_or_merge_blocks(&mut out, "user", vec![block]);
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
    out.push(json!({
        "role": role,
        "content": blocks,
    }));
}

fn attach_last_user_cache_control(messages: &mut [Value]) {
    for msg in messages.iter_mut().rev() {
        if msg.get("role").and_then(Value::as_str) == Some("user")
            && let Some(arr) = msg.get_mut("content").and_then(Value::as_array_mut)
            && let Some(last_block) = arr.last_mut()
            && let Some(obj) = last_block.as_object_mut()
        {
            obj.insert(
                "cache_control".to_string(),
                json!({ "type": "ephemeral" }),
            );
            return;
        }
    }
}

fn join_text_blocks(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn convert_user_blocks(blocks: &[ContentBlock]) -> Vec<Value> {
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block {
            ContentBlock::Text { text } => {
                out.push(json!({ "type": "text", "text": text }));
            }
            ContentBlock::Image {
                data,
                mime_type,
                url,
                ..
            } => {
                if let Some(b64) = data {
                    out.push(json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": mime_type,
                            "data": b64,
                        }
                    }));
                } else if let Some(u) = url {
                    out.push(json!({
                        "type": "image",
                        "source": {
                            "type": "url",
                            "url": u,
                        }
                    }));
                }
            }
            ContentBlock::Thinking { .. } | ContentBlock::ToolCall { .. } => {}
        }
    }
    out
}

fn convert_tool_result_block(msg: &LlmMessage) -> Value {
    let tool_use_id = msg.tool_call_id.as_deref().unwrap_or_default();
    let has_images = msg
        .content
        .iter()
        .any(|b| matches!(b, ContentBlock::Image { .. }));

    let content_val = if msg.content.is_empty() {
        Value::String(String::new())
    } else if !has_images && msg.content.len() == 1 {
        if let ContentBlock::Text { text } = &msg.content[0] {
            Value::String(text.clone())
        } else {
            Value::Array(convert_user_blocks(&msg.content))
        }
    } else {
        Value::Array(convert_user_blocks(&msg.content))
    };

    let mut obj = Map::new();
    obj.insert("type".to_string(), json!("tool_result"));
    obj.insert("tool_use_id".to_string(), json!(tool_use_id));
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
            ContentBlock::Text { text } => {
                if !text.is_empty() {
                    out.push(json!({ "type": "text", "text": text }));
                }
            }
            ContentBlock::Thinking {
                thinking,
                signature,
                redacted,
                ..
            } => {
                if *redacted {
                    let data = signature
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(thinking.as_str());
                    out.push(json!({
                        "type": "redacted_thinking",
                        "data": data,
                    }));
                } else if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
                    out.push(json!({
                        "type": "thinking",
                        "thinking": thinking,
                        "signature": sig,
                    }));
                }
            }
            ContentBlock::ToolCall {
                id,
                name,
                arguments,
            } => {
                let input = match arguments {
                    Value::Object(_) => arguments.clone(),
                    Value::String(s) => serde_json::from_str::<Value>(s)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({})),
                    _ => json!({}),
                };
                out.push(json!({
                    "type": "tool_use",
                    "id": id,
                    "name": name,
                    "input": input,
                }));
            }
            ContentBlock::Image { .. } => {}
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
        if let Some(v) = usage_val.get("input_tokens").and_then(Value::as_u64) {
            self.usage.input = v;
        }
        if let Some(v) = usage_val.get("output_tokens").and_then(Value::as_u64) {
            self.usage.output = v;
        }
        if let Some(v) = usage_val
            .get("cache_read_input_tokens")
            .and_then(Value::as_u64)
        {
            self.usage.cache_read = v;
        }
        if let Some(v) = usage_val
            .get("cache_creation_input_tokens")
            .and_then(Value::as_u64)
        {
            self.usage.cache_write = v;
        }
    }
}

impl SseProtocolParser for AnthropicSseParser {
    fn feed(&mut self, event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }

        let payload: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                return vec![Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message: format!("invalid anthropic SSE JSON: {e}"),
                })];
            }
        };

        let event_type = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(event);

        let mut events = Vec::new();

        match event_type {
            "message_start" => {
                if let Some(usage_val) = payload.pointer("/message/usage") {
                    self.update_usage(usage_val);
                    events.push(Ok(LlmStreamEvent::Usage(self.usage.clone())));
                }
            }
            "content_block_start" => {
                let block_idx = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(cb) = payload.get("content_block") {
                    let cb_type = cb.get("type").and_then(Value::as_str).unwrap_or("");
                    match cb_type {
                        "text" => {
                            if let Some(text) = cb.get("text").and_then(Value::as_str)
                                && !text.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::TextDelta(text.to_string())));
                            }
                        }
                        "thinking" => {
                            if let Some(thinking) = cb.get("thinking").and_then(Value::as_str)
                                && !thinking.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::ThinkingDelta(
                                    thinking.to_string(),
                                )));
                            }
                            if let Some(sig) = cb.get("signature").and_then(Value::as_str)
                                && !sig.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(
                                    sig.to_string(),
                                )));
                            }
                        }
                        "redacted_thinking" => {
                            if let Some(data_str) = cb.get("data").and_then(Value::as_str) {
                                events.push(Ok(LlmStreamEvent::RedactedThinking(
                                    data_str.to_string(),
                                )));
                            }
                        }
                        "tool_use" => {
                            let id = cb
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let name = cb
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let tool_idx = self.next_tool_index;
                            self.next_tool_index += 1;
                            self.block_to_tool_index.insert(block_idx, tool_idx);
                            events.push(Ok(LlmStreamEvent::ToolCallStart {
                                index: tool_idx,
                                id,
                                name,
                            }));
                            if let Some(input) = cb.get("input")
                                && let Some(obj) = input.as_object()
                                && !obj.is_empty()
                                && let Ok(serialized) = serde_json::to_string(input)
                            {
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index: tool_idx,
                                    partial_json: serialized,
                                }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let block_idx = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(delta) = payload.get("delta") {
                    let delta_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
                    match delta_type {
                        "text_delta" => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str)
                                && !text.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::TextDelta(text.to_string())));
                            }
                        }
                        "thinking_delta" => {
                            if let Some(thinking) = delta.get("thinking").and_then(Value::as_str)
                                && !thinking.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::ThinkingDelta(
                                    thinking.to_string(),
                                )));
                            }
                        }
                        "signature_delta" => {
                            if let Some(sig) = delta.get("signature").and_then(Value::as_str)
                                && !sig.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(
                                    sig.to_string(),
                                )));
                            }
                        }
                        "input_json_delta" => {
                            if let Some(partial) =
                                delta.get("partial_json").and_then(Value::as_str)
                                && !partial.is_empty()
                            {
                                let tool_idx = self
                                    .block_to_tool_index
                                    .get(&block_idx)
                                    .copied()
                                    .unwrap_or(block_idx);
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index: tool_idx,
                                    partial_json: partial.to_string(),
                                }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = payload.pointer("/delta/stop_reason").and_then(Value::as_str)
                {
                    self.stop_reason = match reason {
                        "end_turn" => StopReason::EndTurn,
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
                if !self.done_emitted {
                    self.done_emitted = true;
                    events.push(Ok(LlmStreamEvent::Done {
                        stop_reason: self.stop_reason.clone(),
                        usage: self.usage.clone(),
                    }));
                }
            }
            "error" => {
                let err_type = payload
                    .pointer("/error/type")
                    .and_then(Value::as_str)
                    .unwrap_or("api_error");
                let err_msg = payload
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown anthropic stream error");
                self.done_emitted = true;
                events.push(Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message: format!("{err_type}: {err_msg}"),
                }));
            }
            "content_block_stop" | "ping" => {}
            _ => {}
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        if !self.done_emitted {
            self.done_emitted = true;
            vec![Ok(LlmStreamEvent::Done {
                stop_reason: self.stop_reason.clone(),
                usage: self.usage.clone(),
            })]
        } else {
            Vec::new()
        }
    }
}
