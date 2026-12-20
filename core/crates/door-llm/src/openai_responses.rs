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
        body.insert(
            "reasoning".to_string(),
            json!({
                "effort": effort,
                "summary": "auto",
            }),
        );
        body.insert(
            "include".to_string(),
            json!(["reasoning.encrypted_content"]),
        );
        body.insert("store".to_string(), json!(false));
    }

    let input = build_input_items(
        &request.messages,
        request.supports_mid_convo_system_messages,
    );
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

fn build_input_items(messages: &[LlmMessage], supports_mid_convo_system: bool) -> Vec<Value> {
    let mut items = Vec::with_capacity(messages.len());

    for msg in messages {
        match msg.role {
            LlmRole::System => {
                let text = join_text_blocks(&msg.content);
                if supports_mid_convo_system {
                    items.push(json!({
                        "type": "message",
                        "role": "developer",
                        "content": [
                            { "type": "input_text", "text": text }
                        ]
                    }));
                } else {
                    items.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": [
                            {
                                "type": "input_text",
                                "text": format!("<system-update>\n{text}\n</system-update>")
                            }
                        ]
                    }));
                }
            }
            LlmRole::User => {
                let mut content = Vec::with_capacity(msg.content.len());
                for block in &msg.content {
                    match block {
                        ContentBlock::Text { text } => {
                            content.push(json!({ "type": "input_text", "text": text }));
                        }
                        ContentBlock::Image {
                            data,
                            mime_type,
                            url,
                            ..
                        } => {
                            if let Some(b64) = data {
                                content.push(json!({
                                    "type": "input_image",
                                    "image_url": format!("data:{mime_type};base64,{b64}"),
                                }));
                            } else if let Some(u) = url {
                                content.push(json!({
                                    "type": "input_image",
                                    "image_url": u,
                                }));
                            }
                        }
                        ContentBlock::Thinking { .. } | ContentBlock::ToolCall { .. } => {}
                    }
                }
                if !content.is_empty() {
                    items.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": content,
                    }));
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
                        ContentBlock::Thinking {
                            thinking,
                            signature,
                            redacted,
                            ..
                        } => {
                            flush_text(&mut items, &mut pending_text);
                            let mut obj = Map::new();
                            obj.insert("type".to_string(), json!("reasoning"));
                            if *redacted {
                                obj.insert("summary".to_string(), json!([]));
                                if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
                                    obj.insert("encrypted_content".to_string(), json!(sig));
                                }
                            } else {
                                let summary = if thinking.is_empty() {
                                    json!([])
                                } else {
                                    json!([{ "type": "summary_text", "text": thinking }])
                                };
                                obj.insert("summary".to_string(), summary);
                                if let Some(sig) = signature.as_deref().filter(|s| !s.is_empty()) {
                                    obj.insert("encrypted_content".to_string(), json!(sig));
                                }
                            }
                            let has_summary = obj
                                .get("summary")
                                .and_then(Value::as_array)
                                .is_some_and(|a| !a.is_empty());
                            if has_summary || obj.contains_key("encrypted_content") {
                                items.push(Value::Object(obj));
                            }
                        }
                        ContentBlock::Text { text } => {
                            if !text.is_empty() {
                                pending_text.push(json!({
                                    "type": "output_text",
                                    "text": text,
                                }));
                            }
                        }
                        ContentBlock::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            flush_text(&mut items, &mut pending_text);
                            let args_str = match arguments {
                                Value::String(s) => s.clone(),
                                other => serde_json::to_string(other)
                                    .unwrap_or_else(|_| "{}".to_string()),
                            };
                            items.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": args_str,
                            }));
                        }
                        ContentBlock::Image { .. } => {}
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
                let output = if !has_images {
                    Value::String(join_text_blocks(&msg.content))
                } else {
                    let mut parts = Vec::with_capacity(msg.content.len());
                    for block in &msg.content {
                        match block {
                            ContentBlock::Text { text } => {
                                if !text.is_empty() {
                                    parts.push(json!({ "type": "input_text", "text": text }));
                                }
                            }
                            ContentBlock::Image {
                                data,
                                mime_type,
                                url,
                                ..
                            } => {
                                if let Some(b64) = data {
                                    parts.push(json!({
                                        "type": "input_image",
                                        "image_url": format!("data:{mime_type};base64,{b64}"),
                                    }));
                                } else if let Some(u) = url {
                                    parts.push(json!({
                                        "type": "input_image",
                                        "image_url": u,
                                    }));
                                }
                            }
                            ContentBlock::Thinking { .. } | ContentBlock::ToolCall { .. } => {}
                        }
                    }
                    Value::Array(parts)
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
            let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);

            self.usage.cache_read = cached;
            self.usage.input = raw_input.saturating_sub(cached);
            self.usage.output = output;
        }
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
            let tool_idx = self.next_tool_index;
            self.next_tool_index += 1;
            self.output_index_to_tool.insert(out_idx, tool_idx);
            return tool_idx;
        }
        let tool_idx = self.next_tool_index;
        self.next_tool_index += 1;
        tool_idx
    }
}

impl SseProtocolParser for ResponsesSseParser {
    fn feed(&mut self, event: &str, data: &str) -> Vec<DoorResult<LlmStreamEvent>> {
        let trimmed = data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Vec::new();
        }

        let payload: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                return vec![Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message: format!("invalid openai-responses SSE JSON: {e}"),
                })];
            }
        };

        let event_type = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(event);

        let mut events = Vec::new();

        match event_type {
            "response.output_text.delta" => {
                if let Some(delta) = payload.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    events.push(Ok(LlmStreamEvent::TextDelta(delta.to_string())));
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(delta) = payload.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    events.push(Ok(LlmStreamEvent::ThinkingDelta(delta.to_string())));
                }
            }
            "response.output_item.added" => {
                if let Some(item) = payload.get("item")
                    && item.get("type").and_then(Value::as_str) == Some("function_call")
                {
                    let call_id = item
                        .get("call_id")
                        .and_then(Value::as_str)
                        .or_else(|| item.get("id").and_then(Value::as_str))
                        .unwrap_or_default()
                        .to_string();
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let tool_idx = self.next_tool_index;
                    self.next_tool_index += 1;
                    self.saw_tool_call = true;

                    if let Some(out_idx) = payload.get("output_index").and_then(Value::as_u64) {
                        self.output_index_to_tool.insert(out_idx as usize, tool_idx);
                    }
                    if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                        self.item_id_to_tool.insert(item_id.to_string(), tool_idx);
                    }

                    events.push(Ok(LlmStreamEvent::ToolCallStart {
                        index: tool_idx,
                        id: call_id,
                        name,
                    }));

                    if let Some(args) = item.get("arguments").and_then(Value::as_str)
                        && !args.is_empty()
                    {
                        events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                            index: tool_idx,
                            partial_json: args.to_string(),
                        }));
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(delta) = payload.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    let tool_idx = self.lookup_tool_index(&payload);
                    self.saw_tool_call = true;
                    events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                        index: tool_idx,
                        partial_json: delta.to_string(),
                    }));
                }
            }
            "response.output_item.done" => {
                if let Some(item) = payload.get("item") {
                    match item.get("type").and_then(Value::as_str) {
                        Some("reasoning") => {
                            if let Some(enc) = item.get("encrypted_content").and_then(Value::as_str)
                                && !enc.is_empty()
                            {
                                events.push(Ok(LlmStreamEvent::ThinkingSignature(
                                    enc.to_string(),
                                )));
                            }
                        }
                        Some("function_call") => {
                            let already_tracked = payload
                                .get("output_index")
                                .and_then(Value::as_u64)
                                .is_some_and(|i| {
                                    self.output_index_to_tool.contains_key(&(i as usize))
                                })
                                || item
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .is_some_and(|id| self.item_id_to_tool.contains_key(id));

                            if !already_tracked {
                                let call_id = item
                                    .get("call_id")
                                    .and_then(Value::as_str)
                                    .or_else(|| item.get("id").and_then(Value::as_str))
                                    .unwrap_or_default()
                                    .to_string();
                                let name = item
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_string();
                                let tool_idx = self.next_tool_index;
                                self.next_tool_index += 1;
                                self.saw_tool_call = true;
                                events.push(Ok(LlmStreamEvent::ToolCallStart {
                                    index: tool_idx,
                                    id: call_id,
                                    name,
                                }));
                                if let Some(args) = item.get("arguments").and_then(Value::as_str)
                                    && !args.is_empty()
                                {
                                    events.push(Ok(LlmStreamEvent::ToolCallArgsDelta {
                                        index: tool_idx,
                                        partial_json: args.to_string(),
                                    }));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "response.completed" => {
                let response = payload.get("response").unwrap_or(&payload);
                self.parse_usage(response);

                let has_function_call = self.saw_tool_call
                    || response
                        .get("output")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| {
                            arr.iter().any(|item| {
                                item.get("type").and_then(Value::as_str) == Some("function_call")
                            })
                        });

                self.stop_reason = if has_function_call {
                    StopReason::ToolUse
                } else if response
                    .pointer("/incomplete_details/reason")
                    .and_then(Value::as_str)
                    == Some("max_output_tokens")
                {
                    StopReason::MaxTokens
                } else {
                    StopReason::EndTurn
                };

                self.done_emitted = true;
                events.push(Ok(LlmStreamEvent::Done {
                    stop_reason: self.stop_reason.clone(),
                    usage: self.usage.clone(),
                }));
            }
            "response.incomplete" => {
                let response = payload.get("response").unwrap_or(&payload);
                self.parse_usage(response);

                let reason = response
                    .pointer("/incomplete_details/reason")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.stop_reason = match reason {
                    "max_output_tokens" => StopReason::MaxTokens,
                    "content_filter" => StopReason::StopSequence,
                    _ => StopReason::EndTurn,
                };

                self.done_emitted = true;
                events.push(Ok(LlmStreamEvent::Done {
                    stop_reason: self.stop_reason.clone(),
                    usage: self.usage.clone(),
                }));
            }
            "response.failed" => {
                let response = payload.get("response").unwrap_or(&payload);
                let message = response
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| payload.pointer("/error/message").and_then(Value::as_str))
                    .unwrap_or("response failed")
                    .to_string();
                self.done_emitted = true;
                events.push(Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message,
                }));
            }
            "error" => {
                let message = payload
                    .get("message")
                    .and_then(Value::as_str)
                    .or_else(|| payload.pointer("/error/message").and_then(Value::as_str))
                    .unwrap_or("unknown openai-responses stream error")
                    .to_string();
                self.done_emitted = true;
                events.push(Err(DoorError::Llm {
                    provider: self.provider.clone(),
                    status: None,
                    message,
                }));
            }
            _ => {}
        }

        events
    }

    fn finish(&mut self) -> Vec<DoorResult<LlmStreamEvent>> {
        if !self.done_emitted {
            self.done_emitted = true;
            let stop_reason = if self.saw_tool_call {
                StopReason::ToolUse
            } else {
                self.stop_reason.clone()
            };
            vec![Ok(LlmStreamEvent::Done {
                stop_reason,
                usage: self.usage.clone(),
            })]
        } else {
            Vec::new()
        }
    }
}
