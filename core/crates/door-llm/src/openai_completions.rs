use crate::util::{
    SseProtocolParser, apply_extra_headers, ensure_object_schema, join_v1_endpoint,
};
use door_proto::{
    ContentBlock, DoorError, DoorResult, LlmMessage, LlmRequest, LlmRole, LlmStreamEvent,
    StopReason, TokenUsage,
};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// Returns the OpenAI Chat Completions endpoint URL for `base_url`.
pub fn endpoint(base_url: &str) -> String {
    join_v1_endpoint(base_url, "chat/completions")
}

/// Maps a thinking level string to an OpenAI Chat Completions `reasoning_effort` value.
pub fn reasoning_effort(level: &str) -> Option<&'static str> {
    match level.trim().to_ascii_lowercase().as_str() {
        "" | "off" => None,
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" | "xhigh" | "max" => Some("high"),
        _ => Some("medium"),
    }
}

/// Builds HTTP headers for an OpenAI Chat Completions request.
pub fn build_headers(request: &LlmRequest) -> DoorResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));

    if let Some(key) = request.api_key.as_deref().map(str::trim)
        && !key.is_empty()
    {
        let val = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|e| DoorError::Llm {
            provider: request.provider.clone(),
            status: None,
            message: format!("invalid authorization header: {e}"),
        })?;
        headers.insert(AUTHORIZATION, val);
    }

    apply_extra_headers(&mut headers, &request.extra_headers, &request.provider)?;
    Ok(headers)
}

/// Serializes an `LlmRequest` into an OpenAI Chat Completions JSON payload.
pub fn build_request_body(request: &LlmRequest) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model_id));
    body.insert("stream".to_string(), json!(true));
    body.insert(
        "stream_options".to_string(),
        json!({ "include_usage": true }),
    );

    if request.max_tokens > 0 {
        body.insert("max_tokens".to_string(), json!(request.max_tokens));
    }

    if let Some(effort) = reasoning_effort(&request.thinking_level) {
        body.insert("reasoning_effort".to_string(), json!(effort));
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

fn build_messages(
    system_prompt: &str,
    messages: &[LlmMessage],
    supports_mid_convo_system: bool,
) -> Vec<Value> {
    let mut out = Vec::with_capacity(messages.len() + 1);

    if !system_prompt.is_empty() {
        out.push(json!({
            "role": "system",
            "content": system_prompt,
        }));
    }

    let mut pending_tool_images: Vec<Value> = Vec::new();
    let flush_tool_images = |out: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            let mut content = Vec::with_capacity(pending.len() + 1);
            content.push(json!({
                "type": "text",
                "text": "Images returned by tool results:",
            }));
            content.append(pending);
            out.push(json!({
                "role": "user",
                "content": content,
            }));
        }
    };

    for msg in messages {
        if msg.role != LlmRole::ToolResult {
            flush_tool_images(&mut out, &mut pending_tool_images);
        }
        match msg.role {
            LlmRole::System => {
                let text = join_text_blocks(&msg.content);
                if supports_mid_convo_system {
                    out.push(json!({
                        "role": "system",
                        "content": text,
                    }));
                } else {
                    out.push(json!({
                        "role": "user",
                        "content": format!("<system-update>\n{text}\n</system-update>"),
                    }));
                }
            }
            LlmRole::User => {
                let has_images = msg
                    .content
                    .iter()
                    .any(|b| matches!(b, ContentBlock::Image { .. }));
                if !has_images {
                    out.push(json!({
                        "role": "user",
                        "content": join_text_blocks(&msg.content),
                    }));
                } else {
                    let mut parts = Vec::with_capacity(msg.content.len());
                    for block in &msg.content {
                        match block {
                            ContentBlock::Text { text } => {
                                parts.push(json!({ "type": "text", "text": text }));
                            }
                            ContentBlock::Image {
                                data,
                                mime_type,
                                url,
                                ..
                            } => {
                                if let Some(b64) = data {
                                    parts.push(json!({
                                        "type": "image_url",
                                        "image_url": {
                                            "url": format!("data:{mime_type};base64,{b64}")
                                        }
                                    }));
                                } else if let Some(u) = url {
                                    parts.push(json!({
                                        "type": "image_url",
                                        "image_url": { "url": u }
                                    }));
                                }
                            }
                            ContentBlock::Thinking { .. } | ContentBlock::ToolCall { .. } => {}
                        }
                    }
                    out.push(json!({
                        "role": "user",
                        "content": parts,
                    }));
                }
            }
            LlmRole::Assistant => {
                let text = join_text_blocks(&msg.content);
                let tool_calls: Vec<Value> = msg
                    .content
                    .iter()
                    .filter_map(|b| match b {
                        ContentBlock::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            let args_str = match arguments {
                                Value::String(s) => s.clone(),
                                other => serde_json::to_string(other)
                                    .unwrap_or_else(|_| "{}".to_string()),
                            };
                            Some(json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": args_str,
                                }
                            }))
                        }
                        _ => None,
                    })
                    .collect();

                let mut obj = Map::new();
                obj.insert("role".to_string(), json!("assistant"));
                if !text.is_empty() {
                    obj.insert("content".to_string(), json!(text));
                } else if !tool_calls.is_empty() {
                    obj.insert("content".to_string(), Value::Null);
                } else {
                    obj.insert("content".to_string(), json!(""));
                }
                if !tool_calls.is_empty() {
                    obj.insert("tool_calls".to_string(), Value::Array(tool_calls));
                }
                out.push(Value::Object(obj));
            }
            LlmRole::ToolResult => {
                let text = join_text_blocks(&msg.content);
                let mut img_count = 0usize;
                for block in &msg.content {
                    if let ContentBlock::Image {
                        data,
                        mime_type,
                        url,
                        ..
                    } = block
                    {
                        if let Some(b64) = data {
                            pending_tool_images.push(json!({
                                "type": "image_url",
                                "image_url": {
                                    "url": format!("data:{mime_type};base64,{b64}")
                                }
                            }));
                            img_count += 1;
                        } else if let Some(u) = url {
                            pending_tool_images.push(json!({
                                "type": "image_url",
                                "image_url": { "url": u }
                            }));
                            img_count += 1;
                        }
                    }
                }
                let content = if text.is_empty() && img_count > 0 {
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

    fn flush_unstarted_tool_calls(&mut self, events: &mut Vec<DoorResult<LlmStreamEvent>>) {
        let mut indices: Vec<usize> = self
            .tool_calls
            .iter()
            .filter(|(_, tc)| !tc.started)
            .map(|(&idx, _)| idx)
            .collect();
        indices.sort_unstable();

        for idx in indices {
            if let Some(tc) = self.tool_calls.get_mut(&idx) {
                tc.started = true;
                let id = if tc.id.is_empty() {
                    format!("call_{idx}")
                } else {
                    tc.id.clone()
                };
                events.push(Ok(LlmStreamEvent::ToolCallStart {
                    index: idx,
                    id,
                    name: tc.name.clone(),
                }));
                for chunk in tc.buffered_args.drain(..) {
                    events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                        index: idx,
                        partial_json: chunk,
                    }));
                }
            }
        }
    }
}

impl SseProtocolParser for CompletionsSseParser {
    fn feed(&mut self, _event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }

        if trimmed == "[DONE]" {
            let mut events = Vec::new();
            self.flush_unstarted_tool_calls(&mut events);
            if !self.done_emitted {
                self.done_emitted = true;
                let stop_reason = if self.saw_tool_call && self.stop_reason == StopReason::EndTurn {
                    StopReason::ToolUse
                } else {
                    self.stop_reason.clone()
                };
                events.push(Ok(LlmStreamEvent::Done {
                    stop_reason,
                    usage: self.usage.clone(),
                }));
            }
            return events;
        }

        let payload: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                return vec![Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message: format!("invalid openai-completions SSE JSON: {e}"),
                })];
            }
        };

        if let Some(err) = payload.get("error") {
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| err.as_str())
                .unwrap_or("unknown openai-completions stream error")
                .to_string();
            self.done_emitted = true;
            return vec![Err(DoorError::Llm {
                provider: self.provider.clone(),
                status: None,
                message,
            })];
        }

        let mut events = Vec::new();

        if let Some(choice) = payload
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(reasoning) = delta
                    .get("reasoning_content")
                    .and_then(Value::as_str)
                    .or_else(|| delta.get("reasoning").and_then(Value::as_str))
                    && !reasoning.is_empty()
                {
                    events.push(Ok(LlmStreamEvent::ThinkingDelta(reasoning.to_string())));
                }

                if let Some(content) = delta.get("content").and_then(Value::as_str)
                    && !content.is_empty()
                {
                    events.push(Ok(LlmStreamEvent::TextDelta(content.to_string())));
                }

                if let Some(tc_arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc_val in tc_arr {
                        let index = tc_val
                            .get("index")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as usize;
                        self.saw_tool_call = true;

                        let entry = self.tool_calls.entry(index).or_default();
                        if let Some(id) = tc_val.get("id").and_then(Value::as_str)
                            && !id.is_empty()
                        {
                            entry.id = id.to_string();
                        }
                        if let Some(name) = tc_val.pointer("/function/name").and_then(Value::as_str)
                            && !name.is_empty()
                        {
                            entry.name.push_str(name);
                        }

                        if !entry.started && !entry.name.is_empty() {
                            entry.started = true;
                            let id = if entry.id.is_empty() {
                                format!("call_{index}")
                            } else {
                                entry.id.clone()
                            };
                            events.push(Ok(LlmStreamEvent::ToolCallStart {
                                index,
                                id,
                                name: entry.name.clone(),
                            }));
                            for buffered in entry.buffered_args.drain(..) {
                                events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                    index,
                                    partial_json: buffered,
                                }));
                            }
                        }

                        if let Some(args) =
                            tc_val.pointer("/function/arguments").and_then(Value::as_str)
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
                    "stop" => StopReason::EndTurn,
                    "tool_calls" | "function_call" => StopReason::ToolUse,
                    "length" => StopReason::MaxTokens,
                    "content_filter" => StopReason::StopSequence,
                    _ => StopReason::EndTurn,
                };
            }
        }

        if let Some(u) = payload.get("usage")
            && u.is_object()
        {
            let prompt = u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
            let completion = u
                .get("completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cached = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .or_else(|| u.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
                .unwrap_or(0);

            self.usage.cache_read = cached;
            self.usage.input = prompt.saturating_sub(cached);
            self.usage.output = completion;
            events.push(Ok(LlmStreamEvent::Usage(self.usage.clone())));
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        let mut events = Vec::new();
        self.flush_unstarted_tool_calls(&mut events);
        if !self.done_emitted {
            self.done_emitted = true;
            let stop_reason = if self.saw_tool_call && self.stop_reason == StopReason::EndTurn {
                StopReason::ToolUse
            } else {
                self.stop_reason.clone()
            };
            events.push(Ok(LlmStreamEvent::Done {
                stop_reason,
                usage: self.usage.clone(),
            }));
        }
        events
    }
}
