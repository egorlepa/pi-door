use crate::anthropic::{self, ANTHROPIC_VERSION, AnthropicSseParser};
use crate::catalog::{DiscoveredModel, ModelCatalog, ModelPricing};
use crate::openai_completions::{self, CompletionsSseParser};
use crate::openai_responses::{self, ResponsesSseParser};
use crate::transport::{HttpTransport, HttpTransportConfig};
use crate::util::{
    clamp_thinking_level, join_v1_endpoint, parse_sse_byte_stream, wildcard_match,
};
use bytes::Bytes;
use door_proto::{
    ContentBlock, DoorConfig, DoorError, LlmMessage, LlmRequest, LlmRole, LlmStreamEvent,
    LlmTransport, ModelConfig, ProtocolRoute, ProviderConfig, ProvidersConfig, StopReason,
    TokenUsage, ToolDefinition, ToolExposure, WireProtocol,
};
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

fn sample_tool() -> ToolDefinition {
    ToolDefinition {
        name: "read_file".to_string(),
        description: "Reads a file".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string" }
            },
            "required": ["path"]
        }),
        exposure: ToolExposure::Eager,
        source: "builtin".to_string(),
    }
}

fn base_request(protocol: WireProtocol) -> LlmRequest {
    LlmRequest {
        provider: "magpie".to_string(),
        model_id: "agy-cli/gemini-4-neon".to_string(),
        protocol,
        base_url: "http://127.0.0.1:3425".to_string(),
        api_key: Some("test-secret-key".to_string()),
        extra_headers: HashMap::from([("x-custom".to_string(), "yes".to_string())]),
        system_prompt: "You are a helpful coding assistant.".to_string(),
        messages: Vec::new(),
        tools: vec![sample_tool()],
        thinking_level: "high".to_string(),
        reasoning: true,
        max_tokens: 8192,
        supports_mid_convo_system_messages: true,
        cache_key: Some("sess-cache-123".to_string()),
    }
}

fn chunk_bytes(s: &str, chunk_size: usize) -> Vec<Result<Bytes, std::io::Error>> {
    s.as_bytes()
        .chunks(chunk_size)
        .map(|c| Ok(Bytes::copy_from_slice(c)))
        .collect()
}

// ---------------------------------------------------------------------------
// Utility tests
// ---------------------------------------------------------------------------

#[test]
fn test_join_v1_endpoint() {
    assert_eq!(
        join_v1_endpoint("http://127.0.0.1:3425", "messages"),
        "http://127.0.0.1:3425/v1/messages"
    );
    assert_eq!(
        join_v1_endpoint("http://127.0.0.1:3425/", "responses"),
        "http://127.0.0.1:3425/v1/responses"
    );
    assert_eq!(
        join_v1_endpoint("https://api.openai.com/v1", "chat/completions"),
        "https://api.openai.com/v1/chat/completions"
    );
    assert_eq!(
        join_v1_endpoint("https://api.anthropic.com/v1/", "/messages"),
        "https://api.anthropic.com/v1/messages"
    );
}

#[test]
fn test_wildcard_match() {
    assert!(wildcard_match("*agy-cli/*", "remote/agy-cli/gemini-4-neon"));
    assert!(wildcard_match("*agy-cli/*", "agy-cli/gemini-4-neon"));
    assert!(!wildcard_match("*agy-cli/*", "codex/gpt-5"));
    assert!(wildcard_match("claude-?-sonnet", "claude-4-sonnet"));
    assert!(!wildcard_match("claude-?-sonnet", "claude-45-sonnet"));
    assert!(wildcard_match("*", "anything"));
}

#[test]
fn test_clamp_thinking_level() {
    let levels = vec![
        "off".to_string(),
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
    ];
    assert_eq!(clamp_thinking_level(&levels, "high"), "high");
    assert_eq!(clamp_thinking_level(&levels, "minimal"), "low");
    assert_eq!(clamp_thinking_level(&levels, "xhigh"), "high");
    assert_eq!(clamp_thinking_level(&levels, "max"), "high");
    assert_eq!(clamp_thinking_level(&levels, "bogus"), "off");
    assert_eq!(clamp_thinking_level(&[], "high"), "off");
}

// ---------------------------------------------------------------------------
// Anthropic request serialization tests
// ---------------------------------------------------------------------------

#[test]
fn test_anthropic_request_preserves_mid_convo_system_and_cache_control() {
    let mut req = base_request(WireProtocol::AnthropicMessages);
    req.messages = vec![
        LlmMessage {
            role: LlmRole::User,
            content: vec![
                ContentBlock::Text {
                    text: "Inspect this".to_string(),
                },
                ContentBlock::Image {
                    data: Some("iVBORw0KGgo=".to_string()),
                    mime_type: "image/png".to_string(),
                    blob_hash: None,
                    url: None,
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::Thinking {
                    thinking: "Need to check two files".to_string(),
                    signature: Some("sig_abc123".to_string()),
                    redacted: false,
                    duration_ms: Some(150),
                },
                ContentBlock::Thinking {
                    thinking: String::new(),
                    signature: Some("opaque_redacted_blob".to_string()),
                    redacted: true,
                    duration_ms: None,
                },
                ContentBlock::Thinking {
                    thinking: "unsigned thinking from another model".to_string(),
                    signature: None,
                    redacted: false,
                    duration_ms: None,
                },
                ContentBlock::ToolCall {
                    id: "toolu_1".to_string(),
                    name: "read_file".to_string(),
                    arguments: json!({"path": "a.rs"}),
                },
                ContentBlock::ToolCall {
                    id: "toolu_2".to_string(),
                    name: "read_file".to_string(),
                    arguments: json!({"path": "b.rs"}),
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "fn a() {}".to_string(),
            }],
            tool_call_id: Some("toolu_1".to_string()),
            tool_name: Some("read_file".to_string()),
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "not found".to_string(),
            }],
            tool_call_id: Some("toolu_2".to_string()),
            tool_name: Some("read_file".to_string()),
            is_error: true,
        },
        LlmMessage {
            role: LlmRole::System,
            content: vec![ContentBlock::Text {
                text: "<deferred_tools>\nweb_search\n</deferred_tools>".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
    ];

    let body = anthropic::build_request_body(&req);

    // Top-level system only contains leading system_prompt with cache_control.
    let system = body["system"].as_array().expect("system array");
    assert_eq!(system.len(), 1);
    assert_eq!(system[0]["text"], "You are a helpful coding assistant.");
    assert_eq!(system[0]["cache_control"], json!({"type": "ephemeral"}));

    // Thinking budget = 16384 for "high", and max_tokens > budget_tokens.
    assert_eq!(
        body["thinking"],
        json!({"type": "enabled", "budget_tokens": 16384})
    );
    assert!(body["max_tokens"].as_u64().unwrap() > 16384);

    let msgs = body["messages"].as_array().expect("messages array");
    // 4 messages: user, assistant, merged tool_result user, in-place system!
    assert_eq!(msgs.len(), 4);

    // First user message has text + base64 image.
    assert_eq!(msgs[0]["role"], "user");
    assert_eq!(msgs[0]["content"][1]["type"], "image");
    assert_eq!(msgs[0]["content"][1]["source"]["type"], "base64");
    assert_eq!(msgs[0]["content"][1]["source"]["media_type"], "image/png");
    assert_eq!(msgs[0]["content"][1]["source"]["data"], "iVBORw0KGgo=");

    // Assistant message has signed thinking, redacted_thinking, and 2 tool_use (unsigned omitted).
    assert_eq!(msgs[1]["role"], "assistant");
    let a_blocks = msgs[1]["content"].as_array().unwrap();
    assert_eq!(a_blocks.len(), 4);
    assert_eq!(a_blocks[0]["type"], "thinking");
    assert_eq!(a_blocks[0]["signature"], "sig_abc123");
    assert_eq!(a_blocks[1]["type"], "redacted_thinking");
    assert_eq!(a_blocks[1]["data"], "opaque_redacted_blob");
    assert_eq!(a_blocks[2]["type"], "tool_use");
    assert_eq!(a_blocks[2]["id"], "toolu_1");
    assert_eq!(a_blocks[3]["type"], "tool_use");
    assert_eq!(a_blocks[3]["id"], "toolu_2");

    // Consecutive ToolResult messages merged into one user message with cache_control on last block.
    assert_eq!(msgs[2]["role"], "user");
    let tr_blocks = msgs[2]["content"].as_array().unwrap();
    assert_eq!(tr_blocks.len(), 2);
    assert_eq!(tr_blocks[0]["type"], "tool_result");
    assert_eq!(tr_blocks[0]["tool_use_id"], "toolu_1");
    assert!(tr_blocks[0].get("cache_control").is_none());
    assert_eq!(tr_blocks[1]["type"], "tool_result");
    assert_eq!(tr_blocks[1]["tool_use_id"], "toolu_2");
    assert_eq!(tr_blocks[1]["is_error"], true);
    assert_eq!(tr_blocks[1]["cache_control"], json!({"type": "ephemeral"}));

    // Mid-convo system message stays IN PLACE in messages[].
    assert_eq!(msgs[3]["role"], "system");
    assert_eq!(
        msgs[3]["content"],
        "<deferred_tools>\nweb_search\n</deferred_tools>"
    );

    // Headers check.
    let headers = anthropic::build_headers(&req).expect("headers");
    assert_eq!(headers["anthropic-version"], ANTHROPIC_VERSION);
    assert_eq!(headers["x-api-key"], "test-secret-key");
    assert_eq!(headers["x-custom"], "yes");
}

#[test]
fn test_anthropic_mid_convo_system_fallback_when_disabled() {
    let mut req = base_request(WireProtocol::AnthropicMessages);
    req.supports_mid_convo_system_messages = false;
    req.thinking_level = "off".to_string();
    req.messages = vec![
        LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::Text {
                text: "Hello".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::Assistant,
            content: vec![ContentBlock::Text {
                text: "Hi".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::System,
            content: vec![ContentBlock::Text {
                text: "New tool loaded".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
    ];

    let body = anthropic::build_request_body(&req);
    assert!(body.get("thinking").is_none());
    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[2]["role"], "user");
    assert_eq!(
        msgs[2]["content"][0]["text"],
        "<system-update>\nNew tool loaded\n</system-update>"
    );
    assert_eq!(
        msgs[2]["content"][0]["cache_control"],
        json!({"type": "ephemeral"})
    );
}

// ---------------------------------------------------------------------------
// OpenAI Responses request serialization test
// ---------------------------------------------------------------------------

#[test]
fn test_openai_responses_request_serialization() {
    let mut req = base_request(WireProtocol::OpenaiResponses);
    req.model_id = "codex/gpt-5.3-codex".to_string();
    req.thinking_level = "xhigh".to_string();
    req.messages = vec![
        LlmMessage {
            role: LlmRole::User,
            content: vec![
                ContentBlock::Text {
                    text: "Check screenshot".to_string(),
                },
                ContentBlock::Image {
                    data: Some("AAAA".to_string()),
                    mime_type: "image/jpeg".to_string(),
                    blob_hash: None,
                    url: None,
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::System,
            content: vec![ContentBlock::Text {
                text: "Env changed".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::Thinking {
                    thinking: "Thinking summary".to_string(),
                    signature: Some("enc_sig_99".to_string()),
                    redacted: false,
                    duration_ms: None,
                },
                ContentBlock::ToolCall {
                    id: "fc_1".to_string(),
                    name: "read_file".to_string(),
                    arguments: json!({"path": "lib.rs"}),
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "pub mod x;".to_string(),
            }],
            tool_call_id: Some("fc_1".to_string()),
            tool_name: Some("read_file".to_string()),
            is_error: false,
        },
    ];

    let body = openai_responses::build_request_body(&req);
    assert_eq!(body["model"], "codex/gpt-5.3-codex");
    assert_eq!(body["instructions"], "You are a helpful coding assistant.");
    assert_eq!(body["prompt_cache_key"], "sess-cache-123");
    assert_eq!(body["reasoning"]["effort"], "xhigh");
    assert_eq!(body["stream"], true);
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["name"], "read_file");

    let input = body["input"].as_array().unwrap();
    assert_eq!(input.len(), 5);
    assert_eq!(input[0]["role"], "user");
    assert_eq!(
        input[0]["content"][1]["image_url"],
        "data:image/jpeg;base64,AAAA"
    );
    assert_eq!(input[1]["role"], "developer");
    assert_eq!(input[1]["content"][0]["text"], "Env changed");
    assert_eq!(input[2]["type"], "reasoning");
    assert_eq!(input[2]["encrypted_content"], "enc_sig_99");
    assert_eq!(input[3]["type"], "function_call");
    assert_eq!(input[3]["call_id"], "fc_1");
    assert_eq!(input[4]["type"], "function_call_output");
    assert_eq!(input[4]["call_id"], "fc_1");
    assert_eq!(input[4]["output"], "pub mod x;");
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions request serialization test
// ---------------------------------------------------------------------------

#[test]
fn test_openai_completions_request_serialization() {
    let mut req = base_request(WireProtocol::OpenaiCompletions);
    req.model_id = "remote/qwen3.6-35b-a3b".to_string();
    req.thinking_level = "medium".to_string();
    req.messages = vec![
        LlmMessage {
            role: LlmRole::User,
            content: vec![
                ContentBlock::Text {
                    text: "What is in this image?".to_string(),
                },
                ContentBlock::Image {
                    data: Some("BBBB".to_string()),
                    mime_type: "image/webp".to_string(),
                    blob_hash: None,
                    url: None,
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::System,
            content: vec![ContentBlock::Text {
                text: "Mid-convo update".to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::Assistant,
            content: vec![ContentBlock::ToolCall {
                id: "call_1".to_string(),
                name: "read_file".to_string(),
                arguments: json!({"path": "Cargo.toml"}),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "[package]".to_string(),
            }],
            tool_call_id: Some("call_1".to_string()),
            tool_name: Some("read_file".to_string()),
            is_error: false,
        },
    ];

    let body = openai_completions::build_request_body(&req);
    assert_eq!(body["stream"], true);
    assert_eq!(body["stream_options"], json!({"include_usage": true}));
    assert_eq!(body["reasoning_effort"], "medium");
    assert_eq!(body["max_tokens"], 8192);
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["function"]["name"], "read_file");

    let msgs = body["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 5);
    assert_eq!(msgs[0]["role"], "system");
    assert_eq!(msgs[0]["content"], "You are a helpful coding assistant.");
    assert_eq!(msgs[1]["role"], "user");
    assert_eq!(
        msgs[1]["content"][1]["image_url"]["url"],
        "data:image/webp;base64,BBBB"
    );
    assert_eq!(msgs[2]["role"], "system");
    assert_eq!(msgs[2]["content"], "Mid-convo update");
    assert_eq!(msgs[3]["role"], "assistant");
    assert!(msgs[3]["content"].is_null());
    assert_eq!(msgs[3]["tool_calls"][0]["id"], "call_1");
    assert_eq!(msgs[4]["role"], "tool");
    assert_eq!(msgs[4]["tool_call_id"], "call_1");
    assert_eq!(msgs[4]["content"], "[package]");
}

// ---------------------------------------------------------------------------
// SSE stream parser tests (chunked through eventsource-stream)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_anthropic_sse_stream_parsing() {
    let fixture = concat!(
        "event: message_start\n",
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":120,\"output_tokens\":0,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":50}}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Let me \"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"check.\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig_xyz\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"enc_blob\"}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"text_delta\",\"text\":\"Reading file.\"}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":3,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_99\",\"name\":\"read_file\",\"input\":{}}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"a.rs\\\"}\"}}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":42}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );

    // Deliberately split into tiny 17-byte chunks to exercise cross-chunk framing.
    let raw_stream = stream::iter(chunk_bytes(fixture, 17));
    let cancel = CancellationToken::new();
    let mut parsed = parse_sse_byte_stream(
        raw_stream,
        AnthropicSseParser::new("magpie"),
        "magpie".to_string(),
        cancel,
    );

    let mut events = Vec::new();
    while let Some(item) = parsed.next().await {
        events.push(item.expect("no error"));
    }

    assert!(events.contains(&LlmStreamEvent::ThinkingDelta("Let me ".to_string())));
    assert!(events.contains(&LlmStreamEvent::ThinkingDelta("check.".to_string())));
    assert!(events.contains(&LlmStreamEvent::ThinkingSignature("sig_xyz".to_string())));
    assert!(events.contains(&LlmStreamEvent::RedactedThinking("enc_blob".to_string())));
    assert!(events.contains(&LlmStreamEvent::TextDelta("Reading file.".to_string())));
    assert!(events.contains(&LlmStreamEvent::ToolCallStart {
        index: 0,
        id: "toolu_99".to_string(),
        name: "read_file".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallArgsDelta {
        index: 0,
        partial_json: "{\"path\":".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallArgsDelta {
        index: 0,
        partial_json: "\"a.rs\"}".to_string(),
    }));

    assert_eq!(
        events.last(),
        Some(&LlmStreamEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input: 120,
                output: 42,
                cache_read: 800,
                cache_write: 50,
            },
        })
    );
}

#[tokio::test]
async fn test_openai_responses_sse_stream_parsing() {
    let fixture = concat!(
        "event: response.reasoning_summary_text.delta\n",
        "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"Thinking...\"}\n\n",
        "event: response.output_item.done\n",
        "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"encrypted_content\":\"enc_resp_1\"}}\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Calling tool.\"}\n\n",
        "event: response.output_item.added\n",
        "data: {\"type\":\"response.output_item.added\",\"output_index\":2,\"item\":{\"id\":\"item_fc_1\",\"type\":\"function_call\",\"call_id\":\"call_abc\",\"name\":\"read_file\",\"arguments\":\"\"}}\n\n",
        "event: response.function_call_arguments.delta\n",
        "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":2,\"item_id\":\"item_fc_1\",\"delta\":\"{\\\"path\\\":\\\"main.rs\\\"}\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"function_call\"}],\"usage\":{\"input_tokens\":500,\"output_tokens\":80,\"input_tokens_details\":{\"cached_tokens\":300}}}}\n\n",
    );

    let raw_stream = stream::iter(chunk_bytes(fixture, 23));
    let cancel = CancellationToken::new();
    let mut parsed = parse_sse_byte_stream(
        raw_stream,
        ResponsesSseParser::new("magpie"),
        "magpie".to_string(),
        cancel,
    );

    let mut events = Vec::new();
    while let Some(item) = parsed.next().await {
        events.push(item.expect("no error"));
    }

    assert!(events.contains(&LlmStreamEvent::ThinkingDelta("Thinking...".to_string())));
    assert!(events.contains(&LlmStreamEvent::ThinkingSignature("enc_resp_1".to_string())));
    assert!(events.contains(&LlmStreamEvent::TextDelta("Calling tool.".to_string())));
    assert!(events.contains(&LlmStreamEvent::ToolCallStart {
        index: 0,
        id: "call_abc".to_string(),
        name: "read_file".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallArgsDelta {
        index: 0,
        partial_json: "{\"path\":\"main.rs\"}".to_string(),
    }));
    assert_eq!(
        events.last(),
        Some(&LlmStreamEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input: 200, // 500 total - 300 cached
                output: 80,
                cache_read: 300,
                cache_write: 0,
            },
        })
    );
}

#[tokio::test]
async fn test_openai_completions_sse_stream_parsing() {
    let fixture = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"Step 1. \"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Checking files.\"},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_0\",\"type\":\"function\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\"}}]},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"x.rs\\\"}\"}},{\"index\":1,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"y.rs\\\"}\"}}]},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":55,\"prompt_tokens_details\":{\"cached_tokens\":600}}}\n\n",
        "data: [DONE]\n\n",
    );

    let raw_stream = stream::iter(chunk_bytes(fixture, 29));
    let cancel = CancellationToken::new();
    let mut parsed = parse_sse_byte_stream(
        raw_stream,
        CompletionsSseParser::new("magpie"),
        "magpie".to_string(),
        cancel,
    );

    let mut events = Vec::new();
    while let Some(item) = parsed.next().await {
        events.push(item.expect("no error"));
    }

    assert!(events.contains(&LlmStreamEvent::ThinkingDelta("Step 1. ".to_string())));
    assert!(events.contains(&LlmStreamEvent::TextDelta("Checking files.".to_string())));
    assert!(events.contains(&LlmStreamEvent::ToolCallStart {
        index: 0,
        id: "call_0".to_string(),
        name: "read_file".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallArgsDelta {
        index: 0,
        partial_json: "{\"path\":".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallArgsDelta {
        index: 0,
        partial_json: "\"x.rs\"}".to_string(),
    }));
    assert!(events.contains(&LlmStreamEvent::ToolCallStart {
        index: 1,
        id: "call_1".to_string(),
        name: "read_file".to_string(),
    }));
    assert_eq!(
        events.last(),
        Some(&LlmStreamEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input: 400, // 1000 - 600 cached
                output: 55,
                cache_read: 600,
                cache_write: 0,
            },
        })
    );
}

#[tokio::test]
async fn test_sse_stream_cancellation_aborts_immediately() {
    let cancel = CancellationToken::new();
    let cancel_clone = cancel.clone();

    let raw_stream = stream::unfold(0usize, move |step| {
        let cancel_inner = cancel_clone.clone();
        async move {
            match step {
                0 => Some((
                    Ok::<Bytes, std::io::Error>(Bytes::from(
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n",
                    )),
                    1,
                )),
                1 => {
                    cancel_inner.cancel();
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    None
                }
                _ => None,
            }
        }
    });
    let raw_stream = Box::pin(raw_stream);

    let mut parsed = parse_sse_byte_stream(
        raw_stream,
        CompletionsSseParser::new("magpie"),
        "magpie".to_string(),
        cancel,
    );

    let first = parsed.next().await.expect("first event").expect("ok");
    assert_eq!(first, LlmStreamEvent::TextDelta("hi".to_string()));

    let second = parsed.next().await.expect("abort error");
    assert!(matches!(second, Err(DoorError::Aborted)));
    assert!(parsed.next().await.is_none());
}

// ---------------------------------------------------------------------------
// HttpTransport retry + live mock HTTP streaming test
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_http_transport_retries_429_then_streams_anthropic() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        // Attempt 1: return 429 Too Many Requests.
        {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let resp = "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: 36\r\n\r\n{\"error\":{\"message\":\"rate limited\"}}";
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
        // Attempt 2: return 200 SSE stream.
        {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let sse_body = concat!(
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Recovered!\"}}\n\n",
                "event: message_delta\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n",
                "event: message_stop\n",
                "data: {\"type\":\"message_stop\"}\n\n",
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
                sse_body.len(),
                sse_body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let transport = HttpTransport::with_config(HttpTransportConfig {
        max_retries: 2,
        initial_backoff: Duration::from_millis(10),
        max_backoff: Duration::from_millis(50),
        connect_timeout: Duration::from_secs(5),
    });

    let mut req = base_request(WireProtocol::AnthropicMessages);
    req.base_url = format!("http://{addr}");
    req.messages.push(LlmMessage {
        role: LlmRole::User,
        content: vec![ContentBlock::Text {
            text: "ping".to_string(),
        }],
        tool_call_id: None,
        tool_name: None,
        is_error: false,
    });

    let mut stream = transport
        .stream(req, CancellationToken::new())
        .await
        .expect("stream started after retry");

    let mut text = String::new();
    let mut done_reason = None;
    while let Some(ev) = stream.next().await {
        match ev.expect("ok event") {
            LlmStreamEvent::TextDelta(t) => text.push_str(&t),
            LlmStreamEvent::Done { stop_reason, .. } => done_reason = Some(stop_reason),
            _ => {}
        }
    }

    assert_eq!(text, "Recovered!");
    assert_eq!(done_reason, Some(StopReason::EndTurn));
    server.await.unwrap();
}

// ---------------------------------------------------------------------------
// ModelCatalog tests
// ---------------------------------------------------------------------------

#[test]
fn test_catalog_route_matching_and_overrides() {
    let toml_cfg = r#"
[providers.magpie]
base_url = "http://127.0.0.1:3425"
default_protocol = "openai-completions"
supports_mid_convo_system_messages = true
discover_models = true

[[providers.magpie.protocol_routes]]
pattern = "*agy-cli/*"
protocol = "anthropic-messages"
reasoning = true
thinking_levels = ["off", "low", "medium", "high", "xhigh"]
context_window = 1000000
max_tokens = 65536

[[providers.magpie.protocol_routes]]
pattern = "*codex/*"
protocol = "openai-responses"
reasoning = true
thinking_levels = ["off", "medium", "high", "xhigh"]

[[providers.magpie.models]]
id = "remote/agy-cli/custom-override"
name = "Custom Override"
protocol = "openai-responses"
base_url = "http://127.0.0.1:9999"
reasoning = true
thinking_levels = ["off", "high"]
context_window = 32000
max_tokens = 4096
input_cost_per_million = 3.0
output_cost_per_million = 15.0
"#;

    let catalog = ModelCatalog::from_toml_str(toml_cfg).expect("parse toml");

    // Wildcard route match for agy-cli -> AnthropicMessages.
    let neon = catalog
        .resolve("magpie", "remote/agy-cli/gemini-4-neon")
        .expect("resolve neon");
    assert_eq!(neon.protocol, WireProtocol::AnthropicMessages);
    assert_eq!(neon.context_window, 1_000_000);
    assert_eq!(neon.max_tokens, 65_536);
    assert!(neon.reasoning);
    assert!(neon.supports_mid_convo_system_messages);

    // Wildcard route match for codex -> OpenaiResponses.
    let codex = catalog
        .resolve("magpie", "codex/gpt-5.3-codex")
        .expect("resolve codex");
    assert_eq!(codex.protocol, WireProtocol::OpenaiResponses);
    assert_eq!(codex.thinking_levels, vec!["off", "medium", "high", "xhigh"]);

    // Default protocol fallback for unmatched model.
    let local = catalog
        .resolve("magpie", "remote/qwen3.6-35b-a3b")
        .expect("resolve local");
    assert_eq!(local.protocol, WireProtocol::OpenaiCompletions);
    assert!(!local.reasoning);
    assert_eq!(local.thinking_levels, vec!["off"]);

    // Explicit model override beats wildcard route.
    let overridden = catalog
        .resolve("magpie", "remote/agy-cli/custom-override")
        .expect("resolve override");
    assert_eq!(overridden.protocol, WireProtocol::OpenaiResponses);
    assert_eq!(overridden.base_url, "http://127.0.0.1:9999");
    assert_eq!(overridden.context_window, 32_000);
    assert_eq!(overridden.max_tokens, 4096);
    assert_eq!(overridden.thinking_levels, vec!["off", "high"]);

    let cost = overridden
        .pricing
        .estimate_cost(&TokenUsage {
            input: 1_000_000,
            output: 500_000,
            cache_read: 0,
            cache_write: 0,
        })
        .expect("cost");
    assert!((cost - 10.5).abs() < 1e-9);
    assert_eq!(
        ModelPricing::default().estimate_cost(&TokenUsage::default()),
        None
    );
}

#[test]
fn test_catalog_api_key_cmd_and_debug_redaction() {
    let mut providers = HashMap::new();
    providers.insert(
        "testprov".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:1234".to_string(),
            default_protocol: WireProtocol::OpenaiCompletions,
            api_key_env: None,
            api_key_cmd: Some(vec![
                "sh".to_string(),
                "-c".to_string(),
                "printf 'super-secret-token-value\\n'".to_string(),
            ]),
            headers: HashMap::new(),
            supports_mid_convo_system_messages: false,
            discover_models: false,
            protocol_routes: Vec::new(),
            models: Vec::new(),
        },
    );

    let catalog = ModelCatalog::new(ProvidersConfig { providers });
    let resolved = catalog.resolve("testprov", "m1").expect("resolve");
    assert_eq!(
        resolved.api_key.as_deref(),
        Some("super-secret-token-value")
    );

    let debug_str = format!("{resolved:?}");
    assert!(!debug_str.contains("super-secret-token-value"));
    assert!(debug_str.contains("<redacted>"));
}

#[test]
fn test_catalog_alias_resolution() {
    let mut providers = HashMap::new();
    providers.insert(
        "magpie".to_string(),
        ProviderConfig {
            models: vec![ModelConfig {
                id: "remote/agy-cli/gemini-4-neon".to_string(),
                name: None,
                protocol: Some(WireProtocol::AnthropicMessages),
                base_url: None,
                reasoning: true,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
                input_cost_per_million: None,
                output_cost_per_million: None,
                cache_read_cost_per_million: None,
                cache_write_cost_per_million: None,
            }],
            ..ProviderConfig::default()
        },
    );
    providers.insert(
        "openai".to_string(),
        ProviderConfig {
            models: vec![ModelConfig {
                id: "gpt-5".to_string(),
                name: None,
                protocol: Some(WireProtocol::OpenaiResponses),
                base_url: None,
                reasoning: true,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
                input_cost_per_million: None,
                output_cost_per_million: None,
                cache_read_cost_per_million: None,
                cache_write_cost_per_million: None,
            }],
            ..ProviderConfig::default()
        },
    );

    let catalog = ModelCatalog::new(ProvidersConfig { providers });
    let mut cfg = DoorConfig {
        default_provider: "magpie".to_string(),
        ..DoorConfig::default()
    };
    cfg.model_aliases
        .insert("neon".to_string(), "magpie/remote/agy-cli/gemini-4-neon".to_string());
    cfg.model_aliases
        .insert("fast".to_string(), "openai/gpt-5".to_string());
    cfg.model_aliases
        .insert("daily".to_string(), "neon".to_string());

    assert_eq!(
        catalog.resolve_alias(&cfg, "neon"),
        (
            "magpie".to_string(),
            "remote/agy-cli/gemini-4-neon".to_string()
        )
    );
    assert_eq!(
        catalog.resolve_alias(&cfg, "daily"),
        (
            "magpie".to_string(),
            "remote/agy-cli/gemini-4-neon".to_string()
        )
    );
    assert_eq!(
        catalog.resolve_alias(&cfg, "fast"),
        ("openai".to_string(), "gpt-5".to_string())
    );
    // Slash-bearing bare model_id should NOT split on "remote/".
    assert_eq!(
        catalog.resolve_alias(&cfg, "remote/agy-cli/gemini-4-neon"),
        (
            "magpie".to_string(),
            "remote/agy-cli/gemini-4-neon".to_string()
        )
    );
    // Bare model_id known under non-default provider resolves to that provider.
    assert_eq!(
        catalog.resolve_alias(&cfg, "gpt-5"),
        ("openai".to_string(), "gpt-5".to_string())
    );
    // Unknown bare model falls back to default_provider.
    assert_eq!(
        catalog.resolve_alias(&cfg, "unknown-model"),
        ("magpie".to_string(), "unknown-model".to_string())
    );
}

#[test]
fn test_catalog_to_draft_models_response_filtering_and_clamping() {
    let mut catalog = ModelCatalog::default_magpie();
    catalog.set_discovered(
        "magpie",
        vec![
            DiscoveredModel {
                id: "agy-cli/gemini-4-neon".to_string(),
                name: Some("Gemini 4 Neon".to_string()),
                reasoning: None,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
            },
            DiscoveredModel {
                id: "codex/gpt-5.3-codex".to_string(),
                name: Some("GPT-5.3 Codex".to_string()),
                reasoning: None,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
            },
            DiscoveredModel {
                id: "remote/qwen3.6-35b-a3b".to_string(),
                name: Some("Qwen 3.6".to_string()),
                reasoning: Some(false),
                thinking_levels: None,
                context_window: Some(8192),
                max_tokens: Some(1024),
            },
            DiscoveredModel {
                id: "auto/default".to_string(),
                name: None,
                reasoning: None,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
            },
        ],
    );

    let mut cfg = DoorConfig {
        default_provider: "magpie".to_string(),
        default_model: "agy-cli/gemini-4-neon".to_string(),
        default_thinking_level: "max".to_string(), // clamped to xhigh for neon!
        enabled_models: vec![
            "magpie/agy-cli/*".to_string(),
            "magpie/codex/*".to_string(),
        ],
        ..DoorConfig::default()
    };
    cfg.per_model_thinking
        .insert("magpie/codex/gpt-5.3-codex".to_string(), "minimal".to_string()); // clamped to low!

    let resp = catalog.to_draft_models_response(&cfg);
    assert_eq!(resp.models.len(), 2);

    let neon = resp
        .models
        .iter()
        .find(|m| m.model.id == "agy-cli/gemini-4-neon")
        .expect("neon included");
    assert_eq!(neon.default_thinking_level, None);

    let codex = resp
        .models
        .iter()
        .find(|m| m.model.id == "codex/gpt-5.3-codex")
        .expect("codex included");
    assert_eq!(codex.default_thinking_level.as_deref(), Some("low"));

    let def = resp.default_model.expect("default model");
    assert_eq!(def.provider, "magpie");
    assert_eq!(def.id, "agy-cli/gemini-4-neon");
    // "max" clamped to neon's max supported level ("xhigh").
    assert_eq!(resp.default_thinking_level, "xhigh");
}

#[tokio::test]
async fn test_catalog_live_discovery_and_offline_fallback() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = sock.read(&mut buf).await;
        let body: Value = json!({
            "data": [
                { "id": "agy-cli/gemini-4-neon", "name": "Gemini Neon" },
                { "id": "codex/gpt-5.3-codex", "context_window": 400000 }
            ]
        });
        let body_str = body.to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body_str.len(),
            body_str
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let mut providers = HashMap::new();
    providers.insert(
        "live".to_string(),
        ProviderConfig {
            base_url: format!("http://{addr}"),
            discover_models: true,
            protocol_routes: vec![ProtocolRoute {
                pattern: "*agy-cli/*".to_string(),
                protocol: WireProtocol::AnthropicMessages,
                base_url: None,
                reasoning: Some(true),
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
            }],
            ..ProviderConfig::default()
        },
    );
    providers.insert(
        "offline".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:1".to_string(),
            discover_models: true,
            models: vec![ModelConfig {
                id: "static-fallback".to_string(),
                name: Some("Static Fallback".to_string()),
                protocol: None,
                base_url: None,
                reasoning: false,
                thinking_levels: None,
                context_window: None,
                max_tokens: None,
                input_cost_per_million: None,
                output_cost_per_million: None,
                cache_read_cost_per_million: None,
                cache_write_cost_per_million: None,
            }],
            ..ProviderConfig::default()
        },
    );

    let mut catalog = ModelCatalog::new(ProvidersConfig { providers });
    let client = reqwest::Client::new();
    catalog
        .discover_with_timeout(&client, Duration::from_millis(500))
        .await;
    server.await.unwrap();

    let draft = catalog.to_draft_models_response(&DoorConfig::default());
    let ids: Vec<(&str, &str)> = draft
        .models
        .iter()
        .map(|m| (m.model.provider.as_str(), m.model.id.as_str()))
        .collect();
    assert!(ids.contains(&("live", "agy-cli/gemini-4-neon")));
    assert!(ids.contains(&("live", "codex/gpt-5.3-codex")));
    assert!(ids.contains(&("offline", "static-fallback")));
}

#[tokio::test]
async fn test_sse_error_and_incomplete_handling() {
    // Anthropic SSE error event.
    let err_sse = "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"busy\"}}\n\n";
    let mut s = parse_sse_byte_stream(
        stream::iter(chunk_bytes(err_sse, 19)),
        AnthropicSseParser::new("anthropic"),
        "anthropic".to_string(),
        CancellationToken::new(),
    );
    let err = s.next().await.expect("item").unwrap_err();
    assert!(matches!(err, DoorError::Llm { message, .. } if message.contains("busy")));

    // OpenAI Responses incomplete (max_output_tokens).
    let inc_sse = "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":100,\"output_tokens\":64}}}\n\n";
    let mut s = parse_sse_byte_stream(
        stream::iter(chunk_bytes(inc_sse, 25)),
        ResponsesSseParser::new("openai"),
        "openai".to_string(),
        CancellationToken::new(),
    );
    let ev = s.next().await.expect("item").expect("ok");
    assert_eq!(
        ev,
        LlmStreamEvent::Done {
            stop_reason: StopReason::MaxTokens,
            usage: TokenUsage {
                input: 100,
                output: 64,
                cache_read: 0,
                cache_write: 0,
            },
        }
    );

    // OpenAI Responses failed.
    let fail_sse = "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"upstream failed\"}}}\n\n";
    let mut s = parse_sse_byte_stream(
        stream::iter(chunk_bytes(fail_sse, 21)),
        ResponsesSseParser::new("openai"),
        "openai".to_string(),
        CancellationToken::new(),
    );
    let err = s.next().await.expect("item").unwrap_err();
    assert!(matches!(err, DoorError::Llm { message, .. } if message.contains("upstream failed")));

    // Pre-cancelled HttpTransport returns Aborted immediately.
    let transport = HttpTransport::new();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let res = transport
        .stream(base_request(WireProtocol::OpenaiCompletions), cancel)
        .await;
    assert!(matches!(res, Err(DoorError::Aborted)));
}

// ---------------------------------------------------------------------------
// Audit regression tests (P1 / P2 fixes)
// ---------------------------------------------------------------------------

#[test]
fn test_resolved_model_debug_redacts_extra_headers() {
    let mut providers = HashMap::new();
    providers.insert(
        "secure".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:8080".to_string(),
            default_protocol: WireProtocol::OpenaiCompletions,
            api_key_env: None,
            api_key_cmd: None,
            headers: HashMap::from([
                (
                    "Authorization".to_string(),
                    "Bearer super-secret-header-token".to_string(),
                ),
                ("x-api-key".to_string(), "sk-ant-secret-value".to_string()),
            ]),
            supports_mid_convo_system_messages: false,
            discover_models: false,
            protocol_routes: Vec::new(),
            models: Vec::new(),
        },
    );

    let catalog = ModelCatalog::new(ProvidersConfig { providers });
    let resolved = catalog.resolve("secure", "m1").expect("resolve");
    let debug_str = format!("{resolved:?}");

    // Header keys are visible for diagnostics, but header values are never leaked.
    assert!(debug_str.contains("Authorization"));
    assert!(debug_str.contains("x-api-key"));
    assert!(!debug_str.contains("super-secret-header-token"));
    assert!(!debug_str.contains("sk-ant-secret-value"));
}

#[test]
fn test_catalog_clamps_max_tokens_to_context_window() {
    let mut providers = HashMap::new();
    providers.insert(
        "local".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:8091".to_string(),
            default_protocol: WireProtocol::OpenaiCompletions,
            models: vec![
                ModelConfig {
                    id: "tiny-4k".to_string(),
                    name: None,
                    protocol: None,
                    base_url: None,
                    reasoning: false,
                    thinking_levels: None,
                    context_window: Some(4096),
                    max_tokens: None,
                    input_cost_per_million: None,
                    output_cost_per_million: None,
                    cache_read_cost_per_million: None,
                    cache_write_cost_per_million: None,
                },
                ModelConfig {
                    id: "small-8k".to_string(),
                    name: None,
                    protocol: None,
                    base_url: None,
                    reasoning: false,
                    thinking_levels: None,
                    context_window: Some(8192),
                    max_tokens: None,
                    input_cost_per_million: None,
                    output_cost_per_million: None,
                    cache_read_cost_per_million: None,
                    cache_write_cost_per_million: None,
                },
                ModelConfig {
                    id: "explicit-over-ctx".to_string(),
                    name: None,
                    protocol: None,
                    base_url: None,
                    reasoning: false,
                    thinking_levels: None,
                    context_window: Some(4096),
                    max_tokens: Some(32_000),
                    input_cost_per_million: None,
                    output_cost_per_million: None,
                    cache_read_cost_per_million: None,
                    cache_write_cost_per_million: None,
                },
            ],
            ..ProviderConfig::default()
        },
    );

    let catalog = ModelCatalog::new(ProvidersConfig { providers });

    let tiny = catalog.resolve("local", "tiny-4k").expect("resolve tiny");
    assert_eq!(tiny.context_window, 4096);
    assert_eq!(tiny.max_tokens, 2048);

    let small = catalog.resolve("local", "small-8k").expect("resolve small");
    assert_eq!(small.context_window, 8192);
    assert_eq!(small.max_tokens, 7936);

    let over = catalog
        .resolve("local", "explicit-over-ctx")
        .expect("resolve over");
    assert_eq!(over.max_tokens, 4096);
}

#[test]
fn test_anthropic_thinking_budget_respects_constrained_max_tokens() {
    // 1) max_tokens <= 1024 -> disable thinking cleanly.
    let mut req = base_request(WireProtocol::AnthropicMessages);
    req.thinking_level = "high".to_string();
    req.max_tokens = 1024;
    let body = anthropic::build_request_body(&req);
    assert!(body.get("thinking").is_none());
    assert_eq!(body["max_tokens"], 1024);

    // 2) 1024 < max_tokens <= 4096 -> cap budget_tokens down without bumping max_tokens.
    req.max_tokens = 4096;
    let body = anthropic::build_request_body(&req);
    assert_eq!(body["max_tokens"], 4096);
    assert_eq!(body["thinking"]["budget_tokens"], 3584);
    assert!(body["thinking"]["budget_tokens"].as_u64().unwrap() < 4096);

    req.max_tokens = 2048;
    let body = anthropic::build_request_body(&req);
    assert_eq!(body["max_tokens"], 2048);
    assert_eq!(body["thinking"]["budget_tokens"], 1536);

    // 3) max_tokens > 4096 -> bounded bump to at most max(request.max_tokens, budget + 1024).
    req.max_tokens = 8192;
    let body = anthropic::build_request_body(&req);
    assert_eq!(body["thinking"]["budget_tokens"], 16_384);
    assert_eq!(body["max_tokens"], 17_408);
}

#[test]
fn test_openai_responses_encrypted_reasoning_and_tool_result_images() {
    let mut req = base_request(WireProtocol::OpenaiResponses);
    req.thinking_level = "high".to_string();
    req.messages = vec![
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![
                ContentBlock::Text {
                    text: "Screenshot captured".to_string(),
                },
                ContentBlock::Image {
                    data: Some("iVBORw0KGgo=".to_string()),
                    mime_type: "image/png".to_string(),
                    blob_hash: None,
                    url: None,
                },
            ],
            tool_call_id: Some("fc_img".to_string()),
            tool_name: Some("screenshot".to_string()),
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "plain output".to_string(),
            }],
            tool_call_id: Some("fc_txt".to_string()),
            tool_name: Some("read".to_string()),
            is_error: false,
        },
    ];

    let body = openai_responses::build_request_body(&req);
    assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(body["store"], json!(false));

    let input = body["input"].as_array().unwrap();
    assert_eq!(input.len(), 2);
    assert_eq!(input[0]["type"], "function_call_output");
    assert_eq!(input[0]["call_id"], "fc_img");
    let img_output = input[0]["output"].as_array().expect("structured output array");
    assert_eq!(img_output.len(), 2);
    assert_eq!(img_output[0], json!({"type": "input_text", "text": "Screenshot captured"}));
    assert_eq!(
        img_output[1],
        json!({"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="})
    );

    // Text-only tool result stays a plain string.
    assert_eq!(input[1]["output"], "plain output");

    // When reasoning is off, include and store are not forced.
    req.thinking_level = "off".to_string();
    let off_body = openai_responses::build_request_body(&req);
    assert!(off_body.get("reasoning").is_none());
    assert!(off_body.get("include").is_none());
    assert!(off_body.get("store").is_none());
}

#[test]
fn test_openai_completions_tool_result_images_after_tool_run() {
    let mut req = base_request(WireProtocol::OpenaiCompletions);
    req.messages = vec![
        LlmMessage {
            role: LlmRole::Assistant,
            content: vec![
                ContentBlock::ToolCall {
                    id: "call_1".to_string(),
                    name: "screenshot".to_string(),
                    arguments: json!({}),
                },
                ContentBlock::ToolCall {
                    id: "call_2".to_string(),
                    name: "read".to_string(),
                    arguments: json!({"path": "a.txt"}),
                },
            ],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Image {
                data: Some("R0lGODlh".to_string()),
                mime_type: "image/gif".to_string(),
                blob_hash: None,
                url: None,
            }],
            tool_call_id: Some("call_1".to_string()),
            tool_name: Some("screenshot".to_string()),
            is_error: false,
        },
        LlmMessage {
            role: LlmRole::ToolResult,
            content: vec![ContentBlock::Text {
                text: "file body".to_string(),
            }],
            tool_call_id: Some("call_2".to_string()),
            tool_name: Some("read".to_string()),
            is_error: false,
        },
    ];

    let body = openai_completions::build_request_body(&req);
    let msgs = body["messages"].as_array().unwrap();
    // system + assistant + tool(call_1) + tool(call_2) + follow-up user(images)
    assert_eq!(msgs.len(), 5);
    assert_eq!(msgs[2]["role"], "tool");
    assert_eq!(msgs[2]["tool_call_id"], "call_1");
    assert_eq!(msgs[2]["content"], "[image attached in follow-up user message]");
    assert_eq!(msgs[3]["role"], "tool");
    assert_eq!(msgs[3]["tool_call_id"], "call_2");
    assert_eq!(msgs[3]["content"], "file body");

    // Follow-up user message carries the image after all consecutive tool responses.
    assert_eq!(msgs[4]["role"], "user");
    let parts = msgs[4]["content"].as_array().expect("image content array");
    assert_eq!(parts[0]["type"], "text");
    assert_eq!(
        parts[1],
        json!({
            "type": "image_url",
            "image_url": { "url": "data:image/gif;base64,R0lGODlh" }
        })
    );
}

#[test]
fn test_to_draft_models_response_resolves_default_model_alias() {
    let mut providers = HashMap::new();
    providers.insert(
        "magpie".to_string(),
        ProviderConfig {
            models: vec![ModelConfig {
                id: "agy-cli/gemini-4-neon".to_string(),
                name: None,
                protocol: Some(WireProtocol::AnthropicMessages),
                base_url: None,
                reasoning: true,
                thinking_levels: Some(vec!["off".to_string(), "high".to_string()]),
                context_window: None,
                max_tokens: None,
                input_cost_per_million: None,
                output_cost_per_million: None,
                cache_read_cost_per_million: None,
                cache_write_cost_per_million: None,
            }],
            ..ProviderConfig::default()
        },
    );
    providers.insert(
        "openai".to_string(),
        ProviderConfig {
            models: vec![ModelConfig {
                id: "gpt-5-mini".to_string(),
                name: None,
                protocol: Some(WireProtocol::OpenaiResponses),
                base_url: None,
                reasoning: true,
                thinking_levels: Some(vec!["off".to_string(), "low".to_string(), "medium".to_string()]),
                context_window: None,
                max_tokens: None,
                input_cost_per_million: None,
                output_cost_per_million: None,
                cache_read_cost_per_million: None,
                cache_write_cost_per_million: None,
            }],
            ..ProviderConfig::default()
        },
    );

    let catalog = ModelCatalog::new(ProvidersConfig { providers });
    let cfg = DoorConfig {
        default_provider: "magpie".to_string(),
        default_model: "fast".to_string(),
        default_thinking_level: "high".to_string(),
        model_aliases: HashMap::from([("fast".to_string(), "openai/gpt-5-mini".to_string())]),
        ..DoorConfig::default()
    };

    let resp = catalog.to_draft_models_response(&cfg);
    let def = resp.default_model.expect("default model resolved");
    assert_eq!(def.provider, "openai");
    assert_eq!(def.id, "gpt-5-mini");
    // "high" clamped to gpt-5-mini's highest supported level ("medium").
    assert_eq!(resp.default_thinking_level, "medium");
}

#[tokio::test]
async fn test_http_transport_retries_529_and_skips_retry_on_500_context_overflow() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        // Request 1: 529 Overloaded -> retried.
        {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"error":{"type":"overloaded_error","message":"Overloaded"}}"#;
            let resp = format!(
                "HTTP/1.1 529 Overloaded\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
        // Request 2: 200 SSE stream succeeds.
        {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let sse_body = concat!(
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"OK-529\"}}\n\n",
                "event: message_stop\n",
                "data: {\"type\":\"message_stop\"}\n\n",
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
                sse_body.len(),
                sse_body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
        // Request 3: 500 with context overflow body -> must NOT be retried.
        {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"prompt exceeds the available context size"}}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let transport = HttpTransport::with_config(HttpTransportConfig {
        max_retries: 2,
        initial_backoff: Duration::from_millis(10),
        max_backoff: Duration::from_millis(50),
        connect_timeout: Duration::from_secs(5),
    });

    let mut req = base_request(WireProtocol::AnthropicMessages);
    req.base_url = format!("http://{addr}");
    req.messages.push(LlmMessage {
        role: LlmRole::User,
        content: vec![ContentBlock::Text {
            text: "ping".to_string(),
        }],
        tool_call_id: None,
        tool_name: None,
        is_error: false,
    });

    // 529 recovers on retry.
    let mut stream = transport
        .stream(req.clone(), CancellationToken::new())
        .await
        .expect("529 should retry and succeed");
    let mut text = String::new();
    while let Some(ev) = stream.next().await {
        if let LlmStreamEvent::TextDelta(t) = ev.expect("ok event") {
            text.push_str(&t);
        }
    }
    assert_eq!(text, "OK-529");

    // 500 with context overflow fails immediately without retry and preserves error code.
    let err = transport
        .stream(req, CancellationToken::new())
        .await
        .err()
        .expect("overflow must return Err");
    assert!(err.is_context_overflow(), "expected context overflow: {err}");
    assert!(
        err.to_string().contains("context_length_exceeded"),
        "expected error code preserved: {err}"
    );
    server.await.unwrap();
}

#[test]
fn test_openai_completions_reasoning_effort_off_and_xhigh() {
    let mut req = base_request(WireProtocol::OpenaiCompletions);
    req.thinking_level = "xhigh".to_string();
    let body = openai_completions::build_request_body(&req);
    assert_eq!(body["reasoning_effort"], "xhigh");

    req.thinking_level = "off".to_string();
    req.reasoning = true;
    let body = openai_completions::build_request_body(&req);
    assert_eq!(body["reasoning_effort"], "none");

    req.reasoning = false;
    let body = openai_completions::build_request_body(&req);
    assert!(body.get("reasoning_effort").is_none());
}

#[test]
fn test_parse_discovered_models_supported_reasoning_efforts_and_max_model_len() {
    let payload = json!({
        "object": "list",
        "data": [{
            "id": "local/qwen4-35b-a3b",
            "max_model_len": 131072,
            "supported_reasoning_efforts": ["none", "low", "medium", "high", "xhigh"]
        }]
    });
    let models = crate::catalog::parse_discovered_models(&payload);
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].context_window, Some(131072));
    assert_eq!(
        models[0].thinking_levels,
        Some(vec![
            "off".to_string(),
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ])
    );

    let mut providers = HashMap::new();
    providers.insert(
        "magpie".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:3425".to_string(),
            default_protocol: WireProtocol::OpenaiCompletions,
            ..ProviderConfig::default()
        },
    );
    let mut catalog = ModelCatalog::new(ProvidersConfig { providers });
    catalog.set_discovered("magpie", models);

    let resolved = catalog
        .resolve("magpie", "local/qwen4-35b-a3b")
        .expect("resolved");
    assert!(resolved.reasoning);
    assert_eq!(resolved.context_window, 131072);
    assert_eq!(
        resolved.thinking_levels,
        vec!["off", "low", "medium", "high", "xhigh"]
    );
}
