use crate::util::{
    SseProtocolParser, build_json_sse_headers, emit_done, emit_sse_error, ensure_object_schema,
    extract_error_message_value, image_source_url, join_text_blocks, join_v1_endpoint,
    non_empty_str, parse_sse_json, stringify_tool_args, wrap_system_update,
};
use door_proto::{
    ContentBlock, DoorResult, LlmMessage, LlmRequest, LlmRole, LlmStreamEvent, StopReason,
    TokenUsage,
};
use reqwest::header::HeaderMap;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// Returns the OpenAI Chat Completions endpoint URL for `base_url`.
pub fn endpoint(base_url: &str) -> String {
    join_v1_endpoint(base_url, "chat/completions")
}

/// Maps a thinking level string to an OpenAI Chat Completions `reasoning_effort` value.
pub fn reasoning_effort(level: &str) -> Option<&'static str> {
    match level.trim().to_ascii_lowercase().as_str() {
        "" | "off" | "none" => None,
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" | "max" => Some("xhigh"),
        _ => Some("medium"),
    }
}

/// Builds HTTP headers for an OpenAI Chat Completions request.
pub fn build_headers(request: &LlmRequest) -> DoorResult<HeaderMap> {
    build_json_sse_headers(request, true, &[])
}

/// Serializes an `LlmRequest` into an OpenAI Chat Completions JSON payload.
pub fn build_request_body(request: &LlmRequest) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model_id));
    body.insert("stream".to_string(), json!(true));
    body.insert("stream_options".to_string(), json!({ "include_usage": true }));

    if request.max_tokens > 0 {
        body.insert("max_tokens".to_string(), json!(request.max_tokens));
    }
    if let Some(effort) = reasoning_effort(&request.thinking_level) {
        body.insert("reasoning_effort".to_string(), json!(effort));
    } else if request.reasoning
        && matches!(
            request.thinking_level.trim().to_ascii_lowercase().as_str(),
            "off" | "none"
        )
    {
        body.insert("reasoning_effort".to_string(), json!("none"));
    }

    let messages = build_messages(
        &request.system_prompt,
        &request.messages,
        request.supports_mid_convo_system_messages,
    );
    body.insert("messages".to_string(), Value::Array(messages));

    if !request.tools.is_empty() {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": ensure_object_schema(&t.parameters),
                    }
                })
            })
            .collect();
        body.insert("tools".to_string(), Value::Array(tools));
    }

    Value::Object(body)
}

fn image_url_part(data: Option<&str>, mime_type: &str, url: Option<&str>) -> Option<Value> {
    image_source_url(data, mime_type, url)
        .map(|u| json!({ "type": "image_url", "image_url": { "url": u } }))
}

fn build_messages(
    system_prompt: &str,
    messages: &[LlmMessage],
    supports_mid_convo_system: bool,
) -> Vec<Value> {
    let mut out = Vec::with_capacity(messages.len() + 1);
    if !system_prompt.is_empty() {
        out.push(json!({ "role": "system", "content": system_prompt }));
    }

    let mut pending_tool_images: Vec<Value> = Vec::new();
    let flush_tool_images = |out: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            let mut content = Vec::with_capacity(pending.len() + 1);
            content.push(json!({ "type": "text", "text": "Images returned by tool results:" }));
            content.append(pending);
            out.push(json!({ "role": "user", "content": content }));
        }
    };

    for msg in messages {
        if msg.role != LlmRole::ToolResult {
            flush_tool_images(&mut out, &mut pending_tool_images);
        }
        match msg.role {
            LlmRole::System => {
                let text = join_text_blocks(&msg.content);
                let (role, content) = if supports_mid_convo_system {
                    ("system", text)
                } else {
                    ("user", wrap_system_update(&text))
                };
                out.push(json!({ "role": role, "content": content }));
            }
            LlmRole::User => {
                let has_images = msg.content.iter().any(|b| matches!(b, ContentBlock::Image { .. }));
                if !has_images {
                    out.push(json!({ "role": "user", "content": join_text_blocks(&msg.content) }));
                } else {
                    let parts: Vec<Value> = msg
                        .content
                        .iter()
                        .filter_map(|block| match block {
                            ContentBlock::Text { text } => Some(json!({ "type": "text", "text": text })),
                            ContentBlock::Image { data, mime_type, url, .. } => {
                                image_url_part(data.as_deref(), mime_type, url.as_deref())
                            }
                            _ => None,
                        })
                        .collect();
                    out.push(json!({ "role": "user", "content": parts }));
                }
            }
            LlmRole::Assistant => {
                let text = join_text_blocks(&msg.content);
                let tool_calls: Vec<Value> = msg
                    .content
                    .iter()
                    .filter_map(|b| match b {
                        ContentBlock::ToolCall { id, name, arguments } => Some(json!({
                            "id": id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": stringify_tool_args(arguments),
                            }
                        })),
                        _ => None,
                    })
                    .collect();

                let content = if !text.is_empty() {
                    json!(text)
                } else if !tool_calls.is_empty() {
                    Value::Null
                } else {
                    json!("")
                };
                let mut obj = Map::new();
                obj.insert("role".to_string(), json!("assistant"));
                obj.insert("content".to_string(), content);
                if !tool_calls.is_empty() {
                    obj.insert("tool_calls".to_string(), Value::Array(tool_calls));
                }
                out.push(Value::Object(obj));
            }
            LlmRole::ToolResult => {
                let text = join_text_blocks(&msg.content);
                let before = pending_tool_images.len();
                pending_tool_images.extend(msg.content.iter().filter_map(|b| match b {
                    ContentBlock::Image { data, mime_type, url, .. } => {
                        image_url_part(data.as_deref(), mime_type, url.as_deref())
                    }
                    _ => None,
                }));
                let content = if text.is_empty() && pending_tool_images.len() > before {
                    "[image attached in follow-up user message]".to_string()
                } else {
                    text
                };
                out.push(json!({
                    "role": "tool",
                    "tool_call_id": msg.tool_call_id.as_deref().unwrap_or_default(),
                    "content": content,
                }));
            }
        }
    }

    flush_tool_images(&mut out, &mut pending_tool_images);
    out
}

#[derive(Default)]
struct PendingToolCall {
    id: String,
    name: String,
    started: bool,
    buffered_args: Vec<String>,
}

/// Stateful SSE parser for OpenAI Chat Completions streams.
pub struct CompletionsSseParser {
    provider: String,
    usage: TokenUsage,
    stop_reason: StopReason,
    tool_calls: HashMap<usize, PendingToolCall>,
    saw_tool_call: bool,
    done_emitted: bool,
}

impl CompletionsSseParser {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            usage: TokenUsage::default(),
            stop_reason: StopReason::EndTurn,
            tool_calls: HashMap::new(),
            saw_tool_call: false,
            done_emitted: false,
        }
    }

    fn start_tool_call(
        index: usize,
        tc: &mut PendingToolCall,
        events: &mut Vec<DoorResult<LlmStreamEvent>>,
    ) {
        tc.started = true;
        let id = if tc.id.is_empty() { format!("call_{index}") } else { tc.id.clone() };
        events.push(Ok(LlmStreamEvent::ToolCallStart {
            index,
            id,
            name: tc.name.clone(),
        }));
        for partial_json in tc.buffered_args.drain(..) {
            events.push(Ok(LlmStreamEvent::ToolCallArgsDelta { index, partial_json }));
        }
    }

    fn finish_events(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        let mut events = Vec::new();
        let mut indices: Vec<usize> = self
            .tool_calls
            .iter()
            .filter(|(_, tc)| !tc.started)
            .map(|(&idx, _)| idx)
            .collect();
        indices.sort_unstable();
        for idx in indices {
            if let Some(tc) = self.tool_calls.get_mut(&idx) {
                Self::start_tool_call(idx, tc, &mut events);
            }
        }
        let stop_reason = if self.saw_tool_call && self.stop_reason == StopReason::EndTurn {
            StopReason::ToolUse
        } else {
            self.stop_reason.clone()
        };
        events.extend(emit_done(&mut self.done_emitted, stop_reason, &self.usage));
        events
    }
}

impl SseProtocolParser for CompletionsSseParser {
    fn feed(&mut self, _event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        if trimmed == "[DONE]" {
            return self.finish_events();
        }

        let payload = match parse_sse_json(&self.provider, "openai-completions", trimmed) {
            Ok(v) => v,
            Err(err) => return err,
        };
        if payload.get("error").is_some() {
            let msg = extract_error_message_value(&payload)
                .unwrap_or_else(|| "unknown openai-completions stream error".to_string());
            return emit_sse_error(&self.provider, &mut self.done_emitted, msg);
        }

        let mut events = Vec::new();
        if let Some(choice) = payload
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) =
                    non_empty_str(delta, "reasoning_content").or_else(|| non_empty_str(delta, "reasoning"))
                {
                    events.push(Ok(LlmStreamEvent::ThinkingDelta(reasoning.to_string())));
                }
                if let Some(content) = non_empty_str(delta, "content") {
                    events.push(Ok(LlmStreamEvent::TextDelta(content.to_string())));
                }
                if let Some(tc_arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc_val in tc_arr {
                        let index = tc_val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        self.saw_tool_call = true;
                        let entry = self.tool_calls.entry(index).or_default();
                        if let Some(id) = non_empty_str(tc_val, "id") {
                            entry.id = id.to_string();
                        }
                        if let Some(name) = tc_val.pointer("/function/name").and_then(Value::as_str)
                            && !name.is_empty()
                        {
                            entry.name.push_str(name);
                        }
                        if !entry.started && !entry.name.is_empty() {
                            Self::start_tool_call(index, entry, &mut events);
                        }
                        if let Some(args) = tc_val.pointer("/function/arguments").and_then(Value::as_str)
                            && !args.is_empty()
                        {
                            if entry.started {
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index,
                                    partial_json: args.to_string(),
                                }));
                            } else {
                                entry.buffered_args.push(args.to_string());
                            }
                        }
                    }
                }
            }

            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                self.stop_reason = match reason {
                    "tool_calls" | "function_call" => StopReason::ToolUse,
                    "length" => StopReason::MaxTokens,
                    "content_filter" => StopReason::StopSequence,
                    _ => StopReason::EndTurn,
                };
            }
        }

        if let Some(u) = payload.get("usage").filter(|v| v.is_object()) {
            let prompt = u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
            let cached = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .or_else(|| u.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
                .unwrap_or(0);
            self.usage.cache_read = cached;
            self.usage.input = prompt.saturating_sub(cached);
            self.usage.output = u.get("completion_tokens").and_then(Value::as_u64).unwrap_or(0);
            events.push(Ok(LlmStreamEvent::Usage(self.usage.clone())));
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        self.finish_events()
    }
}
