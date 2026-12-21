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

/// Returns the OpenAI Responses API endpoint URL for `base_url`.
pub fn endpoint(base_url: &str) -> String {
    join_v1_endpoint(base_url, "responses")
}

/// Maps a thinking level string to an OpenAI Responses `reasoning.effort` value.
pub fn reasoning_effort(level: &str) -> Option<&'static str> {
    match level.trim().to_ascii_lowercase().as_str() {
        "" | "off" => None,
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" | "max" => Some("xhigh"),
        _ => Some("medium"),
    }
}

/// Builds HTTP headers for an OpenAI Responses API request.
pub fn build_headers(request: &LlmRequest) -> DoorResult<HeaderMap> {
    build_json_sse_headers(request, true, &[])
}

/// Serializes an `LlmRequest` into an OpenAI Responses API JSON payload.
pub fn build_request_body(request: &LlmRequest) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), json!(request.model_id));
    body.insert("stream".to_string(), json!(true));

    if !request.system_prompt.is_empty() {
        body.insert("instructions".to_string(), json!(request.system_prompt));
    }
    if request.max_tokens > 0 {
        body.insert("max_output_tokens".to_string(), json!(request.max_tokens));
    }
    if let Some(cache_key) = request.cache_key.as_deref().map(str::trim)
        && !cache_key.is_empty()
    {
        body.insert("prompt_cache_key".to_string(), json!(cache_key));
    }
    if let Some(effort) = reasoning_effort(&request.thinking_level) {
        body.insert("reasoning".to_string(), json!({ "effort": effort, "summary": "auto" }));
        body.insert("include".to_string(), json!(["reasoning.encrypted_content"]));
        body.insert("store".to_string(), json!(false));
    }

    let input = build_input_items(&request.messages, request.supports_mid_convo_system_messages);
    body.insert("input".to_string(), Value::Array(input));

    if !request.tools.is_empty() {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "name": t.name,
                    "description": t.description,
                    "parameters": ensure_object_schema(&t.parameters),
                    "strict": false,
                })
            })
            .collect();
        body.insert("tools".to_string(), Value::Array(tools));
    }

    Value::Object(body)
}

fn input_parts(blocks: &[ContentBlock], skip_empty_text: bool) -> Vec<Value> {
    blocks
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } if !skip_empty_text || !text.is_empty() => {
                Some(json!({ "type": "input_text", "text": text }))
            }
            ContentBlock::Image { data, mime_type, url, .. } => {
                image_source_url(data.as_deref(), mime_type, url.as_deref())
                    .map(|u| json!({ "type": "input_image", "image_url": u }))
            }
            _ => None,
        })
        .collect()
}

fn build_input_items(messages: &[LlmMessage], supports_mid_convo_system: bool) -> Vec<Value> {
    let mut items = Vec::with_capacity(messages.len());

    for msg in messages {
        match msg.role {
            LlmRole::System => {
                let text = join_text_blocks(&msg.content);
                let (role, text) = if supports_mid_convo_system {
                    ("developer", text)
                } else {
                    ("user", wrap_system_update(&text))
                };
                items.push(json!({
                    "type": "message",
                    "role": role,
                    "content": [{ "type": "input_text", "text": text }]
                }));
            }
            LlmRole::User => {
                let content = input_parts(&msg.content, false);
                if !content.is_empty() {
                    items.push(json!({ "type": "message", "role": "user", "content": content }));
                }
            }
            LlmRole::Assistant => {
                let mut pending_text: Vec<Value> = Vec::new();
                let flush_text = |items: &mut Vec<Value>, pending: &mut Vec<Value>| {
                    if !pending.is_empty() {
                        items.push(json!({
                            "type": "message",
                            "role": "assistant",
                            "content": std::mem::take(pending),
                        }));
                    }
                };

                for block in &msg.content {
                    match block {
                        ContentBlock::Thinking { thinking, signature, redacted, .. } => {
                            flush_text(&mut items, &mut pending_text);
                            let mut obj = Map::new();
                            obj.insert("type".to_string(), json!("reasoning"));
                            let summary = if *redacted || thinking.is_empty() {
                                json!([])
                            } else {
                                json!([{ "type": "summary_text", "text": thinking }])
                            };
                            obj.insert("summary".to_string(), summary);
                            let has_summary = !*redacted && !thinking.is_empty();
                            let has_sig = signature.as_deref().is_some_and(|s| !s.is_empty());
                            if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
                                obj.insert("encrypted_content".to_string(), json!(sig));
                            }
                            if has_summary || has_sig {
                                items.push(Value::Object(obj));
                            }
                        }
                        ContentBlock::Text { text } if !text.is_empty() => {
                            pending_text.push(json!({ "type": "output_text", "text": text }));
                        }
                        ContentBlock::ToolCall { id, name, arguments } => {
                            flush_text(&mut items, &mut pending_text);
                            items.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": stringify_tool_args(arguments),
                            }));
                        }
                        _ => {}
                    }
                }
                flush_text(&mut items, &mut pending_text);
            }
            LlmRole::ToolResult => {
                let has_images = msg.content.iter().any(|b| {
                    matches!(
                        b,
                        ContentBlock::Image { data: Some(_), .. }
                            | ContentBlock::Image { url: Some(_), .. }
                    )
                });
                let output = if has_images {
                    Value::Array(input_parts(&msg.content, true))
                } else {
                    Value::String(join_text_blocks(&msg.content))
                };
                items.push(json!({
                    "type": "function_call_output",
                    "call_id": msg.tool_call_id.as_deref().unwrap_or_default(),
                    "output": output,
                }));
            }
        }
    }

    items
}

/// Stateful SSE parser for OpenAI Responses API streams.
pub struct ResponsesSseParser {
    provider: String,
    usage: TokenUsage,
    stop_reason: StopReason,
    output_index_to_tool: HashMap<usize, usize>,
    item_id_to_tool: HashMap<String, usize>,
    next_tool_index: usize,
    saw_tool_call: bool,
    done_emitted: bool,
}

impl ResponsesSseParser {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            usage: TokenUsage::default(),
            stop_reason: StopReason::EndTurn,
            output_index_to_tool: HashMap::new(),
            item_id_to_tool: HashMap::new(),
            next_tool_index: 0,
            saw_tool_call: false,
            done_emitted: false,
        }
    }

    fn parse_usage(&mut self, response: &Value) {
        if let Some(u) = response.get("usage") {
            let raw_input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
            let cached = u
                .pointer("/input_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            self.usage.cache_read = cached;
            self.usage.input = raw_input.saturating_sub(cached);
            self.usage.output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        }
    }

    fn alloc_tool_index(&mut self) -> usize {
        let idx = self.next_tool_index;
        self.next_tool_index += 1;
        idx
    }

    fn lookup_tool_index(&mut self, payload: &Value) -> usize {
        if let Some(item_id) = payload.get("item_id").and_then(Value::as_str)
            && let Some(&idx) = self.item_id_to_tool.get(item_id)
        {
            return idx;
        }
        if let Some(out_idx) = payload.get("output_index").and_then(Value::as_u64) {
            let out_idx = out_idx as usize;
            if let Some(&idx) = self.output_index_to_tool.get(&out_idx) {
                return idx;
            }
            let tool_idx = self.alloc_tool_index();
            self.output_index_to_tool.insert(out_idx, tool_idx);
            return tool_idx;
        }
        self.alloc_tool_index()
    }

    fn emit_function_call(
        &mut self,
        item: &Value,
        output_index: Option<usize>,
        events: &mut Vec<DoorResult<LlmStreamEvent>>,
    ) {
        let call_id = item
            .get("call_id")
            .and_then(Value::as_str)
            .or_else(|| item.get("id").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        let name = item.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
        let tool_idx = self.alloc_tool_index();
        self.saw_tool_call = true;
        if let Some(out_idx) = output_index {
            self.output_index_to_tool.insert(out_idx, tool_idx);
        }
        if let Some(item_id) = item.get("id").and_then(Value::as_str) {
            self.item_id_to_tool.insert(item_id.to_string(), tool_idx);
        }
        events.push(Ok(LlmStreamEvent::ToolCallStart {
            index: tool_idx,
            id: call_id,
            name,
        }));
        if let Some(args) = non_empty_str(item, "arguments") {
            events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                index: tool_idx,
                partial_json: args.to_string(),
            }));
        }
    }

    fn finish_response(
        &mut self,
        payload: &Value,
        completed: bool,
        events: &mut Vec<DoorResult<LlmStreamEvent>>,
    ) {
        let response = payload.get("response").unwrap_or(payload);
        self.parse_usage(response);

        let incomplete_reason = response
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
            .unwrap_or("");
        self.stop_reason = if completed
            && (self.saw_tool_call
                || response
                    .get("output")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter().any(|i| i.get("type").and_then(Value::as_str) == Some("function_call"))
                    }))
        {
            StopReason::ToolUse
        } else {
            match incomplete_reason {
                "max_output_tokens" => StopReason::MaxTokens,
                "content_filter" if !completed => StopReason::StopSequence,
                _ => StopReason::EndTurn,
            }
        };

        self.done_emitted = false;
        events.extend(emit_done(&mut self.done_emitted, self.stop_reason.clone(), &self.usage));
    }
}

impl SseProtocolParser for ResponsesSseParser {
    fn feed(&mut self, event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Vec::new();
        }
        let payload = match parse_sse_json(&self.provider, "openai-responses", trimmed) {
            Ok(v) => v,
            Err(err) => return err,
        };

        let event_type = payload.get("type").and_then(Value::as_str).unwrap_or(event);
        let mut events = Vec::new();

        match event_type {
            "response.output_text.delta" => {
                if let Some(d) = non_empty_str(&payload, "delta") {
                    events.push(Ok(LlmStreamEvent::TextDelta(d.to_string())));
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(d) = non_empty_str(&payload, "delta") {
                    events.push(Ok(LlmStreamEvent::ThinkingDelta(d.to_string())));
                }
            }
            "response.output_item.added" => {
                if let Some(item) = payload.get("item")
                    && item.get("type").and_then(Value::as_str) == Some("function_call")
                {
                    let out_idx = payload.get("output_index").and_then(Value::as_u64).map(|i| i as usize);
                    self.emit_function_call(item, out_idx, &mut events);
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(d) = non_empty_str(&payload, "delta") {
                    let index = self.lookup_tool_index(&payload);
                    self.saw_tool_call = true;
                    events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                        index,
                        partial_json: d.to_string(),
                    }));
                }
            }
            "response.output_item.done" => {
                if let Some(item) = payload.get("item") {
                    match item.get("type").and_then(Value::as_str) {
                        Some("reasoning") => {
                            if let Some(enc) = non_empty_str(item, "encrypted_content") {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(enc.to_string())));
                            }
                        }
                        Some("function_call") => {
                            let tracked = payload
                                .get("output_index")
                                .and_then(Value::as_u64)
                                .is_some_and(|i| self.output_index_to_tool.contains_key(&(i as usize)))
                                || item
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .is_some_and(|id| self.item_id_to_tool.contains_key(id));
                            if !tracked {
                                self.emit_function_call(item, None, &mut events);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "response.completed" => self.finish_response(&payload, true, &mut events),
            "response.incomplete" => self.finish_response(&payload, false, &mut events),
            "response.failed" => {
                let response = payload.get("response").unwrap_or(&payload);
                let message = extract_error_message_value(response)
                    .or_else(|| extract_error_message_value(&payload))
                    .unwrap_or_else(|| "response failed".to_string());
                return emit_sse_error(&self.provider, &mut self.done_emitted, message);
            }
            "error" => {
                let message = extract_error_message_value(&payload)
                    .unwrap_or_else(|| "unknown openai-responses stream error".to_string());
                return emit_sse_error(&self.provider, &mut self.done_emitted, message);
            }
            _ => {}
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        let stop_reason = if self.saw_tool_call {
            StopReason::ToolUse
        } else {
            self.stop_reason.clone()
        };
        emit_done(&mut self.done_emitted, stop_reason, &self.usage)
    }
}
