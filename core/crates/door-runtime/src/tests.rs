use crate::NodeRuntime;
use async_trait::async_trait;
use door_ext::LuaExtCatalog;
use door_llm::ModelCatalog;
use door_mcp::{InMemoryMcpPersistence, McpManager};
use door_proto::{
    ContentBlock, CreateSessionRequest, DoorConfig, DoorError, DoorPaths, DoorResult, EntryPayload,
    LlmEventStream, LlmRequest, LlmRole, LlmStreamEvent, LlmTransport, ModelConfig, NodePort,
    ProviderConfig, ProvidersConfig, ScopesConfig, SessionAction, SessionEventPayload, SessionId,
    SessionLifecycle, SessionStatus, StopReason, TokenUsage, WireProtocol,
};
use door_store::DoorStore;
use futures::StreamExt;
use futures::stream;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type MockHandler =
    Arc<dyn Fn(LlmRequest, CancellationToken) -> DoorResult<LlmEventStream> + Send + Sync>;

struct MockLlmTransport {
    requests: Arc<Mutex<Vec<LlmRequest>>>,
    handler: MockHandler,
}

impl MockLlmTransport {
    fn from_fn<F>(f: F) -> Arc<Self>
    where
        F: Fn(LlmRequest, CancellationToken) -> DoorResult<LlmEventStream> + Send + Sync + 'static,
    {
        Arc::new(Self {
            requests: Arc::new(Mutex::new(Vec::new())),
            handler: Arc::new(f),
        })
    }

    fn from_queue(responses: Vec<Vec<LlmStreamEvent>>) -> Arc<Self> {
        let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
        Self::from_fn(move |_req, _cancel| {
            let events = queue
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| text_response("fallback"));
            Ok(stream::iter(events.into_iter().map(Ok)).boxed())
        })
    }

    fn recorded(&self) -> Vec<LlmRequest> {
        self.requests.lock().unwrap().clone()
    }
}

#[async_trait]
impl LlmTransport for MockLlmTransport {
    async fn stream(
        &self,
        request: LlmRequest,
        cancel: CancellationToken,
    ) -> DoorResult<LlmEventStream> {
        self.requests.lock().unwrap().push(request.clone());
        (self.handler)(request, cancel)
    }
}

fn text_response(text: &str) -> Vec<LlmStreamEvent> {
    vec![
        LlmStreamEvent::TextDelta(text.to_string()),
        LlmStreamEvent::Done {
            stop_reason: StopReason::EndTurn,
            usage: TokenUsage {
                input: 100,
                output: 25,
                cache_read: 50,
                cache_write: 0,
            },
        },
    ]
}

fn tool_call_response(calls: Vec<(&str, &str, serde_json::Value)>) -> Vec<LlmStreamEvent> {
    let mut events = Vec::new();
    for (index, (id, name, args)) in calls.into_iter().enumerate() {
        events.push(LlmStreamEvent::ToolCallStart {
            index,
            id: id.to_string(),
            name: name.to_string(),
        });
        events.push(LlmStreamEvent::ToolCallArgsDelta {
            index,
            partial_json: args.to_string(),
        });
    }
    events.push(LlmStreamEvent::Done {
        stop_reason: StopReason::ToolUse,
        usage: TokenUsage {
            input: 120,
            output: 30,
            cache_read: 40,
            cache_write: 0,
        },
    });
    events
}

struct TestEnv {
    dir: PathBuf,
    workspace: PathBuf,
    runtime: Arc<NodeRuntime>,
    store: DoorStore,
}

impl TestEnv {
    fn new(
        llm: Arc<dyn LlmTransport>,
        mut config: DoorConfig,
        ext_catalog: Arc<LuaExtCatalog>,
    ) -> Self {
        let dir = std::env::temp_dir().join(format!("door-runtime-test-{}", Uuid::new_v4()));
        let config_dir = dir.join("config");
        let data_dir = dir.join("data");
        let runtime_dir = dir.join("run");
        let workspace = dir.join("workspace");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&runtime_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let paths = DoorPaths::from_dirs(config_dir, data_dir.clone(), runtime_dir);
        let store = DoorStore::open_in_memory(paths.blobs_dir()).unwrap();

        let mut providers = HashMap::new();
        providers.insert(
            "mock".to_string(),
            ProviderConfig {
                base_url: "http://127.0.0.1:1".to_string(),
                default_protocol: WireProtocol::AnthropicMessages,
                supports_mid_convo_system_messages: true,
                discover_models: false,
                models: vec![ModelConfig {
                    id: "test-model".to_string(),
                    name: Some("Test Model".to_string()),
                    protocol: Some(WireProtocol::AnthropicMessages),
                    base_url: None,
                    reasoning: true,
                    thinking_levels: Some(vec![
                        "off".to_string(),
                        "low".to_string(),
                        "high".to_string(),
                    ]),
                    context_window: Some(100_000),
                    max_tokens: Some(4096),
                    input_cost_per_million: Some(1.0),
                    output_cost_per_million: Some(2.0),
                    cache_read_cost_per_million: Some(0.1),
                    cache_write_cost_per_million: Some(1.25),
                }],
                ..ProviderConfig::default()
            },
        );
        let catalog = ModelCatalog::new(ProvidersConfig { providers });

        config.default_provider = "mock".to_string();
        config.default_model = "test-model".to_string();
        config.default_thinking_level = "low".to_string();
        config.session_eviction_secs = 0;

        let mcp = McpManager::new(Arc::new(InMemoryMcpPersistence::new()));
        let runtime = NodeRuntime::new(
            config,
            paths,
            store.clone(),
            catalog,
            llm,
            mcp,
            ext_catalog,
            ScopesConfig::default(),
        );

        Self {
            dir,
            workspace,
            runtime,
            store,
        }
    }

    fn default_config() -> DoorConfig {
        let mut cfg = DoorConfig::default();
        cfg.auto_title.enabled = false;
        cfg.compaction.enabled = false;
        cfg
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn wait_for_idle(rt: &Arc<NodeRuntime>, session_id: &SessionId, timeout_ms: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if let Ok(snap) = rt.get_snapshot(session_id).await
            && !snap.is_streaming
            && !snap.is_compacting
            && snap.queue.is_empty()
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for session {session_id} to become idle"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

async fn wait_until<F, Fut>(timeout_ms: u64, mut cond: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if cond().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for condition"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn test_multi_turn_tool_loop_and_output_guard_blob() {
    let mock = MockLlmTransport::from_queue(vec![
        tool_call_response(vec![(
            "tc1",
            "bash",
            json!({ "command": "printf 'hello door\nline two\n' > demo.txt" }),
        )]),
        tool_call_response(vec![("tc2", "read", json!({ "path": "demo.txt" }))]),
        tool_call_response(vec![(
            "tc3",
            "bash",
            json!({ "command": "seq 1 400" }),
        )]),
        text_response("All tools succeeded."),
    ]);

    let mut cfg = TestEnv::default_config();
    cfg.output_guard.max_bytes = 256;
    cfg.output_guard.max_lines = 20;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));

    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Tool Loop".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Create, read, edit demo.txt and run seq".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    // Wait for final EndTurn event.
    let mut final_stop = None;
    let wait_res = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(ev) = stream.next().await {
            if let SessionEventPayload::TurnEnded { stop_reason, .. } = ev.payload
                && stop_reason != StopReason::ToolUse
            {
                final_stop = Some(stop_reason);
                break;
            }
        }
    })
    .await;
    assert!(wait_res.is_ok(), "turn loop did not finish in time");
    assert_eq!(final_stop, Some(StopReason::EndTurn));

    // Verify file content written via bash.
    let content = std::fs::read_to_string(env.workspace.join("demo.txt")).unwrap();
    assert_eq!(content, "hello door\nline two\n");

    // Verify OutputGuard offloaded oversized bash output into DoorStore blob.
    let branch = env.store.get_active_branch(&summary.id).unwrap();
    let bash_result = branch
        .iter()
        .find_map(|e| match &e.payload {
            EntryPayload::ToolResult {
                tool_name,
                full_output_blob: Some(blob),
                content,
                ..
            } if tool_name == "bash" => Some((blob.clone(), content.clone())),
            _ => None,
        })
        .expect("expected bash ToolResult entry with full_output_blob");

    let (blob_bytes, mime) = env.runtime.read_blob(&bash_result.0).await.unwrap();
    assert!(mime.starts_with("text/plain"));
    let full_text = String::from_utf8(blob_bytes).unwrap();
    assert!(full_text.contains("400"));
    assert!(full_text.len() > 1000);

    // Ensure 4 LLM calls happened across the 3 tool rounds + final reply,
    // and removed write/edit tools are not exposed.
    let recorded = mock.recorded();
    assert_eq!(recorded.len(), 4);
    let tool_names: Vec<&str> = recorded[0].tools.iter().map(|t| t.name.as_str()).collect();
    assert!(tool_names.contains(&"bash"));
    assert!(tool_names.contains(&"read"));
    assert!(!tool_names.contains(&"write"));
    assert!(!tool_names.contains(&"edit"));
}

#[tokio::test]
async fn test_prompt_cache_invariant_and_tail_system_updates() {
    let turn_counter = Arc::new(AtomicUsize::new(0));
    let tc = Arc::clone(&turn_counter);
    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = tc.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            // Turn 1 round 1: load deferred tool `list_mcp_resources` via tool_search -> changes <deferred_tools>
            0 => tool_call_response(vec![(
                "ts1",
                "tool_search",
                json!({ "names": ["list_mcp_resources"] }),
            )]),
            1 => text_response("Loaded list_mcp_resources."),
            // Turn 2: no dynamic sections change -> no new SystemUpdate should be emitted!
            _ => text_response("Second turn done."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.mcp.expose_resources = true;
    let env = TestEnv::new(
        mock.clone(),
        cfg,
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Cache Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 1".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "t1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 2".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "t2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 3 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = mock.recorded();
    assert_eq!(reqs.len(), 3);

    // Fixed system_prompt prefix MUST be byte-identical across every call!
    assert_eq!(reqs[0].system_prompt, reqs[1].system_prompt);
    assert_eq!(reqs[1].system_prompt, reqs[2].system_prompt);

    // Call 0: list_mcp_resources is NOT in active tools yet; dynamic updates are LlmRole::System in tail.
    assert!(!reqs[0].tools.iter().any(|t| t.name == "list_mcp_resources"));
    let sys_count_0 = reqs[0]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .count();
    assert!(sys_count_0 >= 1, "expected initial tail SystemUpdate messages");

    // Call 1 (after tool_search): list_mcp_resources IS now in active tools, and <deferred_tools> delta was appended in tail.
    assert!(reqs[1].tools.iter().any(|t| t.name == "list_mcp_resources"));
    let sys_count_1 = reqs[1]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .count();
    assert_eq!(
        sys_count_1,
        sys_count_0 + 1,
        "expected exactly one tail SystemUpdate for updated <deferred_tools>"
    );

    // Call 2 (no section changed): zero additional SystemUpdate entries!
    let sys_count_2 = reqs[2]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .count();
    assert_eq!(
        sys_count_2, sys_count_1,
        "unchanged dynamic sections must not emit duplicate SystemUpdate entries"
    );
}

#[tokio::test]
async fn test_abort_mid_stream() {
    let mock = MockLlmTransport::from_fn(|_req, cancel| {
        let s = async_stream_abort(cancel);
        Ok(s)
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Abort Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Stream forever".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "ab1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    // Wait for first delta, then abort.
    let mut saw_delta = false;
    let mut saw_aborted = false;
    let res = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            match ev.payload {
                SessionEventPayload::ContentDelta { .. } if !saw_delta => {
                    saw_delta = true;
                    env.runtime
                        .send_action(&summary.id, SessionAction::Abort { take_queue: false })
                        .await
                        .unwrap();
                }
                SessionEventPayload::TurnEnded {
                    stop_reason: StopReason::Aborted,
                    ..
                } => {
                    saw_aborted = true;
                    break;
                }
                _ => {}
            }
        }
    })
    .await;

    assert!(res.is_ok(), "abort test timed out");
    assert!(saw_delta);
    assert!(saw_aborted);
    wait_for_idle(&env.runtime, &summary.id, 3000).await;
    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert_eq!(snap.status, SessionStatus::Idle);
}

fn async_stream_abort(cancel: CancellationToken) -> LlmEventStream {
    let first = stream::once(async { Ok(LlmStreamEvent::TextDelta("partial ".to_string())) });
    let wait = stream::once(async move {
        cancel.cancelled().await;
        Err(DoorError::Aborted)
    });
    first.chain(wait).boxed()
}

#[tokio::test]
async fn test_steer_and_followup_queues() {
    let count = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&count);
    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = c.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            // Round 0: slow bash tool gives us time to queue steer & followUp.
            0 => tool_call_response(vec![(
                "sl1",
                "bash",
                json!({ "command": "sleep 0.25 && echo tool_done" }),
            )]),
            // Round 1: completes Turn 1 after receiving STEER_NOW.
            1 => text_response("Turn 1 complete after steer."),
            // Round 2: Turn 2 triggered automatically by FOLLOW_UP_LATER.
            _ => text_response("Turn 2 complete after followUp."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Queue Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Start slow tool".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "q0".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    // Wait for ToolStarted, then enqueue followUp and steer.
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ToolStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "FOLLOW_UP_LATER".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "q_follow".to_string(),
                mode: Some("followUp".to_string()),
            },
        )
        .await
        .unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "STEER_NOW".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "q_steer".to_string(),
                mode: Some("steer".to_string()),
            },
        )
        .await
        .unwrap();

    wait_until(6000, || async { mock.recorded().len() >= 3 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = mock.recorded();
    assert_eq!(reqs.len(), 3);

    // Round 1 MUST contain STEER_NOW and MUST NOT contain FOLLOW_UP_LATER yet!
    let r1_text = messages_to_text(&reqs[1]);
    assert!(r1_text.contains("STEER_NOW"), "steer missing in round 1: {r1_text}");
    assert!(
        !r1_text.contains("FOLLOW_UP_LATER"),
        "followUp leaked into round 1: {r1_text}"
    );

    // Round 2 MUST contain FOLLOW_UP_LATER!
    let r2_text = messages_to_text(&reqs[2]);
    assert!(
        r2_text.contains("FOLLOW_UP_LATER"),
        "followUp missing in round 2: {r2_text}"
    );
}

#[tokio::test]
async fn test_in_session_compaction() {
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        let msg_text = messages_to_text(&req);
        if msg_text.contains("Summarize the conversation above") {
            Ok(stream::iter(
                text_response(
                    "<analysis>internal scratchpad to strip</analysis>\n<summary>COMPACT_SUMMARY_CONTENT</summary>",
                )
                .into_iter()
                .map(Ok),
            )
            .boxed())
        } else {
            Ok(stream::iter(text_response("Regular reply").into_iter().map(Ok)).boxed())
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.compaction.keep_recent_tokens = 25;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Compaction Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Send 2 turns so turn 1 is older and turn 2 is kept within keep_recent_tokens.
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: format!(
                    "OLD_SECRET_CONTEXT_BEFORE_COMPACT {}",
                    "x".repeat(400)
                ),
                images: Vec::new(),
                client_id: "c1".to_string(),
                mode: None,
                files: Vec::new(),
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "RECENT_KEPT_TURN_MARKER".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c1b".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(&summary.id, SessionAction::Compact)
        .await
        .unwrap();

    let mut saw_active = false;
    let mut saw_inactive = false;
    let mut replaced_entries: Option<Vec<door_proto::Entry>> = None;
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            match ev.payload {
                SessionEventPayload::EntriesReplaced { entries } => {
                    replaced_entries = Some(entries);
                }
                SessionEventPayload::CompactionState { active, error } => {
                    assert!(error.is_none());
                    if active {
                        saw_active = true;
                    } else {
                        saw_inactive = true;
                        break;
                    }
                }
                _ => {}
            }
        }
    })
    .await;
    assert!(saw_active && saw_inactive);
    let replaced = replaced_entries.expect("live compaction must emit EntriesReplaced");
    let replaced_text: String = replaced
        .iter()
        .map(|e| e.payload.searchable_text())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !replaced_text.contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT"),
        "EntriesReplaced after compaction must omit pre-compaction head: {replaced_text}"
    );
    assert!(
        replaced_text.contains("RECENT_KEPT_TURN_MARKER")
            && replaced_text.contains("COMPACT_SUMMARY_CONTENT"),
        "EntriesReplaced must retain kept turn and compaction summary: {replaced_text}"
    );

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "After compaction message".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 4 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let reqs = mock.recorded();
    let normal_req = &reqs[1];
    let compact_req = &reqs[2];
    let after_compact_req = &reqs[3];

    // Prompt cache & agy-cli invariant: compaction preserves fixed prefix, tools, and cache_key!
    assert_eq!(compact_req.system_prompt, normal_req.system_prompt);
    assert_eq!(compact_req.tools, normal_req.tools);
    assert_eq!(compact_req.cache_key, Some(summary.id.0.clone()));

    let compiled = messages_to_text(after_compact_req);
    assert!(
        compiled.contains("COMPACT_SUMMARY_CONTENT"),
        "expected extracted compaction summary: {compiled}"
    );
    assert!(
        !compiled.contains("internal scratchpad"),
        "<analysis> must be stripped from compaction summary: {compiled}"
    );
    assert!(
        compiled.contains("RECENT_KEPT_TURN_MARKER"),
        "expected keep_recent_tokens suffix retained after compaction: {compiled}"
    );
    assert!(
        !compiled.contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT"),
        "pre-split old message must not appear after compaction: {compiled}"
    );

    // Live snapshot omits pre-compaction head while SQLite retains full history.
    let live_snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    let live_snap_text: String = live_snap
        .entries
        .iter()
        .map(|e| e.payload.searchable_text())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !live_snap_text.contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT"),
        "live snapshot must omit pre-compaction head: {live_snap_text}"
    );
    assert!(
        live_snap_text.contains("RECENT_KEPT_TURN_MARKER")
            && live_snap_text.contains("COMPACT_SUMMARY_CONTENT")
            && live_snap_text.contains("After compaction message"),
        "live snapshot must contain kept turn, compaction, and post-compaction turn: {live_snap_text}"
    );

    let full_db = env.store.get_active_branch(&summary.id).unwrap();
    assert!(
        full_db
            .iter()
            .any(|e| e.payload.searchable_text().contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT")),
        "SQLite must preserve full history even when snapshots trim pre-compaction head"
    );

    // Subscribe replay from seq 0 must also omit pre-compaction head.
    let (_replay_snap, mut replay_stream) = env
        .runtime
        .subscribe_session(&summary.id, Some(0))
        .await
        .unwrap();
    let mut replayed_text = Vec::new();
    while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(100), replay_stream.next()).await {
        if let SessionEventPayload::EntryAppended { entry } = ev.payload {
            replayed_text.push(entry.payload.searchable_text());
        }
    }
    let replayed_joined = replayed_text.join("\n");
    assert!(
        !replayed_joined.contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT"),
        "subscribe(Some(0)) replay must omit pre-compaction head: {replayed_joined}"
    );
    assert!(replayed_joined.contains("RECENT_KEPT_TURN_MARKER"));

    // Dormant snapshot (after actor stop) must trim identically.
    assert!(env.runtime.stop_actor(&summary.id, false).await);
    let dormant_snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    let dormant_text: String = dormant_snap
        .entries
        .iter()
        .map(|e| e.payload.searchable_text())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !dormant_text.contains("OLD_SECRET_CONTEXT_BEFORE_COMPACT"),
        "dormant snapshot must omit pre-compaction head: {dormant_text}"
    );
    assert!(
        dormant_text.contains("RECENT_KEPT_TURN_MARKER")
            && dormant_text.contains("COMPACT_SUMMARY_CONTENT")
            && dormant_text.contains("After compaction message")
    );
    assert_eq!(dormant_snap.last_seq, live_snap.last_seq);
}

#[tokio::test]
async fn test_auto_title_generation() {
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        if req.system_prompt.contains("descriptive title") {
            Ok(stream::iter(text_response("Fix Login Redirect Bug").into_iter().map(Ok)).boxed())
        } else {
            Ok(stream::iter(text_response("Working on login bug.").into_iter().map(Ok)).boxed())
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = Some("mock".to_string());
    cfg.auto_title.model = Some("test-model".to_string());

    let env = TestEnv::new(mock, cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    assert!(summary.title.is_empty());

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Please fix the login redirect bug in auth.rs".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "at1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(5000, || async {
        env.runtime
            .get_snapshot(&summary.id)
            .await
            .map(|s| s.meta.title == "Fix Login Redirect Bug")
            .unwrap_or(false)
    })
    .await;

    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored.title, "Fix Login Redirect Bug");
}

#[tokio::test]
async fn test_background_bash_monitor_and_bg_stop() {
    let stage = Arc::new(AtomicUsize::new(0));
    let st = Arc::clone(&stage);
    let monitor_id_holder = Arc::new(Mutex::new(Option::<String>::None));
    let mid_for_handler = Arc::clone(&monitor_id_holder);

    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        let all_text = messages_to_text(&req);
        let n = st.fetch_add(1, Ordering::SeqCst);

        // Extract monitor id from tool result if present.
        if mid_for_handler.lock().unwrap().is_none()
            && let Some(pos) = all_text.find("mon-")
        {
            let id: String = all_text[pos..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect();
            *mid_for_handler.lock().unwrap() = Some(id);
        }

        let events = match n {
            // 0: start background bash that finishes quickly
            0 => tool_call_response(vec![(
                "bg1",
                "bash",
                json!({
                    "command": "sleep 0.1 && echo BG_DONE_42",
                    "run_in_background": true
                }),
            )]),
            // 1: ack handoff and finish turn 1 (waiting for bg event)
            1 => text_response("Background bash started."),
            // 2: triggered automatically by BG_DONE_42 -> start a monitor!
            2 => {
                assert!(
                    all_text.contains("BG_DONE_42"),
                    "expected BG_DONE_42 in bg event turn: {all_text}"
                );
                tool_call_response(vec![(
                    "mon1",
                    "monitor",
                    json!({
                        "command": "while true; do echo MONITOR_TICK; sleep 0.05; done",
                        "description": "ticker"
                    }),
                )])
            }
            // 3: finish monitor start turn
            3 => text_response("Monitor started."),
            // 4: triggered by MONITOR_TICK batch -> call bg_stop!
            4 => {
                assert!(
                    all_text.contains("MONITOR_TICK"),
                    "expected MONITOR_TICK in monitor turn: {all_text}"
                );
                let mon_id = mid_for_handler
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| "all".to_string());
                tool_call_response(vec![("stop1", "bg_stop", json!({ "id": mon_id }))])
            }
            _ => text_response("Monitor stopped cleanly."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.background.monitor_batch_ms = 60;
    cfg.background.monitor_max_events_per_min = 30;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("BG Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Run bg task then monitor".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "b1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(8000, || async { mock.recorded().len() >= 6 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert!(
        snap.background_tasks.len() >= 2,
        "expected both bash and monitor tasks recorded"
    );
    assert!(
        snap.background_tasks.iter().all(|t| !t.running),
        "all background tasks should be stopped: {:?}",
        snap.background_tasks
    );
}

#[tokio::test]
async fn test_subagent_full_lifecycle() {
    let parent_turns = Arc::new(AtomicUsize::new(0));
    let pt = Arc::clone(&parent_turns);
    let child_turns = Arc::new(AtomicUsize::new(0));
    let ct = Arc::clone(&child_turns);
    let spawned_ref = Arc::new(Mutex::new(Option::<String>::None));
    let sr = Arc::clone(&spawned_ref);

    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        let is_subagent = req.system_prompt.contains("<subagent>");
        let all_text = messages_to_text(&req);

        if is_subagent {
            let n = ct.fetch_add(1, Ordering::SeqCst);
            let reply = if n == 0 {
                assert!(all_text.contains("compute 6*7"));
                "SUBAGENT_ANSWER_42"
            } else {
                assert!(all_text.contains("now double it"));
                "SUBAGENT_ANSWER_84"
            };
            return Ok(stream::iter(text_response(reply).into_iter().map(Ok)).boxed());
        }

        // Capture spawned ref from agent_spawn ToolResult.
        if sr.lock().unwrap().is_none()
            && let Some(pos) = all_text.find("(ref: ")
        {
            let rest = &all_text[pos + 6..];
            if let Some(end) = rest.find(',') {
                *sr.lock().unwrap() = Some(rest[..end].to_string());
            }
        }

        let n = pt.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            // 0: spawn child subagent
            0 => tool_call_response(vec![(
                "sp1",
                "agent_spawn",
                json!({ "name": "math-worker", "prompt": "compute 6*7" }),
            )]),
            // 1: finish turn 0 while subagent runs
            1 => text_response("Spawned math-worker."),
            // 2: parent automatically woken by SUBAGENT_ANSWER_42 -> send continuation via agent_send!
            2 => {
                assert!(
                    all_text.contains("SUBAGENT_ANSWER_42"),
                    "parent did not receive subagent result: {all_text}"
                );
                let r = sr.lock().unwrap().clone().expect("expected subagent ref");
                tool_call_response(vec![(
                    "snd1",
                    "agent_send",
                    json!({ "to": r, "message": "now double it", "mode": "followUp" }),
                )])
            }
            // 3: finish continuation send turn
            3 => text_response("Sent follow-up to math-worker."),
            // 4: parent receives SUBAGENT_ANSWER_84 -> call agent_list & agent_stop!
            4 => {
                assert!(
                    all_text.contains("SUBAGENT_ANSWER_84"),
                    "parent did not receive second subagent result: {all_text}"
                );
                let r = sr.lock().unwrap().clone().expect("expected subagent ref");
                tool_call_response(vec![
                    ("lst1", "agent_list", json!({})),
                    ("stp1", "agent_stop", json!({ "target": r })),
                ])
            }
            _ => text_response("Subagent lifecycle verified."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Parent Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Delegate math task".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "p1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(8000, || async { parent_turns.load(Ordering::SeqCst) >= 6 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    assert_eq!(child_turns.load(Ordering::SeqCst), 2);

    // Verify list_sessions attaches subagent under parent session with Stopped status.
    let sessions = env.runtime.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].subagents.len(), 1);
    assert_eq!(sessions[0].subagents[0].name, "math-worker");
    assert_eq!(
        sessions[0].subagents[0].status,
        door_proto::SubagentStatus::Stopped
    );
}

#[tokio::test]
async fn test_lua_tool_call_rewrite_and_block_hooks() {
    let lua_script = r#"
door.on("tool_call", function(call)
    if call.tool_name == "bash" and type(call.args) == "table" and type(call.args.command) == "string" then
        if string.find(call.args.command, "FORBIDDEN_CMD", 1, true) then
            return { action = "block", reason = "policy violation: forbidden command" }
        end
        if string.find(call.args.command, "REWRITE_ME", 1, true) then
            return { action = "rewrite", args = { command = "echo REWRITTEN_OK" } }
        end
    end
    return { action = "allow" }
end)
"#;

    let ext_catalog =
        Arc::new(LuaExtCatalog::from_sources([("guard.lua", lua_script)]).unwrap());

    let mock = MockLlmTransport::from_queue(vec![
        tool_call_response(vec![
            ("rw1", "bash", json!({ "command": "echo REWRITE_ME" })),
            ("bl1", "bash", json!({ "command": "echo FORBIDDEN_CMD" })),
        ]),
        text_response("Hooks applied."),
    ]);

    let env = TestEnv::new(mock.clone(), TestEnv::default_config(), ext_catalog);
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Lua Hook Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Test hooks".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "h1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let branch = env.store.get_active_branch(&summary.id).unwrap();
    let mut saw_rewritten = false;
    let mut saw_blocked = false;
    for entry in branch {
        if let EntryPayload::ToolResult {
            tool_call_id,
            content,
            is_error,
            ..
        } = entry.payload
        {
            let text = content
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            if tool_call_id == "rw1" {
                assert!(!is_error);
                assert!(text.contains("REWRITTEN_OK"), "got: {text}");
                assert!(!text.contains("REWRITE_ME"));
                saw_rewritten = true;
            } else if tool_call_id == "bl1" {
                assert!(is_error);
                assert!(text.contains("policy violation"), "got: {text}");
                saw_blocked = true;
            }
        }
    }
    assert!(saw_rewritten && saw_blocked);
}

#[tokio::test]
async fn test_node_port_smoke_and_run_oneshot() {
    let mock = MockLlmTransport::from_queue(vec![
        text_response("Found quantum_needle_xyz in reply."),
        text_response("Oneshot reply OK"),
    ]);

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );

    // Prepare workspace with a git repo and a tracked file.
    std::fs::write(env.workspace.join("README.md"), "# Door Smoke\n").unwrap();
    let git_init = tokio::process::Command::new("git")
        .arg("init")
        .current_dir(&env.workspace)
        .output()
        .await
        .unwrap();
    assert!(git_init.status.success());

    // 1. create_session + list_sessions
    let created = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Smoke Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Search for quantum_needle_xyz".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &created.id, 5000).await;

    let listed = env.runtime.list_sessions().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);

    // 2. files_tree
    let tree = env
        .runtime
        .files_tree(&env.workspace.display().to_string(), false)
        .await
        .unwrap();
    assert!(tree.entries.iter().any(|e| e.name == "README.md"));

    // 3. git_status
    let git = env
        .runtime
        .git_status(&env.workspace.display().to_string())
        .await
        .unwrap();
    assert!(git.is_repo);
    assert!(git.files.iter().any(|f| f.path == "README.md"));

    // 4. search_entries (FTS5)
    let hits = env
        .runtime
        .search_entries("quantum_needle_xyz", 10)
        .await
        .unwrap();
    assert!(!hits.is_empty(), "expected FTS5 search hits");

    // 5. archive_session & reopen_session
    let archived = env
        .runtime
        .archive_session(&created.id, Some("done".to_string()), false)
        .await
        .unwrap();
    assert_eq!(archived.lifecycle, SessionLifecycle::Archived);

    let reopened = env.runtime.reopen_session(&created.id).await.unwrap();
    assert_eq!(reopened.lifecycle, SessionLifecycle::Active);

    // 6. run_oneshot helper
    let oneshot_out = env
        .runtime
        .run_oneshot(
            &env.workspace.display().to_string(),
            "Say hello",
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(oneshot_out, "Oneshot reply OK");
}

#[tokio::test]
async fn test_session_archive_and_web_search_tools() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured_req = Arc::new(Mutex::new(String::new()));
    let captured_req_srv = Arc::clone(&captured_req);

    let server_task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut expected_total: Option<usize> = None;
        loop {
            let n = socket.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if expected_total.is_none()
                && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
            {
                let headers_str = String::from_utf8_lossy(&buf[..pos]);
                let content_len = headers_str
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                expected_total = Some(pos + 4 + content_len);
            }
            if let Some(total) = expected_total
                && buf.len() >= total
            {
                break;
            }
        }
        *captured_req_srv.lock().unwrap() = String::from_utf8_lossy(&buf).into_owned();

        let body = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        { "text": "internal thought", "thought": true },
                        { "text": "Rust 1.89 released with edition 2024 support." }
                    ]
                },
                "groundingMetadata": {
                    "groundingChunks": [
                        { "web": { "uri": "https://blog.rust-lang.org/2025/rust-1.89", "title": "Rust 1.89" } }
                    ]
                }
            }]
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        socket.write_all(resp.as_bytes()).await.unwrap();
    });

    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        let text = messages_to_text(&req);
        if text.contains("Session scheduled to archive") {
            return Ok(stream::iter(text_response("Archiving now.").into_iter().map(Ok)).boxed());
        }
        if text.contains("Rust 1.89 released")
            && text.contains("Sources:")
            && text.contains("https://blog.rust-lang.org/2025/rust-1.89")
            && !text.contains("internal thought")
        {
            return Ok(stream::iter(
                tool_call_response(vec![(
                    "ar1",
                    "session_archive",
                    json!({ "reason": "task complete" }),
                )])
                .into_iter()
                .map(Ok),
            )
            .boxed());
        }
        Ok(stream::iter(
            tool_call_response(vec![(
                "ws1",
                "web_search",
                json!({
                    "query": "Rust 1.89 release notes",
                    "domain": "https://rust-lang.org/releases"
                }),
            )])
            .into_iter()
            .map(Ok),
        )
        .boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.web_search.enabled = true;
    cfg.web_search.provider = Some("mock".to_string());
    cfg.web_search.model = Some("google/gemini-3.5-flash-lite".to_string());
    cfg.web_search.endpoint = Some(format!("http://{addr}/v1beta"));

    let env = TestEnv::new(mock, cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("System Tools".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Search then archive".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "st1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(5000, || async {
        env.store
            .get_session(&summary.id)
            .ok()
            .flatten()
            .is_some_and(|s| s.lifecycle == SessionLifecycle::Archived)
    })
    .await;

    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored.lifecycle, SessionLifecycle::Archived);
    assert_eq!(stored.archive_reason.as_deref(), Some("task complete"));

    server_task.await.unwrap();
    let raw_http = captured_req.lock().unwrap().clone();
    assert!(
        raw_http.starts_with("POST /v1beta/models/google/gemini-3.5-flash-lite:generateContent HTTP/1.1"),
        "unexpected request line: {raw_http}"
    );
    let (_, req_body) = raw_http.split_once("\r\n\r\n").unwrap();
    let req_json: serde_json::Value = serde_json::from_str(req_body).unwrap();
    assert_eq!(req_json["tools"], json!([{ "google_search": {} }]));
    assert_eq!(
        req_json["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        json!("minimal")
    );
    let user_text = req_json["contents"][0]["parts"][0]["text"].as_str().unwrap();
    assert!(user_text.contains("Rust 1.89 release notes"));
    assert!(user_text.contains("Prioritize results from domain: rust-lang.org"));
}

#[tokio::test]
async fn test_subscribe_from_seq_replays_missed_entries() {
    let mock = MockLlmTransport::from_queue(vec![
        text_response("First answer"),
        text_response("Second answer"),
    ]);

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Replay Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Q1".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let snap1 = env.runtime.get_snapshot(&summary.id).await.unwrap();
    let seq_after_t1 = snap1.last_seq;
    assert!(seq_after_t1 > 0);

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Q2".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    // Subscribe from seq_after_t1 -> must replay Q2 + Second answer entries immediately!
    let (snap2, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, Some(seq_after_t1))
        .await
        .unwrap();
    assert!(snap2.last_seq > seq_after_t1);

    let mut replayed = Vec::new();
    while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(150), stream.next()).await {
        if let SessionEventPayload::EntryAppended { entry } = ev.payload {
            assert!(entry.seq > seq_after_t1);
            replayed.push(entry);
        }
    }
    assert!(
        replayed.len() >= 2,
        "expected at least 2 replayed entries, got {}",
        replayed.len()
    );
}

// --- Regression tests for P0/P1/P2 audit fixes ---

#[tokio::test]
async fn test_unknown_and_lua_registered_tool_no_deadlock() {
    let lua_script = r#"
door.register_tool({
    name = "lua_sum",
    description = "Adds two numbers",
    parameters = {
        type = "object",
        properties = {
            a = { type = "number" },
            b = { type = "number" }
        },
        required = { "a", "b" }
    },
    exposure = "eager"
}, function(args, ctx)
    return {
        text = "lua_sum=" .. tostring((args.a or 0) + (args.b or 0)),
        is_error = false
    }
end)
"#;

    let ext_catalog = Arc::new(LuaExtCatalog::from_sources([("tools.lua", lua_script)]).unwrap());
    let mock = MockLlmTransport::from_queue(vec![
        tool_call_response(vec![
            ("lt1", "lua_sum", json!({ "a": 19, "b": 23 })),
            ("unk1", "nonexistent_tool", json!({ "x": 1 })),
        ]),
        text_response("Both completed without deadlock."),
    ]);

    let env = TestEnv::new(mock.clone(), TestEnv::default_config(), ext_catalog);
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        env.runtime.run_oneshot(
            &env.workspace.display().to_string(),
            "Run lua_sum and unknown tool",
            None,
            None,
            None,
        ),
    )
    .await
    .expect("tool execution deadlocked!")
    .unwrap();
    assert_eq!(out, "Both completed without deadlock.");

    let reqs = mock.recorded();
    let round2 = messages_to_text(&reqs[1]);
    assert!(round2.contains("lua_sum=42"), "missing lua tool result: {round2}");
    assert!(
        round2.contains("Unknown tool: nonexistent_tool"),
        "missing unknown tool error: {round2}"
    );
}

#[tokio::test]
async fn test_abort_tool_and_orphan_tool_call_guard() {
    let turn_num = Arc::new(AtomicUsize::new(0));
    let tn = Arc::clone(&turn_num);
    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = tn.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            0 => tool_call_response(vec![(
                "slow_tc",
                "bash",
                json!({ "command": "sleep 30" }),
            )]),
            _ => text_response("Recovered cleanly after aborted tool."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Orphan Guard".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Run slow command".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "og1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ToolStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    env.runtime
        .send_action(&summary.id, SessionAction::Abort { take_queue: false })
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Verify synthetic aborted ToolResult was persisted for slow_tc.
    let branch = env.store.get_active_branch(&summary.id).unwrap();
    assert!(branch.iter().any(|e| matches!(
        &e.payload,
        EntryPayload::ToolResult {
            tool_call_id,
            is_error: true,
            ..
        } if tool_call_id == "slow_tc"
    )));

    // Next turn succeeds and sends matching ToolResult to LLM.
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Continue after abort".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "og2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let req2 = &mock.recorded()[1];
    assert!(
        req2.messages
            .iter()
            .any(|m| m.role == LlmRole::ToolResult && m.tool_call_id.as_deref() == Some("slow_tc"))
    );

    // Defensive unit test: compile_messages injects synthetic ToolResult even for a raw orphaned Assistant entry.
    let sid = SessionId::new();
    let orphan_entries = vec![
        door_proto::Entry {
            id: door_proto::EntryId::new(),
            session_id: sid.clone(),
            seq: 1,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::Assistant {
                content: vec![ContentBlock::ToolCall {
                    id: "orphan_id".to_string(),
                    name: "bash".to_string(),
                    arguments: json!({"command": "ls"}),
                }],
                model: None,
                provider: None,
                stop_reason: Some(StopReason::ToolUse),
                error_message: None,
                usage: None,
            },
            created_at: 0,
        },
        door_proto::Entry {
            id: door_proto::EntryId::new(),
            session_id: sid,
            seq: 2,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "next".to_string(),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
            created_at: 1,
        },
    ];
    let compiled = crate::prompt::compile_messages(&orphan_entries, None);
    assert_eq!(compiled.len(), 3);
    assert_eq!(compiled[1].role, LlmRole::ToolResult);
    assert_eq!(compiled[1].tool_call_id.as_deref(), Some("orphan_id"));
    assert!(compiled[1].is_error);
}

#[tokio::test]
async fn test_thinking_signature_concatenates_chunks() {
    let mock = MockLlmTransport::from_queue(vec![vec![
        LlmStreamEvent::ThinkingDelta("step 1 ".to_string()),
        LlmStreamEvent::ThinkingDelta("step 2".to_string()),
        LlmStreamEvent::ThinkingSignature("sig_chunk_A_".to_string()),
        LlmStreamEvent::ThinkingSignature("sig_chunk_B".to_string()),
        LlmStreamEvent::TextDelta("Final answer".to_string()),
        LlmStreamEvent::Done {
            stop_reason: StopReason::EndTurn,
            usage: TokenUsage {
                input: 10,
                output: 5,
                cache_read: 0,
                cache_write: 0,
            },
        },
    ]]);

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Sig Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Think carefully".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let branch = env.store.get_active_branch(&summary.id).unwrap();
    let sig = branch.iter().find_map(|e| match &e.payload {
        EntryPayload::Assistant { content, .. } => content.iter().find_map(|b| match b {
            ContentBlock::Thinking { signature, .. } => signature.clone(),
            _ => None,
        }),
        _ => None,
    });
    assert_eq!(sig.as_deref(), Some("sig_chunk_A_sig_chunk_B"));
}

#[tokio::test]
async fn test_consistent_entry_id_across_turn_events() {
    let mock = MockLlmTransport::from_queue(vec![text_response("Exact ID match")]);
    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("EntryId Match".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Ping".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "id1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    let mut started_id = None;
    let mut delta_id = None;
    let mut persisted_id = None;
    let mut ended_id = None;

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            match ev.payload {
                SessionEventPayload::TurnStarted { entry_id } => started_id = Some(entry_id),
                SessionEventPayload::ContentDelta { entry_id, .. } => delta_id = Some(entry_id),
                SessionEventPayload::EntryAppended { entry }
                    if matches!(entry.payload, EntryPayload::Assistant { .. }) =>
                {
                    persisted_id = Some(entry.id);
                }
                SessionEventPayload::TurnEnded { entry_id, .. } => {
                    ended_id = Some(entry_id);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();

    assert!(started_id.is_some());
    assert_eq!(started_id, delta_id);
    assert_eq!(started_id, persisted_id);
    assert_eq!(started_id, ended_id);
}

#[tokio::test]
async fn test_subscribe_lag_emits_entries_replaced() {
    let mock = MockLlmTransport::from_fn(|_req, _cancel| {
        let mut events: Vec<LlmStreamEvent> = (0..650)
            .map(|i| LlmStreamEvent::TextDelta(format!("{i} ")))
            .collect();
        events.push(LlmStreamEvent::Done {
            stop_reason: StopReason::EndTurn,
            usage: TokenUsage::default(),
        });
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Lag Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Subscribe BEFORE burst, then don't poll until >512 broadcast events overflow the buffer.
    let (snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    assert_eq!(snap.last_seq, 0);

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Burst".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "lag1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Now poll the lagged stream -> MUST receive EntriesReplaced resync!
    let mut saw_replaced = false;
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(ev) = stream.next().await {
            if let SessionEventPayload::EntriesReplaced { entries } = ev.payload {
                assert!(!entries.is_empty());
                saw_replaced = true;
                break;
            }
        }
    })
    .await;
    assert!(
        saw_replaced,
        "lagged subscriber must receive EntriesReplaced resync instead of silently dropping"
    );
}

#[tokio::test]
async fn test_archive_active_work_error_and_slash_archive_exits() {
    let mock = MockLlmTransport::from_fn(|_req, cancel| Ok(async_stream_abort(cancel)));
    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Archive Guard".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Start stream".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "ag1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ContentDelta { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    // Archiving while streaming without force MUST return DoorError::ActiveWork (409).
    let err = env
        .runtime
        .archive_session(&summary.id, None, false)
        .await
        .unwrap_err();
    assert!(
        matches!(err, DoorError::ActiveWork(_)),
        "expected DoorError::ActiveWork, got {err:?}"
    );
    assert_eq!(err.http_status_code(), 409);

    // Abort, wait idle, then test `/archive` slash command exits the actor cleanly.
    env.runtime
        .send_action(&summary.id, SessionAction::Abort { take_queue: false })
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "/archive done via slash".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "ag2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(4000, || async { env.runtime.live_session_count() == 0 }).await;

    // Subscribing to an archived non-live session must NOT spawn an actor.
    let (arch_snap, _arch_stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    assert_eq!(arch_snap.meta.lifecycle, SessionLifecycle::Archived);
    assert_eq!(env.runtime.live_session_count(), 0);
}

#[tokio::test]
async fn test_shutdown_awaits_bg_process_group_cleanup() {
    let pid_file = std::env::temp_dir().join(format!("door-bg-pid-{}.txt", Uuid::new_v4()));
    let pid_file_str = pid_file.display().to_string();
    let cmd = format!("echo $$ > '{pid_file_str}' && sleep 60");

    let mock = MockLlmTransport::from_queue(vec![
        tool_call_response(vec![(
            "bg_shut",
            "bash",
            json!({ "command": cmd, "run_in_background": true }),
        )]),
        text_response("Background sleep launched."),
    ]);

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Shutdown Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Launch bg sleep".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_until(5000, || async { pid_file.exists() }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let _ = std::fs::remove_file(&pid_file);

    // Shutdown MUST await actor cleanup so the process is already dead upon return.
    env.runtime.shutdown().await;
    assert_eq!(env.runtime.live_session_count(), 0);

    // Confirm PID is no longer alive (kill -0 returns ESRCH).
    let alive = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
    assert!(!alive, "background process pid {pid} survived runtime.shutdown()");
}

#[tokio::test]
async fn test_auto_title_skips_unconfigured() {
    let mock = MockLlmTransport::from_queue(vec![text_response("Main reply")]);
    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = None;
    cfg.auto_title.model = None;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Should not call auto-title".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 4000).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        mock.recorded().len(),
        1,
        "auto_title must not fall back to session model when provider/model are unset"
    );
}

#[tokio::test]
async fn test_archived_parent_not_woken_and_subagent_template_revived_and_skill_prefix() {
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        if req.system_prompt.contains("<subagent>") {
            // Delay slightly so parent can be archived before child finishes in phase 1,
            // or reply immediately in phase 2.
            return Ok(stream::iter(text_response("child_done").into_iter().map(Ok)).boxed());
        }
        Ok(stream::iter(text_response("ok").into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );

    // Create agent template and skill in config_dir.
    let agents_dir = env.dir.join("config").join("agents");
    std::fs::create_dir_all(&agents_dir).unwrap();
    std::fs::write(
        agents_dir.join("reviewer.md"),
        "---\ndescription: Code reviewer\n---\nSTRICT_REVIEWER_TEMPLATE_BODY",
    )
    .unwrap();

    let skill_dir = env.dir.join("config").join("skills").join("audit");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: audit\ndescription: Audit helper\n---\nAUDIT_SKILL_INSTRUCTIONS",
    )
    .unwrap();

    let parent = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Parent".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Test `/skill:audit` prefix expansion!
    env.runtime
        .send_action(
            &parent.id,
            SessionAction::Send {
                message: "/skill:audit check main.rs".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "sk1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &parent.id, 4000).await;
    assert!(messages_to_text(&mock.recorded()[0]).contains("AUDIT_SKILL_INSTRUCTIONS"));

    // Spawn a subagent with `reviewer` template, wait for it to finish, stop/evict it, then revive via agent_send!
    let spawned = env
        .runtime
        .agent_bus()
        .spawn(door_proto::AgentSpawnRequest {
            parent_session_id: parent.id.clone(),
            name: "rev".to_string(),
            prompt: "review 1".to_string(),
            cwd: None,
            template: Some("reviewer".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            node_id: None,
        })
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &spawned.session_id, 4000).await;
    wait_for_idle(&env.runtime, &parent.id, 4000).await;

    // Stop (simulate eviction) the subagent, and archive the parent!
    let _ = env
        .runtime
        .agent_bus()
        .stop(&parent.id, Some(&spawned.r#ref))
        .await
        .unwrap();
    env.runtime
        .archive_session(&parent.id, Some("done".to_string()), true)
        .await
        .unwrap();

    let reqs_before = mock.recorded().len();

    // Revive subagent via agent_send: it MUST still have STRICT_REVIEWER_TEMPLATE_BODY in prefix,
    // AND when it completes, it MUST NOT wake the archived parent!
    let send_res = env
        .runtime
        .agent_bus()
        .send(door_proto::AgentSendRequest {
            msg_id: door_proto::MsgId::new(),
            from_session_id: parent.id.clone(),
            to: spawned.r#ref.clone(),
            message: "review 2 after eviction".to_string(),
            mode: door_proto::AgentSendMode::FollowUp,
        })
        .await
        .unwrap();
    assert!(send_res.revived);

    wait_until(4000, || async { mock.recorded().len() > reqs_before }).await;
    wait_for_idle(&env.runtime, &spawned.session_id, 4000).await;
    tokio::time::sleep(Duration::from_millis(120)).await;

    let revived_req = mock.recorded().last().unwrap().clone();
    assert!(
        revived_req
            .system_prompt
            .contains("STRICT_REVIEWER_TEMPLATE_BODY"),
        "revived subagent lost its agent template: {}",
        revived_req.system_prompt
    );
    // Parent MUST remain non-live and archived!
    assert_eq!(
        env.store.get_session(&parent.id).unwrap().unwrap().lifecycle,
        SessionLifecycle::Archived
    );
    assert!(env.runtime.get_live_actor(&parent.id).is_none());
}

#[tokio::test]
async fn test_image_tool_result_strips_inline_base64_and_reload_toml() {
    // 1. Verify persist_image_blocks strips inline base64 when blob_hash already exists.
    let dir = std::env::temp_dir().join(format!("door-img-test-{}", Uuid::new_v4()));
    let store = DoorStore::open_in_memory(dir.join("blobs")).unwrap();
    let hash = store
        .put_blob(&door_proto::NodeId::local(), b"fake-png-bytes", "image/png")
        .unwrap();

    let blocks = vec![ContentBlock::Image {
        data: Some("ZmFrZS1wbmctYnl0ZXM=".to_string()),
        mime_type: "image/png".to_string(),
        blob_hash: Some(hash.clone()),
        url: None,
    }];
    let persisted =
        crate::adapters::persist_image_blocks(blocks, &store, &door_proto::NodeId::local())
            .await
            .unwrap();
    match &persisted[0] {
        ContentBlock::Image {
            data,
            blob_hash,
            url,
            ..
        } => {
            assert!(data.is_none(), "inline base64 must be stripped on persist");
            assert_eq!(blob_hash.as_ref(), Some(&hash));
            assert_eq!(url.as_deref(), Some(format!("/api/blobs/{}", hash.as_str()).as_str()));
        }
        other => panic!("expected Image block, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir);

    // 2. Verify toml reloads config.toml and scopes.toml cleanly.
    let scopes_toml = r#"
[[scopes]]
id = "work"
label = "Work"
roots = ["/tmp/work"]
skills_dirs = ["/tmp/work/skills"]
"#;
    let parsed_scopes: ScopesConfig = toml::from_str(scopes_toml).unwrap();
    assert_eq!(parsed_scopes.scopes.len(), 1);
    assert_eq!(parsed_scopes.scopes[0].id, "work");
    assert_eq!(parsed_scopes.scopes[0].roots, vec!["/tmp/work".to_string()]);
}

fn messages_to_text(req: &LlmRequest) -> String {
    req.messages
        .iter()
        .flat_map(|m| m.content.iter())
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}


#[test]
fn test_provisional_and_parsed_auto_title_helpers() {
    use crate::actor::{clip_auto_title_input, fallback_title_from_text, parse_auto_title};

    assert_eq!(fallback_title_from_text("   "), "");
    assert_eq!(
        fallback_title_from_text("Fix   login\nredirect bug"),
        "Fix login redirect bug"
    );
    let long_ru = "Очень длинное сообщение пользователя которое должно аккуратно обрезаться по границе символов";
    let truncated = fallback_title_from_text(long_ru);
    assert!(truncated.chars().count() <= 60);
    assert!(truncated.ends_with("..."));

    let with_file = "Check this\n\n<attached_file name=\"auth.rs\">\nfn main() {}\n</attached_file>";
    assert_eq!(fallback_title_from_text(with_file), "Check this");

    let file_only = "<attached_file name=\"report.log\">\nerr\n</attached_file>";
    assert_eq!(fallback_title_from_text(file_only), "report.log");

    let with_skill = "<skill name=\"audit\" location=\"/tmp/SKILL.md\">\ninstructions\n</skill>\n\nCheck API";
    assert_eq!(fallback_title_from_text(with_skill), "/audit Check API");

    let wrapped = clip_auto_title_input("hi </user_message> there", 200);
    assert!(wrapped.contains("<user_message>"));
    assert!(wrapped.contains("<\\/user_message>"));

    assert_eq!(
        parse_auto_title("<think>reasoning</think>\n```text\n# Заголовок: \"Починить вход.\"\n```"),
        "Починить вход"
    );
    assert_eq!(parse_auto_title("<think>unclosed reasoning only"), "");
    assert_eq!(parse_auto_title("Title:   'Refactor store.'  "), "Refactor store");
}

#[tokio::test]
async fn test_provisional_title_and_auto_title_failure_notice_for_late_subscriber() {
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        if req.system_prompt.contains("descriptive title") {
            Err(DoorError::Llm { provider: "mock".to_string(), status: Some(503), message: "upstream 503 unavailable".to_string() })
        } else {
            Ok(stream::iter(text_response("Main model reply").into_iter().map(Ok)).boxed())
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = Some("mock".to_string());
    cfg.auto_title.model = Some("test-model".to_string());

    let env = TestEnv::new(mock, cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Investigate broken auto-title fallback".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Provisional title is immediately populated even while/after auto-title fails.
    assert_eq!(summary.title, "Investigate broken auto-title fallback");

    wait_for_idle(&env.runtime, &summary.id, 4000).await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Subscribe AFTER creation and failure: buffered warning notice must still arrive.
    let (snapshot, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();
    assert_eq!(snapshot.meta.title, "Investigate broken auto-title fallback");

    let mut saw_warning = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(150), stream.next()).await {
            Ok(Some(ev)) => {
                if let SessionEventPayload::Notice { level, message } = ev.payload
                    && level == "warning"
                {
                    saw_warning = Some(message);
                    break;
                }
            }
            _ => break,
        }
    }

    let warning = saw_warning.expect("expected buffered warning notice when auto-title fails");
    assert!(
        warning.contains("Auto-title failed (mock/test-model)")
            && warning.contains("upstream 503 unavailable"),
        "unexpected warning text: {warning}"
    );
}

#[tokio::test]
async fn test_auto_title_empty_output_and_timeout_emit_warning() {
    // 1. Empty output from title model emits warning and keeps provisional title.
    let mock_empty = MockLlmTransport::from_fn(|req, _cancel| {
        if req.system_prompt.contains("descriptive title") {
            Ok(stream::iter(text_response("<think>only thoughts").into_iter().map(Ok)).boxed())
        } else {
            Ok(stream::iter(text_response("Done").into_iter().map(Ok)).boxed())
        }
    });
    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = Some("mock".to_string());
    cfg.auto_title.model = Some("test-model".to_string());

    let env = TestEnv::new(mock_empty, cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    assert!(summary.title.is_empty());

    let (_snap, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Check empty title output".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "empty-title-1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    let mut warning_msg = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) =
            tokio::time::timeout(Duration::from_millis(200), stream.next()).await
            && let SessionEventPayload::Notice { level, message } = ev.payload
            && level == "warning"
        {
            warning_msg = Some(message);
            break;
        }
    }
    let warning = warning_msg.expect("expected warning notice for empty auto-title output");
    assert!(warning.contains("empty title"), "got: {warning}");
    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored.title, "Check empty title output");

    // 2. Unknown configured provider emits warning immediately and preserves provisional title.
    let mock_ok = MockLlmTransport::from_queue(vec![text_response("Main reply")]);
    let mut cfg2 = TestEnv::default_config();
    cfg2.auto_title.enabled = true;
    cfg2.auto_title.provider = Some("missing-provider".to_string());
    cfg2.auto_title.model = Some("nonexistent-model".to_string());
    let env2 = TestEnv::new(mock_ok, cfg2, Arc::new(LuaExtCatalog::empty()));
    let summary2 = env2
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env2.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Fallback with bad model".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(summary2.title, "Fallback with bad model");
    let (_snap2, mut stream2) = env2
        .runtime
        .subscribe_session(&summary2.id, None)
        .await
        .unwrap();
    let mut saw_bad_model = None;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline2 {
        match tokio::time::timeout(Duration::from_millis(150), stream2.next()).await {
            Ok(Some(ev)) => {
                if let SessionEventPayload::Notice { level, message } = ev.payload
                    && level == "warning"
                {
                    saw_bad_model = Some(message);
                    break;
                }
            }
            _ => break,
        }
    }
    let msg2 = saw_bad_model.expect("expected warning notice for unknown auto-title model");
    assert!(msg2.contains("Auto-title failed (missing-provider/nonexistent-model)"), "got: {msg2}");
}


#[tokio::test]
async fn test_session_startup_and_refresh_mcp_preserve_global_and_scope_servers() {
    let dir = std::env::temp_dir().join(format!("door-rt-mcp-test-{}", Uuid::new_v4()));
    let config_dir = dir.join("config");
    let data_dir = dir.join("data");
    let personal_dir = dir.join("personal");
    let work_dir = dir.join("work");
    let work_sub = work_dir.join("service-a");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&personal_dir).unwrap();
    std::fs::create_dir_all(&work_sub).unwrap();

    // Scope MCP JSON file (disabled server so no external process/network is spawned).
    std::fs::write(
        config_dir.join("mcp-work.json"),
        r#"{
            "mcpServers": {
                "work_srv": {
                    "command": "true",
                    "disabled": true
                }
            }
        }"#,
    )
    .unwrap();

    let runtime_dir = dir.join("runtime");
    std::fs::create_dir_all(&runtime_dir).unwrap();
    let paths = DoorPaths {
        config_dir: config_dir.clone(),
        data_dir: data_dir.clone(),
        runtime_dir,
    };
    let store = DoorStore::open(paths.db_path(), paths.blobs_dir()).unwrap();
    let catalog = ModelCatalog::new(ProvidersConfig {
        providers: HashMap::new(),
    });
    let llm: Arc<dyn LlmTransport> = MockLlmTransport::from_queue(Vec::new());
    let mcp = McpManager::new(Arc::new(InMemoryMcpPersistence::new()));

    let mut global_cfgs = HashMap::new();
    global_cfgs.insert(
        "global_srv".to_string(),
        door_proto::McpServerConfig::Stdio {
            command: "true".to_string(),
            args: Vec::new(),
            env: HashMap::new(),
            cwd: None,
            eager_tools: Vec::new(),
            disabled: true,
        },
    );
    mcp.connect_global(global_cfgs).await;

    let scopes = ScopesConfig {
        scopes: vec![
            door_proto::ScopeConfig {
                id: "personal".to_string(),
                label: "Personal".to_string(),
                roots: vec![personal_dir.display().to_string()],
                is_general: false,
                skills_dirs: Vec::new(),
                agents_dirs: Vec::new(),
                mcp_files: Vec::new(),
                system_hint: None,
            },
            door_proto::ScopeConfig {
                id: "work".to_string(),
                label: "Work".to_string(),
                roots: vec![work_dir.display().to_string()],
                is_general: false,
                skills_dirs: Vec::new(),
                agents_dirs: Vec::new(),
                mcp_files: vec!["mcp-work.json".to_string()],
                system_hint: None,
            },
        ],
    };

    let runtime = NodeRuntime::new(
        TestEnv::default_config(),
        paths,
        store,
        catalog,
        llm,
        mcp,
        Arc::new(LuaExtCatalog::empty()),
        scopes,
    );

    // 1. Personal session (no .mcp.json, no scope mcp_files) must keep global_srv after startup & refresh.
    let personal_sess = runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: personal_dir.display().to_string(),
            title: Some("Personal MCP".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Give actor startup task time to run, then trigger RefreshMcp explicitly.
    tokio::time::sleep(Duration::from_millis(50)).await;
    runtime
        .send_action(&personal_sess.id, SessionAction::RefreshMcp)
        .await
        .unwrap();

    let personal_snap = runtime.get_snapshot(&personal_sess.id).await.unwrap();
    let personal_names: Vec<(&str, &str)> = personal_snap
        .mcp_servers
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(personal_names, vec![("global_srv", "global")]);

    // 2. Work session must load work_srv WITHOUT wiping global_srv.
    let work_sess = runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: work_sub.display().to_string(),
            title: Some("Work MCP".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_until(2000, || {
        let rt = runtime.clone();
        let sid = work_sess.id.clone();
        async move {
            rt.get_snapshot(&sid)
                .await
                .map(|s| s.mcp_servers.iter().any(|m| m.name == "work_srv"))
                .unwrap_or(false)
        }
    })
    .await;

    runtime
        .send_action(&work_sess.id, SessionAction::RefreshMcp)
        .await
        .unwrap();
    let work_snap = runtime.get_snapshot(&work_sess.id).await.unwrap();
    let work_names: Vec<(&str, &str)> = work_snap
        .mcp_servers
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(
        work_names,
        vec![("global_srv", "global"), ("work_srv", "scope")]
    );

    // 3. Re-refreshing personal session still shows global_srv and does NOT leak work_srv.
    runtime
        .send_action(&personal_sess.id, SessionAction::RefreshMcp)
        .await
        .unwrap();
    let personal_snap_after = runtime.get_snapshot(&personal_sess.id).await.unwrap();
    let personal_names_after: Vec<(&str, &str)> = personal_snap_after
        .mcp_servers
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(personal_names_after, vec![("global_srv", "global")]);

    runtime.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn build_fixed_prefix_and_project_context_separation() {
    let dir = std::env::temp_dir().join(format!("door-fixed-prefix-{}", Uuid::new_v4()));
    let cfg_dir = dir.join("config");
    let proj_dir = dir.join("work/repo");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::create_dir_all(&proj_dir).unwrap();

    std::fs::write(cfg_dir.join("SYSTEM.md"), "Base prompt body.\n").unwrap();
    let global_agents = cfg_dir.join("AGENTS.md");
    std::fs::write(&global_agents, "Global rules.\n").unwrap();
    let proj_agents = proj_dir.join("AGENTS.md");
    std::fs::write(&proj_agents, "Repo rules.\n").unwrap();

    let paths = DoorPaths {
        config_dir: cfg_dir.clone(),
        data_dir: dir.join("data"),
        runtime_dir: dir.join("runtime"),
    };
    let inputs = crate::PrefixInputs::default();

    let prefix = crate::build_fixed_prefix(&paths, &inputs);
    assert_eq!(prefix, "Base prompt body.");
    assert!(!prefix.contains("Global rules."));
    assert!(!prefix.contains("Repo rules."));

    let proj_ctx = crate::build_project_context(&paths, &proj_dir.display().to_string(), None)
        .expect("expected project context");
    assert!(proj_ctx.contains(&format!(
        "Instructions from: {}\nGlobal rules.",
        global_agents.display()
    )));
    assert!(proj_ctx.contains(&format!(
        "Instructions from: {}\nRepo rules.",
        proj_agents.display()
    )));
    assert!(!proj_ctx.contains("<project_context>"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn compile_messages_renders_structured_user_and_harness_events() {
    use door_proto::{
        AgentSendMode, AttachedFile, BackgroundTaskEventKind, BackgroundTaskKind, Entry, EntryId,
        HarnessEvent, UserSkill,
    };

    let sid = SessionId("s-1".to_string());
    let entries = vec![
        Entry {
            id: EntryId::new(),
            session_id: sid.clone(),
            seq: 1,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Review this".to_string(),
                }],
                source: Some("user".to_string()),
                skill: Some(UserSkill {
                    name: "audit".to_string(),
                    location: "/tmp/skills/audit".to_string(),
                    content: "Check bugs.".to_string(),
                }),
                files: vec![AttachedFile {
                    name: "main.rs".to_string(),
                    content: "fn main() {}".to_string(),
                }],
            },
            created_at: 10,
        },
        Entry {
            id: EntryId::new(),
            session_id: sid.clone(),
            seq: 2,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::HarnessEvent {
                event: HarnessEvent::BackgroundTask {
                    id: "bg-1234".to_string(),
                    task_kind: BackgroundTaskKind::Bash,
                    event: BackgroundTaskEventKind::Exit,
                    command: Some("sleep 1 && echo hi".to_string()),
                    description: Some("Echo greeting".to_string()),
                    status: "done".to_string(),
                    exit_code: Some(0),
                    elapsed_seconds: Some(1.2),
                    output: "hi".to_string(),
                    log_capped: false,
                    log_error: None,
                },
            },
            created_at: 20,
        },
        Entry {
            id: EntryId::new(),
            session_id: sid.clone(),
            seq: 3,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::HarnessEvent {
                event: HarnessEvent::SubagentResult {
                    subagent_id: SessionId("sub-1".to_string()),
                    r#ref: "a1".to_string(),
                    name: "researcher".to_string(),
                    status: "done".to_string(),
                    text: "Found 2 issues.".to_string(),
                    template: Some("research".to_string()),
                    model: Some("openai/gpt-5".to_string()),
                    turns: Some(3),
                    tokens: Some(4200),
                },
            },
            created_at: 30,
        },
        Entry {
            id: EntryId::new(),
            session_id: sid,
            seq: 4,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::HarnessEvent {
                event: HarnessEvent::AgentMessage {
                    from_session_id: SessionId("peer-1".to_string()),
                    from_ref: "p1".to_string(),
                    from_name: Some("worker".to_string()),
                    from_role: Some("main".to_string()),
                    from_cwd: Some("/tmp".to_string()),
                    mode: AgentSendMode::FollowUp,
                    text: "Ready to merge.".to_string(),
                },
            },
            created_at: 40,
        },
    ];

    let msgs = crate::compile_messages(&entries, None);
    assert_eq!(msgs.len(), 4);
    assert_eq!(msgs[0].role, LlmRole::User);
    let user_txt = match &msgs[0].content[0] {
        ContentBlock::Text { text } => text,
        other => panic!("expected text, got {other:?}"),
    };
    assert!(user_txt.contains("<skill name=\"audit\" base_dir=\"/tmp/skills/audit\">\nCheck bugs.\n</skill>"));
    assert!(user_txt.contains("Review this"));
    assert!(user_txt.contains("<attached_file name=\"main.rs\">\nfn main() {}\n</attached_file>"));

    let bg_txt = match &msgs[1].content[0] {
        ContentBlock::Text { text } => text,
        other => panic!("expected text, got {other:?}"),
    };
    assert!(bg_txt.starts_with("<background_task_event id=\"bg-1234\" kind=\"bash\" event=\"exit\" status=\"done\" exit_code=\"0\" description=\"Echo greeting\">"));
    assert!(bg_txt.contains("\nhi\n</background_task_event>"));

    let sub_txt = match &msgs[2].content[0] {
        ContentBlock::Text { text } => text,
        other => panic!("expected text, got {other:?}"),
    };
    assert!(sub_txt.starts_with("<subagent_result ref=\"a1\" session_id=\"sub-1\" status=\"done\" name=\"researcher\">"));
    assert!(sub_txt.contains("Found 2 issues."));

    let msg_txt = match &msgs[3].content[0] {
        ContentBlock::Text { text } => text,
        other => panic!("expected text, got {other:?}"),
    };
    assert!(msg_txt.starts_with("<agent_message from=\"p1\" session_id=\"peer-1\" mode=\"followUp\" name=\"worker\">"));
    assert!(msg_txt.contains("Ready to merge."));
}

#[tokio::test]
async fn typed_harness_events_and_tool_display_end_to_end() {
    use door_proto::{AttachedFile, BackgroundTaskKind, HarnessEvent, ToolDisplay};

    let transport = MockLlmTransport::from_queue(vec![
        tool_call_response(vec![(
            "tc-bg",
            "bash",
            json!({
                "command": "echo bg-hello",
                "description": "Quick bg echo",
                "run_in_background": true
            }),
        )]),
        text_response("Started bg task."),
        text_response("Noted bg completion."),
    ]);

    let env = TestEnv::new(
        transport,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let session = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &session.id,
            SessionAction::Send {
                message: "Run bg".to_string(),
                images: Vec::new(),
                files: vec![AttachedFile {
                    name: "notes.txt".to_string(),
                    content: "hello".to_string(),
                }],
                client_id: "c-bg".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    // Wait for both initial turn and background completion turn.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let snap = loop {
        let s = env.runtime.get_snapshot(&session.id).await.unwrap();
        let has_bg_event = s.entries.iter().any(|e| {
            matches!(
                &e.payload,
                EntryPayload::HarnessEvent {
                    event: HarnessEvent::BackgroundTask { .. }
                }
            )
        });
        if has_bg_event && !s.is_streaming {
            break s;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for bg harness event");
        tokio::time::sleep(Duration::from_millis(30)).await;
    };

    // 1. User entry has structured files, not XML in text.
    let user_entry = snap
        .entries
        .iter()
        .find(|e| matches!(e.payload, EntryPayload::User { .. }))
        .unwrap();
    match &user_entry.payload {
        EntryPayload::User { content, files, .. } => {
            assert_eq!(files.len(), 1);
            assert_eq!(files[0].name, "notes.txt");
            assert_eq!(content, &[ContentBlock::Text { text: "Run bg".to_string() }]);
        }
        _ => unreachable!(),
    }

    // 2. Bash handoff ToolResult carries typed ToolDisplay::BackgroundTask.
    let tool_res = snap
        .entries
        .iter()
        .find(|e| matches!(e.payload, EntryPayload::ToolResult { .. }))
        .unwrap();
    match &tool_res.payload {
        EntryPayload::ToolResult { display, .. } => match display {
            Some(ToolDisplay::BackgroundTask { id, task_kind }) => {
                assert!(id.starts_with("bg-"));
                assert_eq!(*task_kind, BackgroundTaskKind::Bash);
            }
            other => panic!("expected ToolDisplay::BackgroundTask, got {other:?}"),
        },
        _ => unreachable!(),
    }

    // 3. Background exit was persisted as HarnessEvent, NOT EntryPayload::User.
    let user_count = snap
        .entries
        .iter()
        .filter(|e| matches!(e.payload, EntryPayload::User { .. }))
        .count();
    assert_eq!(user_count, 1);

    let bg_ev = snap
        .entries
        .iter()
        .find_map(|e| match &e.payload {
            EntryPayload::HarnessEvent {
                event: HarnessEvent::BackgroundTask { description, output, exit_code, .. },
            } => Some((description.clone(), output.clone(), *exit_code)),
            _ => None,
        })
        .unwrap();
    assert_eq!(bg_ev.0.as_deref(), Some("Quick bg echo"));
    assert!(bg_ev.1.contains("bg-hello"));
    assert_eq!(bg_ev.2, Some(0));

    env.runtime.shutdown().await;
}


#[tokio::test]
async fn test_session_respawn_preserves_prefix_and_deferred_tools_and_updates_project_context_in_tail() {
    let turn_counter = Arc::new(AtomicUsize::new(0));
    let tc = Arc::clone(&turn_counter);
    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = tc.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            // Turn 1 round 1: load deferred tool `list_mcp_resources` via tool_search
            0 => tool_call_response(vec![(
                "ts1",
                "tool_search",
                json!({ "names": ["list_mcp_resources"] }),
            )]),
            _ => text_response(&format!("Response {n}")),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.mcp.expose_resources = true;
    let env = TestEnv::new(
        mock.clone(),
        cfg,
        Arc::new(LuaExtCatalog::empty()),
    );
    let system_md = env.dir.join("config").join("SYSTEM.md");
    let agents_md = env.workspace.join("AGENTS.md");
    std::fs::write(&system_md, "System v1.\n").unwrap();
    std::fs::write(&agents_md, "Repo rules v1.\n").unwrap();

    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Respawn Cache Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Turn 1: loads `bg_stop` via tool_search (2 LLM calls: idx 0, 1).
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 1".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Live edit AGENTS.md while actor is still alive: Turn 2 (idx 2) must NOT emit duplicate project_context!
    std::fs::write(&agents_md, "Repo rules v2 live edit.\n").unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 2".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 3 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Evict actor, edit BOTH SYSTEM.md and AGENTS.md on disk, then wake session on Turn 3 (idx 3).
    assert!(env.runtime.stop_actor(&summary.id, false).await);
    std::fs::write(&system_md, "System v2 on disk.\n").unwrap();
    std::fs::write(&agents_md, "Repo rules v3 after respawn.\n").unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 3".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r3".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 4 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Edit AGENTS.md again and explicitly trigger /reload, then Turn 4 (idx 4).
    std::fs::write(&agents_md, "Repo rules v4 after reload.\n").unwrap();
    env.runtime
        .send_action(&summary.id, SessionAction::Reload)
        .await
        .unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Turn 4".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "r4".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 5 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = mock.recorded();
    assert_eq!(reqs.len(), 5);

    // 1. Verbatim system_prompt across live turns, respawn, AND /reload despite SYSTEM.md edits!
    for req in &reqs {
        assert_eq!(req.system_prompt, "System v1.");
    }

    // 2. Loaded deferred tool `list_mcp_resources` survives actor respawn verbatim without re-running tool_search!
    assert!(!reqs[0].tools.iter().any(|t| t.name == "list_mcp_resources"));
    assert!(reqs[1].tools.iter().any(|t| t.name == "list_mcp_resources"));
    assert!(reqs[2].tools.iter().any(|t| t.name == "list_mcp_resources"));
    assert!(reqs[3].tools.iter().any(|t| t.name == "list_mcp_resources"));
    assert_eq!(reqs[2].tools, reqs[3].tools);

    // 3. Live edit did not spam SystemUpdate; respawn emitted exactly 1 SystemUpdate for project_context; /reload emitted 1 more.
    let sys_count = |idx: usize| -> usize {
        reqs[idx]
            .messages
            .iter()
            .filter(|m| m.role == LlmRole::System)
            .count()
    };
    assert_eq!(sys_count(2), sys_count(1), "live AGENTS.md edit must not emit duplicate SystemUpdate");
    assert_eq!(sys_count(3), sys_count(2) + 1, "respawn should emit exactly one project_context SystemUpdate");
    assert_eq!(sys_count(4), sys_count(3) + 1, "/reload should emit updated project_context SystemUpdate");

    let t2_text = messages_to_text(&reqs[2]);
    assert!(t2_text.contains("Repo rules v1."));
    assert!(!t2_text.contains("Repo rules v2 live edit."));

    let t3_text = messages_to_text(&reqs[3]);
    assert!(t3_text.contains("Repo rules v3 after respawn."));

    let t4_text = messages_to_text(&reqs[4]);
    assert!(t4_text.contains("Repo rules v4 after reload."));

    env.runtime.shutdown().await;
}

#[tokio::test]
async fn test_compaction_filters_old_system_updates_and_refreshes_context() {
    let call_counter = Arc::new(AtomicUsize::new(0));
    let cc = Arc::clone(&call_counter);
    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        let n = cc.fetch_add(1, Ordering::SeqCst);
        let text = messages_to_text(&req);
        if text.contains("Summarize the conversation") {
            return Ok(stream::iter(
                text_response("<summary>CLEAN_COMPACT_SUMMARY</summary>")
                    .into_iter()
                    .map(Ok),
            )
            .boxed());
        }
        let events = match n {
            // Turn 1: old message
            0 => text_response("Turn 1 reply."),
            // Turn 2 (kept inside keep_recent_tokens): load deferred tool `list_mcp_resources`,
            // which emits a pre-compaction SystemUpdate inside the kept slice!
            1 => tool_call_response(vec![(
                "ts_keep",
                "tool_search",
                json!({ "names": ["list_mcp_resources"] }),
            )]),
            2 => text_response("Turn 2 loaded list_mcp_resources."),
            _ => text_response("Post-compaction reply."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.compaction.keep_recent_tokens = 250;
    cfg.mcp.expose_resources = true;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));
    let system_md = env.dir.join("config").join("SYSTEM.md");
    let agents_md = env.workspace.join("AGENTS.md");
    std::fs::write(&system_md, "System v1 before compact.\n").unwrap();
    std::fs::write(&agents_md, "AGENTS_V1_MARKER\n").unwrap();

    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Compaction Refresh Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Turn 1 (older than keep_recent_tokens)
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: format!("OLDER_TURN {}", "z".repeat(1200)),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "cr1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Turn 2 (recent kept turn with tool_search -> adds pre-compaction SystemUpdate inside kept slice)
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "KEPT_TURN_WITH_TOOL_SEARCH".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "cr2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 3 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    // Edit SYSTEM.md and AGENTS.md before triggering compaction.
    std::fs::write(&system_md, "System v2 after compact.\n").unwrap();
    std::fs::write(&agents_md, "AGENTS_V2_MARKER\n").unwrap();

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(&summary.id, SessionAction::Compact)
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if let SessionEventPayload::CompactionState { active: false, error } = ev.payload {
                assert!(error.is_none());
                break;
            }
        }
    })
    .await;

    // Turn 3 after compaction.
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Post-compact question".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "cr3".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 5 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = mock.recorded();
    assert_eq!(reqs.len(), 5);
    let before_compact_req = &reqs[2];
    let compact_req = &reqs[3];
    let after_compact_req = &reqs[4];

    // Compaction request itself keeps warm pre-compaction prefix and tools.
    assert_eq!(compact_req.system_prompt, "System v1 before compact.");
    assert_eq!(compact_req.tools, before_compact_req.tools);

    // Post-compaction turn refreshes SYSTEM.md and AGENTS.md, preserves loaded_deferred,
    // and drops pre-compaction SystemUpdate entries from the kept suffix.
    assert_eq!(after_compact_req.system_prompt, "System v2 after compact.");
    assert!(after_compact_req.tools.iter().any(|t| t.name == "list_mcp_resources"));

    let after_text = messages_to_text(after_compact_req);
    assert!(after_text.contains("CLEAN_COMPACT_SUMMARY"));
    assert!(after_text.contains("KEPT_TURN_WITH_TOOL_SEARCH"));
    assert!(after_text.contains("AGENTS_V2_MARKER"));
    assert!(
        !after_text.contains("AGENTS_V1_MARKER"),
        "stale pre-compaction project_context must not leak into post-compaction window"
    );

    // Also verify no duplicate deferred_tools SystemUpdate leaked from kept slice.
    let deferred_sys_count = after_compact_req
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .filter(|m| {
            m.content.iter().any(|b| match b {
                ContentBlock::Text { text } => text.contains("<deferred_tools>"),
                _ => false,
            })
        })
        .count();
    assert_eq!(
        deferred_sys_count, 1,
        "post-compaction window should contain exactly one fresh <deferred_tools> SystemUpdate"
    );

    // Verify updated system_prompt was persisted to SQLite.
    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(
        stored.system_prompt.as_deref(),
        Some("System v2 after compact.")
    );
    assert_eq!(stored.loaded_deferred, vec!["list_mcp_resources".to_string()]);

    env.runtime.shutdown().await;
}


#[tokio::test]
async fn test_wait_for_mcp_ready_waits_for_signal_and_respects_cancel() {
    let (tx, mut rx) = tokio::sync::watch::channel(false);
    let cancel = CancellationToken::new();

    // Unblocks as soon as background init signals readiness.
    let signal_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let _ = tx.send(true);
    });
    crate::actor::wait_for_mcp_ready(&mut rx, &cancel).await;
    assert!(*rx.borrow());
    signal_task.await.unwrap();

    // Respects turn cancellation if MCP init has not finished yet.
    let (_tx2, mut rx2) = tokio::sync::watch::channel(false);
    let cancel2 = CancellationToken::new();
    let c2 = cancel2.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        c2.cancel();
    });
    let started = std::time::Instant::now();
    crate::actor::wait_for_mcp_ready(&mut rx2, &cancel2).await;
    assert!(cancel2.is_cancelled());
    assert!(started.elapsed() < Duration::from_secs(2));
}


#[tokio::test]
async fn test_reload_emits_notice_and_skills_updated_with_builtins_and_removed_slash_cmds() {
    let mock = MockLlmTransport::from_fn(|_req, _cancel| {
        Ok(stream::iter(text_response("ok").into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Reload Skills Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // 1. Live snapshot includes built-in slash commands reload/compact/archive without path.
    let (live_snap, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();
    for builtin in ["reload", "compact", "archive"] {
        assert!(
            live_snap
                .skills
                .iter()
                .any(|s| s.name == builtin && s.path.is_none()),
            "live snapshot missing builtin /{builtin}: {:?}",
            live_snap.skills
        );
    }

    // 2. Add a new skill on disk and send SessionAction::Reload (the path used by UI /reload).
    let extra_skill_dir = env.dir.join("config").join("skills").join("extra");
    std::fs::create_dir_all(&extra_skill_dir).unwrap();
    std::fs::write(
        extra_skill_dir.join("SKILL.md"),
        "---\nname: extra\ndescription: Extra reloaded skill\n---\nBody.\n",
    )
    .unwrap();

    env.runtime
        .send_action(&summary.id, SessionAction::Reload)
        .await
        .unwrap();

    let mut saw_skills_updated = false;
    let mut saw_reload_notice = false;
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(ev) = stream.next().await {
            match ev.payload {
                SessionEventPayload::SkillsUpdated { skills } => {
                    assert!(skills.iter().any(|s| s.name == "extra" && s.path.is_some()));
                    for builtin in ["reload", "compact", "archive"] {
                        assert!(skills.iter().any(|s| s.name == builtin && s.path.is_none()));
                    }
                    saw_skills_updated = true;
                }
                SessionEventPayload::Notice { level, message } => {
                    assert_eq!(level, "info");
                    assert!(message.to_lowercase().contains("reloaded"), "unexpected notice: {message}");
                    saw_reload_notice = true;
                }
                _ => {}
            }
            if saw_skills_updated && saw_reload_notice {
                break;
            }
        }
    })
    .await;
    assert!(saw_skills_updated, "expected SkillsUpdated event after Reload");
    assert!(saw_reload_notice, "expected info Notice event after Reload");

    // 3. Removed slash commands (/bg, /subagents, /agents) are NOT intercepted as builtins.
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "/bg".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "bg1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;
    assert!(messages_to_text(&mock.recorded()[0]).contains("/bg"));

    // 4. Dormant snapshot (after actor eviction) also includes builtins + disk skills.
    assert!(env.runtime.stop_actor(&summary.id, false).await);
    let dormant_snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert!(dormant_snap.skills.iter().any(|s| s.name == "extra"));
    for builtin in ["reload", "compact", "archive"] {
        assert!(
            dormant_snap
                .skills
                .iter()
                .any(|s| s.name == builtin && s.path.is_none()),
            "dormant snapshot missing builtin /{builtin}"
        );
    }

    env.runtime.shutdown().await;
}

#[tokio::test]
async fn test_default_steer_and_send_steer_now_interrupts_active_turn() {
    let call_counter = Arc::new(AtomicUsize::new(0));
    let cc = Arc::clone(&call_counter);
    let mock = MockLlmTransport::from_fn(move |_req, cancel| {
        let n = cc.fetch_add(1, Ordering::SeqCst);
        match n {
            // Call 0: slow bash tool; user sends with mode: None -> must default to steer
            // and be injected before Call 1 (not delayed until turn end).
            0 => Ok(stream::iter(
                tool_call_response(vec![(
                    "sl_def",
                    "bash",
                    json!({ "command": "sleep 0.25 && echo done" }),
                )])
                .into_iter()
                .map(Ok),
            )
            .boxed()),
            // Call 1: completes Turn 1 after receiving default-steered message.
            1 => Ok(stream::iter(text_response("Turn 1 steered.").into_iter().map(Ok)).boxed()),
            // Call 2: long streaming response (no tool calls) to test SendSteerNow interruption.
            2 => Ok(async_stream_abort(cancel)),
            // Call 3: new turn started immediately after SendSteerNow with both queued messages.
            3 => Ok(stream::iter(text_response("Interrupted and steered.").into_iter().map(Ok)).boxed()),
            // Call 4: long streaming response to verify explicit Abort does NOT auto-drain queue.
            _ => Ok(async_stream_abort(cancel)),
        }
    });

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Steer Now Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();

    // Part A: mode: None during active turn defaults to "steer".
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Start tool".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "s0".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ToolStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "DEFAULT_STEER_MSG".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "s1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;
    assert_eq!(mock.recorded().len(), 2, "default steer must run inside Turn 1, not as a separate turn");
    assert!(messages_to_text(&mock.recorded()[1]).contains("DEFAULT_STEER_MSG"));

    // Part B: SendSteerNow interrupts a streaming text turn and immediately sends queued messages.
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Long stream turn".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "s2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ContentDelta { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "SEND_NOW_ONE".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "sn1".to_string(),
                mode: Some("followUp".to_string()),
            },
        )
        .await
        .unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "SEND_NOW_TWO".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "sn2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    env.runtime
        .send_action(&summary.id, SessionAction::SendSteerNow)
        .await
        .unwrap();

    wait_until(5000, || async { mock.recorded().len() >= 4 }).await;
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let req3_text = messages_to_text(&mock.recorded()[3]);
    assert!(req3_text.contains("SEND_NOW_ONE"), "expected first queued message in interrupted turn: {req3_text}");
    assert!(req3_text.contains("SEND_NOW_TWO"), "expected second queued message in interrupted turn: {req3_text}");
    let snap_after = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert!(snap_after.queue.is_empty(), "queue must be empty after SendSteerNow");

    // Part C: Explicit Abort must NOT auto-drain queued messages.
    let (_snap_c, mut stream_c) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Another long stream".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "s3".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream_c.next().await {
            if matches!(ev.payload, SessionEventPayload::ContentDelta { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "SHOULD_STAY_QUEUED".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "q_stay".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    env.runtime
        .send_action(&summary.id, SessionAction::Abort { take_queue: false })
        .await
        .unwrap();
    wait_until(5000, || async {
        env.runtime
            .get_snapshot(&summary.id)
            .await
            .map(|snap| !snap.is_streaming && !snap.is_compacting)
            .unwrap_or(false)
    })
    .await;

    assert_eq!(mock.recorded().len(), 5, "explicit Abort must not start a new turn for queued items");
    let snap_aborted = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert_eq!(snap_aborted.queue.len(), 1);
    assert_eq!(snap_aborted.queue[0].text, "SHOULD_STAY_QUEUED");

    // Part D: a stop that takes the queue hands the messages back and leaves nothing behind.
    let ack = env
        .runtime
        .send_action(&summary.id, SessionAction::Abort { take_queue: true })
        .await
        .unwrap();
    assert_eq!(ack.returned.len(), 1);
    assert_eq!(ack.returned[0].text, "SHOULD_STAY_QUEUED");
    assert!(env.runtime.get_snapshot(&summary.id).await.unwrap().queue.is_empty());
    assert_eq!(mock.recorded().len(), 5);

    env.runtime.shutdown().await;
}


fn build_runtime_on_dir(
    dir: &std::path::Path,
    llm: Arc<dyn LlmTransport>,
    mut config: DoorConfig,
) -> (Arc<NodeRuntime>, DoorStore) {
    let config_dir = dir.join("config");
    let data_dir = dir.join("data");
    let runtime_dir = dir.join("runtime");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&runtime_dir).unwrap();
    let paths = DoorPaths::from_dirs(config_dir, data_dir.clone(), runtime_dir);
    let store = DoorStore::open(paths.db_path(), paths.blobs_dir()).unwrap();
    let mut providers = HashMap::new();
    providers.insert(
        "mock".to_string(),
        ProviderConfig {
            base_url: "http://127.0.0.1:1".to_string(),
            default_protocol: WireProtocol::AnthropicMessages,
            supports_mid_convo_system_messages: true,
            discover_models: false,
            models: vec![ModelConfig {
                id: "test-model".to_string(),
                name: Some("Test Model".to_string()),
                protocol: Some(WireProtocol::AnthropicMessages),
                base_url: None,
                reasoning: true,
                thinking_levels: Some(vec![
                    "off".to_string(),
                    "low".to_string(),
                    "high".to_string(),
                ]),
                context_window: Some(100_000),
                max_tokens: Some(4096),
                input_cost_per_million: Some(1.0),
                output_cost_per_million: Some(2.0),
                cache_read_cost_per_million: Some(0.1),
                cache_write_cost_per_million: Some(1.25),
            }],
            ..ProviderConfig::default()
        },
    );
    let catalog = ModelCatalog::new(ProvidersConfig { providers });
    config.default_provider = "mock".to_string();
    config.default_model = "test-model".to_string();
    config.default_thinking_level = "low".to_string();
    config.session_eviction_secs = 0;

    let mcp = McpManager::new(Arc::new(crate::StoreMcpPersistence::new(store.clone())));
    let runtime = NodeRuntime::new(
        config,
        paths,
        store.clone(),
        catalog,
        llm,
        mcp,
        Arc::new(LuaExtCatalog::empty()),
        ScopesConfig::default(),
    );
    (runtime, store)
}

#[tokio::test]
async fn test_restart_drain_round_barrier_checkpoint_and_resume_across_runtime() {
    let dir = std::env::temp_dir().join(format!("door-restart-e2e-{}", Uuid::new_v4()));
    let workspace = dir.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(dir.join("config")).unwrap();
    std::fs::write(dir.join("config/SYSTEM.md"), "Checkpoint system v1.\n").unwrap();

    // Runtime 1: Round 0 calls tool_search("list_mcp_resources") + slow bash tool.
    let mock1 = MockLlmTransport::from_fn(|_req, _cancel| {
        Ok(stream::iter(
            tool_call_response(vec![
                ("ts_cp", "tool_search", json!({ "names": ["list_mcp_resources"] })),
                (
                    "sh_cp",
                    "bash",
                    json!({ "command": "sleep 0.25 && echo TOOL_DONE_BEFORE_RESTART" }),
                ),
            ])
            .into_iter()
            .map(Ok),
        )
        .boxed())
    });

    let mut cfg1 = TestEnv::default_config();
    cfg1.mcp.expose_resources = true;
    let (rt1, store1) = build_runtime_on_dir(&dir, mock1.clone(), cfg1);
    let restart_cancel = CancellationToken::new();
    rt1.set_restart_cancel(restart_cancel.clone());

    let summary = rt1
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: workspace.display().to_string(),
            title: Some("Checkpointed Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let (_snap, mut stream) = rt1.subscribe_session(&summary.id, None).await.unwrap();
    rt1.send_action(
        &summary.id,
        SessionAction::Send {
            message: "Start multi-round work".to_string(),
            images: Vec::new(),
            files: Vec::new(),
            client_id: "cp0".to_string(),
            mode: None,
        },
    )
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ToolStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    // Queue a followUp message while round 0 tools are running, then schedule restart.
    rt1.send_action(
        &summary.id,
        SessionAction::Send {
            message: "FOLLOWUP_AFTER_RESTART".to_string(),
            images: Vec::new(),
            files: Vec::new(),
            client_id: "cp_follow".to_string(),
            mode: Some("followUp".to_string()),
        },
    )
    .await
    .unwrap();

    let status = rt1.request_restart(false).await.unwrap();
    assert!(status.draining);
    assert_eq!(status.blockers.len(), 1);
    assert_eq!(status.blockers[0].session_id, summary.id);

    // Wait for barrier to finish tools, persist checkpoint, and trigger shutdown cancel.
    tokio::time::timeout(Duration::from_secs(5), restart_cancel.cancelled())
        .await
        .expect("restart barrier should complete once round 0 finishes");

    assert!(rt1.should_restart_exit());
    assert_eq!(
        mock1.recorded().len(),
        1,
        "round 1 must NOT run before restart"
    );
    let prefix_before = mock1.recorded()[0].system_prompt.clone();

    rt1.shutdown().await;
    drop(rt1);
    drop(store1);

    // Edit SYSTEM.md on disk before "new process" starts; persisted verbatim system_prompt must win.
    std::fs::write(dir.join("config/SYSTEM.md"), "Checkpoint system v2 on disk.\n").unwrap();

    // Runtime 2 on the same SQLite DB: resumes paused turn (call 0) and then runs queued followUp (call 1).
    let c2 = Arc::new(AtomicUsize::new(0));
    let c2_ref = Arc::clone(&c2);
    let mock2 = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = c2_ref.fetch_add(1, Ordering::SeqCst);
        let text = if n == 0 {
            "Resumed round 1 complete."
        } else {
            "Follow-up after restart complete."
        };
        Ok(stream::iter(text_response(text).into_iter().map(Ok)).boxed())
    });

    let mut cfg2 = TestEnv::default_config();
    cfg2.mcp.expose_resources = true;
    let (rt2, store2) = build_runtime_on_dir(&dir, mock2.clone(), cfg2);
    let resumed_count = rt2.resume_from_restart_checkpoint().await.unwrap();
    assert_eq!(resumed_count, 1);

    // Checkpoint was atomically consumed (crash-loop safety).
    assert_eq!(store2.get_kv(crate::runtime::KV_RESTART_CHECKPOINT).unwrap(), None);

    wait_until(5000, || async { mock2.recorded().len() >= 2 }).await;
    wait_for_idle(&rt2, &summary.id, 5000).await;

    let reqs2 = mock2.recorded();
    assert_eq!(reqs2.len(), 2);
    assert_eq!(reqs2[0].system_prompt, prefix_before);
    assert!(
        reqs2[0].tools.iter().any(|t| t.name == "list_mcp_resources"),
        "loaded_deferred tool must survive checkpointed restart"
    );
    assert!(
        messages_to_text(&reqs2[0]).contains("TOOL_DONE_BEFORE_RESTART"),
        "resumed round must see persisted ToolResult from before restart"
    );
    assert!(
        messages_to_text(&reqs2[1]).contains("FOLLOWUP_AFTER_RESTART"),
        "queued followUp must execute automatically after resumed turn finishes"
    );

    rt2.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_restart_barrier_waits_for_bg_task_and_delivers_result_after_resume() {
    let dir = std::env::temp_dir().join(format!("door-restart-bg-{}", Uuid::new_v4()));
    let workspace = dir.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    let c1 = Arc::new(AtomicUsize::new(0));
    let c1_ref = Arc::clone(&c1);
    let mock1 = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = c1_ref.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            0 => tool_call_response(vec![(
                "bg_call",
                "bash",
                json!({
                    "command": "sleep 0.35 && echo BG_FINISHED_ON_BARRIER",
                    "run_in_background": true,
                    "description": "Short bg job"
                }),
            )]),
            _ => text_response("Started background job."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let (rt1, store1) = build_runtime_on_dir(&dir, mock1.clone(), TestEnv::default_config());
    let restart_cancel = CancellationToken::new();
    rt1.set_restart_cancel(restart_cancel.clone());

    let summary = rt1
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: workspace.display().to_string(),
            title: Some("BG Barrier Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    rt1.send_action(
        &summary.id,
        SessionAction::Send {
            message: "Launch short bg task".to_string(),
            images: Vec::new(),
            files: Vec::new(),
            client_id: "bg0".to_string(),
            mode: None,
        },
    )
    .await
    .unwrap();

    wait_until(5000, || async { mock1.recorded().len() >= 2 }).await;
    // Wait until turn is idle while bg task is still running.
    wait_until(5000, || async {
        rt1.get_snapshot(&summary.id)
            .await
            .map(|s| !s.is_streaming && s.background_tasks.iter().any(|t| t.running))
            .unwrap_or(false)
    })
    .await;

    let status = rt1.request_restart(false).await.unwrap();
    assert!(status.draining);
    assert_eq!(status.blockers.len(), 1);
    assert!(
        status.blockers[0]
            .reasons
            .iter()
            .any(|r| r.starts_with("bash:")),
        "expected bash bg blocker, got {:?}",
        status.blockers[0].reasons
    );
    assert!(!restart_cancel.is_cancelled());

    // Once the short bg job completes, its event is queued and the barrier triggers restart.
    tokio::time::timeout(Duration::from_secs(5), restart_cancel.cancelled())
        .await
        .expect("barrier should clear after bg task exits");

    assert_eq!(
        mock1.recorded().len(),
        2,
        "bg exit must NOT start a new LLM turn during drain"
    );
    let pre_restart_entries = store1.get_active_branch(&summary.id).unwrap();
    assert!(
        !pre_restart_entries
            .iter()
            .any(|e| matches!(e.payload, EntryPayload::HarnessEvent { .. })),
        "bg exit event must stay queued in restart_checkpoint during drain, not append before restart"
    );
    let cp_raw = store1
        .get_kv(crate::runtime::KV_RESTART_CHECKPOINT)
        .unwrap()
        .expect("restart_checkpoint must be persisted");
    assert!(
        cp_raw.contains("BG_FINISHED_ON_BARRIER"),
        "restart_checkpoint must contain queued bg event: {cp_raw}"
    );
    rt1.shutdown().await;
    drop(rt1);
    drop(store1);

    // Runtime 2 resumes and processes the queued BackgroundTask event!
    let mock2 = MockLlmTransport::from_fn(|_req, _cancel| {
        Ok(stream::iter(text_response("Processed bg exit after restart.").into_iter().map(Ok)).boxed())
    });
    let (rt2, _store2) = build_runtime_on_dir(&dir, mock2.clone(), TestEnv::default_config());
    let resumed = rt2.resume_from_restart_checkpoint().await.unwrap();
    assert_eq!(resumed, 1);

    wait_until(5000, || async { !mock2.recorded().is_empty() }).await;
    wait_for_idle(&rt2, &summary.id, 5000).await;

    assert!(
        messages_to_text(&mock2.recorded()[0]).contains("BG_FINISHED_ON_BARRIER"),
        "expected bg task output delivered after restart"
    );

    rt2.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_restart_cancel_resumes_paused_session_and_kill_bg_unblocks_monitor() {
    let dir = std::env::temp_dir().join(format!("door-restart-cancel-{}", Uuid::new_v4()));
    let workspace = dir.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    let s1_calls = Arc::new(AtomicUsize::new(0));
    let s1_ref = Arc::clone(&s1_calls);
    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        let text = messages_to_text(&req);
        if text.contains("START_MONITOR_SESSION") {
            if !text.contains("monitor") || !text.contains("mon-") {
                if !req.tools.iter().any(|t| t.name == "monitor") {
                    return Ok(stream::iter(
                        tool_call_response(vec![(
                            "ts_mon",
                            "tool_search",
                            json!({ "names": ["monitor"] }),
                        )])
                        .into_iter()
                        .map(Ok),
                    )
                    .boxed());
                }
                return Ok(stream::iter(
                    tool_call_response(vec![(
                        "call_mon",
                        "monitor",
                        json!({ "command": "sleep 30", "description": "Long monitor" }),
                    )])
                    .into_iter()
                    .map(Ok),
                )
                .boxed());
            }
            return Ok(stream::iter(text_response("Monitor running.").into_iter().map(Ok)).boxed());
        }
        let n = s1_ref.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            0 => tool_call_response(vec![(
                "s1_tool",
                "bash",
                json!({ "command": "sleep 0.2 && echo S1_TOOL_OK" }),
            )]),
            _ => text_response("S1 resumed in place after cancel."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let (rt, _store) = build_runtime_on_dir(&dir, mock.clone(), TestEnv::default_config());
    let restart_cancel = CancellationToken::new();
    rt.set_restart_cancel(restart_cancel.clone());

    // Session 2: start a long-running monitor that holds the barrier.
    let s2 = rt
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: workspace.display().to_string(),
            title: Some("Monitor Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    rt.send_action(
        &s2.id,
        SessionAction::Send {
            message: "START_MONITOR_SESSION".to_string(),
            images: Vec::new(),
            files: Vec::new(),
            client_id: "m0".to_string(),
            mode: None,
        },
    )
    .await
    .unwrap();
    wait_until(5000, || async {
        rt.get_snapshot(&s2.id)
            .await
            .map(|s| !s.is_streaming && s.background_tasks.iter().any(|t| t.running))
            .unwrap_or(false)
    })
    .await;

    // Session 1: start a multi-round turn that will pause on the barrier.
    let s1 = rt
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: workspace.display().to_string(),
            title: Some("Paused Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    let (_snap1, mut stream1) = rt.subscribe_session(&s1.id, None).await.unwrap();
    rt.send_action(
        &s1.id,
        SessionAction::Send {
            message: "Run s1 tool".to_string(),
            images: Vec::new(),
            files: Vec::new(),
            client_id: "p0".to_string(),
            mode: None,
        },
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream1.next().await {
            if matches!(ev.payload, SessionEventPayload::ToolStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();

    // Schedule restart: s1 pauses at barrier while s2 monitor holds barrier.
    rt.request_restart(false).await.unwrap();
    wait_until(5000, || async {
        rt.restart_status()
            .await
            .map(|st| st.paused_sessions == 1 && st.blockers.len() == 1 && st.blockers[0].session_id == s2.id)
            .unwrap_or(false)
    })
    .await;
    assert!(!restart_cancel.is_cancelled());
    assert_eq!(s1_calls.load(Ordering::SeqCst), 1);

    // Verify paused_for_restart is surfaced in SSE meta event, snapshot, and session summary.
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream1.next().await {
            if matches!(
                ev.payload,
                SessionEventPayload::SessionMetaUpdated {
                    status: SessionStatus::Idle,
                    paused_for_restart: true,
                    ..
                }
            ) {
                break;
            }
        }
    })
    .await
    .expect("paused_for_restart meta event should be emitted");
    let paused_snap = rt.get_snapshot(&s1.id).await.unwrap();
    assert!(paused_snap.paused_for_restart);
    assert!(!paused_snap.is_streaming);
    let paused_summary = rt
        .list_sessions()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == s1.id)
        .unwrap();
    assert!(paused_summary.paused_for_restart);
    assert!(paused_summary.active_work);

    // Cancel restart: s1 immediately resumes in-place and completes round 1!
    let cancelled = rt.cancel_restart().await.unwrap();
    assert!(!cancelled.draining);
    wait_until(5000, || async { s1_calls.load(Ordering::SeqCst) >= 2 }).await;
    wait_for_idle(&rt, &s1.id, 5000).await;
    let resumed_snap = rt.get_snapshot(&s1.id).await.unwrap();
    assert!(!resumed_snap.paused_for_restart);
    let resumed_summary = rt
        .list_sessions()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == s1.id)
        .unwrap();
    assert!(!resumed_summary.paused_for_restart);

    // Now request restart with kill_bg=true -> stops s2's monitor and clears the barrier!
    rt.request_restart(true).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), restart_cancel.cancelled())
        .await
        .expect("kill_bg should stop monitor and complete restart drain");
    assert!(rt.should_restart_exit());

    rt.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_builtin_tool_exposure_and_feature_flags() {
    // 1. Default config: integral harness tools are Eager; web_search and MCP resource tools are omitted.
    let mock_default = MockLlmTransport::from_queue(vec![text_response("ok")]);
    let env_default = TestEnv::new(
        mock_default.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let s1 = env_default
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env_default.workspace.display().to_string(),
            title: Some("Default Exposure".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    env_default
        .runtime
        .send_action(
            &s1.id,
            SessionAction::Send {
                message: "hello".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "exp1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&env_default.runtime, &s1.id, 5000).await;

    let req1 = &mock_default.recorded()[0];
    let active1: std::collections::HashSet<&str> = req1.tools.iter().map(|t| t.name.as_str()).collect();
    for expected in [
        "bash",
        "read",
        "skill",
        "tool_search",
        "agent_spawn",
        "agent_send",
        "agent_list",
        "agent_stop",
        "monitor",
        "bg_stop",
        "session_archive",
    ] {
        assert!(active1.contains(expected), "expected eager builtin tool {expected}");
    }
    for omitted in [
        "web_search",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    ] {
        assert!(!active1.contains(omitted), "unexpected active tool {omitted}");
    }
    let text1 = messages_to_text(req1);
    assert!(
        !text1.contains("<deferred_tools>"),
        "default config without MCP/Lua deferred tools should omit <deferred_tools>: {text1}"
    );
    env_default.runtime.shutdown().await;

    // 2. Enabled flags: web_search becomes Eager; MCP resource tools appear as Deferred.
    let mock_flags = MockLlmTransport::from_queue(vec![text_response("ok")]);
    let mut cfg_flags = TestEnv::default_config();
    cfg_flags.web_search.enabled = true;
    cfg_flags.mcp.expose_resources = true;
    let env_flags = TestEnv::new(
        mock_flags.clone(),
        cfg_flags,
        Arc::new(LuaExtCatalog::empty()),
    );
    let s2 = env_flags
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env_flags.workspace.display().to_string(),
            title: Some("Flagged Exposure".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    env_flags
        .runtime
        .send_action(
            &s2.id,
            SessionAction::Send {
                message: "hello".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "exp2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&env_flags.runtime, &s2.id, 5000).await;

    let req2 = &mock_flags.recorded()[0];
    let active2: std::collections::HashSet<&str> = req2.tools.iter().map(|t| t.name.as_str()).collect();
    assert!(active2.contains("web_search"), "web_search must be Eager when enabled");
    for res_tool in [
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    ] {
        assert!(!active2.contains(res_tool), "{res_tool} should remain Deferred");
    }
    let text2 = messages_to_text(req2);
    assert!(text2.contains("<deferred_tools>"));
    assert!(text2.contains("list_mcp_resources"));
    assert!(text2.contains("list_mcp_resource_templates"));
    assert!(text2.contains("read_mcp_resource"));
    env_flags.runtime.shutdown().await;
}


#[tokio::test]
async fn test_reload_reloads_global_scope_and_project_mcp_and_propagates_live_list_changed() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let dir = std::env::temp_dir().join(format!("door-rt-mcp-reload-{}", Uuid::new_v4()));
    let cfg_dir = dir.join("config");
    let data_dir = dir.join("data");
    let run_dir = dir.join("run");
    let scope_dir = dir.join("work");
    let repo_dir = scope_dir.join("repo");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&run_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();

    let script_path = dir.join("dyn_mcp.py");
    let state_file = dir.join("scope_tools.txt");
    std::fs::write(
        &script_path,
        r#"
import json, os, sys

state_file = sys.argv[1] if len(sys.argv) > 1 else None
extra = False

def tools():
    out = [{"name": "flip", "description": "flip tool", "inputSchema": {"type": "object", "properties": {}}}]
    if extra:
        out.append({"name": "live_added", "description": "added live", "inputSchema": {"type": "object", "properties": {}}})
    if state_file and os.path.exists(state_file):
        with open(state_file, "r", encoding="utf-8") as fh:
            for line in fh:
                n = line.strip()
                if n:
                    out.append({"name": n, "description": n, "inputSchema": {"type": "object", "properties": {}}})
    return out

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        proto = msg.get("params", {}).get("protocolVersion", "2025-11-25")
        send({"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": proto, "capabilities": {"tools": {"listChanged": True}}, "serverInfo": {"name": "dyn", "version": "0.1"}}})
    elif m == "notifications/initialized":
        continue
    elif m == "tools/list":
        send({"jsonrpc": "2.0", "id": rid, "result": {"tools": tools()}})
    elif m == "tools/call":
        extra = not extra
        send({"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": "flipped"}], "isError": False}})
        send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
    elif rid is not None:
        send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "unknown"}})
"#,
    )
    .unwrap();
    std::fs::write(&state_file, "scope_t1\n").unwrap();

    // Write initial mcp.toml, scope mcp file, scopes.toml, and project .mcp.json.
    std::fs::write(
        cfg_dir.join("mcp.toml"),
        format!(
            "[servers.glob_srv]\ntransport = \"stdio\"\ncommand = \"python3\"\nargs = [\"{}\"]\n",
            script_path.display()
        ),
    )
    .unwrap();
    std::fs::write(
        cfg_dir.join("mcp-work.json"),
        serde_json::json!({
            "mcpServers": {
                "gw": {
                    "command": "python3",
                    "args": [script_path.to_string_lossy().to_string(), state_file.to_string_lossy().to_string()]
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        cfg_dir.join("scopes.toml"),
        format!(
            "[[scopes]]\nid = \"work\"\nlabel = \"Work\"\nroots = [\"{}\"]\nmcp_files = [\"mcp-work.json\"]\n",
            scope_dir.display()
        ),
    )
    .unwrap();

    let paths = DoorPaths {
        config_dir: cfg_dir.clone(),
        data_dir: data_dir.clone(),
        runtime_dir: run_dir,
    };
    let store = DoorStore::open(paths.db_path(), paths.blobs_dir()).unwrap();

    let catalog = ModelCatalog::new(ProvidersConfig {
        providers: HashMap::from([(
            "mock".to_string(),
            ProviderConfig {
                base_url: "http://127.0.0.1:1".to_string(),
                discover_models: false,
                models: vec![ModelConfig {
                    id: "mock-model".to_string(),
                    name: Some("Mock".to_string()),
                    protocol: Some(WireProtocol::AnthropicMessages),
                    base_url: None,
                    reasoning: false,
                    thinking_levels: Some(vec!["off".to_string()]),
                    context_window: Some(128_000),
                    max_tokens: Some(4096),
                    input_cost_per_million: Some(0.0),
                    output_cost_per_million: Some(0.0),
                    cache_read_cost_per_million: None,
                    cache_write_cost_per_million: None,
                }],
                ..ProviderConfig::default()
            },
        )]),
    });
    let mock = MockLlmTransport::from_queue(vec![text_response("ok1"), text_response("ok2")]);
    let llm: Arc<dyn LlmTransport> = mock.clone();
    let mcp = McpManager::new(Arc::new(crate::StoreMcpPersistence::new(store.clone())));
    let initial_global = door_mcp::load_global_mcp_configs(&paths.mcp_file(), &paths.mcp_dir()).unwrap();
    mcp.connect_global(initial_global).await;

    let scopes: ScopesConfig = toml::from_str(&std::fs::read_to_string(cfg_dir.join("scopes.toml")).unwrap()).unwrap();
    let mut door_cfg = TestEnv::default_config();
    door_cfg.default_provider = "mock".to_string();
    door_cfg.default_model = "mock-model".to_string();
    door_cfg.default_thinking_level = "off".to_string();
    let runtime = NodeRuntime::new(
        door_cfg,
        paths,
        store,
        catalog,
        llm,
        mcp.clone(),
        Arc::new(LuaExtCatalog::empty()),
        scopes,
    );

    let sess = runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: repo_dir.to_string_lossy().to_string(),
            title: Some("MCP Live & Reload".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_until(5000, || {
        let rt = runtime.clone();
        let sid = sess.id.clone();
        async move {
            rt.get_snapshot(&sid)
                .await
                .map(|s| {
                    s.mcp_servers
                        .iter()
                        .any(|m| m.name == "gw" && m.status == "connected" && m.tool_count == 2)
                })
                .unwrap_or(false)
        }
    })
    .await;

    let (_snap0, mut sub) = runtime.subscribe_session(&sess.id, None).await.unwrap();

    // 1. Trigger live `notifications/tools/list_changed` on `gw` -> actor must push McpServersUpdated live.
    mcp.call_tool(
        "mcp__gw__flip",
        serde_json::json!({}),
        Some(&repo_dir.to_string_lossy()),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let saw_live_update = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = sub.next().await {
            if let SessionEventPayload::McpServersUpdated { servers } = ev.payload
                && servers.iter().any(|s| s.name == "gw" && s.tool_count == 3)
            {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(
        saw_live_update,
        "SessionActor must emit McpServersUpdated live after notifications/tools/list_changed"
    );

    // Verify next LLM turn sees `mcp__gw__live_added` in `<deferred_tools>`.
    runtime
        .send_action(
            &sess.id,
            SessionAction::Send {
                message: "turn 1".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&runtime, &sess.id, 5000).await;
    let rec = mock.recorded();
    assert!(
        !rec.is_empty(),
        "expected recorded LLM request, snapshot={:?}",
        runtime.get_snapshot(&sess.id).await
    );
    let turn1_text = messages_to_text(&rec[0]);
    assert!(
        turn1_text.contains("mcp__gw__live_added"),
        "LLM prompt should include newly added MCP tool after list_changed: {turn1_text}"
    );

    // 2. Edit global mcp.d, update scope tool state file, and add a project .mcp.json -> /reload must pick up ALL THREE.
    std::fs::create_dir_all(cfg_dir.join("mcp.d")).unwrap();
    std::fs::write(
        cfg_dir.join("mcp.d").join("10-extra.json"),
        serde_json::json!({
            "mcpServers": {
                "glob_extra": {
                    "command": "python3",
                    "args": [script_path.to_string_lossy().to_string()]
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(&state_file, "scope_t1\nscope_t2\nscope_t3\n").unwrap();
    std::fs::write(
        repo_dir.join(".mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "proj_srv": {
                    "command": "python3",
                    "args": [script_path.to_string_lossy().to_string()]
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    runtime
        .send_action(&sess.id, SessionAction::Reload)
        .await
        .unwrap();

    let snap = runtime.get_snapshot(&sess.id).await.unwrap();
    assert!(
        snap.mcp_servers
            .iter()
            .any(|s| s.name == "glob_extra" && s.scope == "global" && s.status == "connected"),
        "global mcp.d server must be loaded on /reload: {:?}",
        snap.mcp_servers
    );
    assert!(
        snap.mcp_servers
            .iter()
            .any(|s| s.name == "gw" && s.scope == "scope" && s.status == "connected" && s.tool_count == 4),
        "scope server must reconnect and refresh tools on /reload: {:?}",
        snap.mcp_servers
    );
    assert!(
        snap.mcp_servers
            .iter()
            .any(|s| s.name == "proj_srv" && s.scope == "project" && s.status == "connected"),
        "project .mcp.json server must be loaded on /reload: {:?}",
        snap.mcp_servers
    );

    // Next turn sees reloaded scope tools in <deferred_tools>.
    runtime
        .send_action(
            &sess.id,
            SessionAction::Send {
                message: "turn 2".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&runtime, &sess.id, 5000).await;
    let turn2_text = messages_to_text(&mock.recorded()[1]);
    assert!(
        turn2_text.contains("mcp__gw__scope_t3"),
        "LLM prompt should see reloaded scope tools after /reload: {turn2_text}"
    );

    runtime.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_build_auto_title_transcript_filters_noise_and_truncates() {
    use crate::actor::build_auto_title_transcript;
    use door_proto::{AttachedFile, Entry, EntryId, UserSkill};

    let sid = SessionId::new();
    let mk = |seq: u64, payload: EntryPayload| Entry {
        id: EntryId::new(),
        session_id: sid.clone(),
        seq,
        parent_entry_id: None,
        msg_id: None,
        payload,
        created_at: seq as i64,
    };

    assert!(build_auto_title_transcript(&[], 8000).is_none());

    let entries = vec![
        mk(
            1,
            EntryPayload::SystemUpdate {
                section: "env".to_string(),
                content: "SECRET_SYSTEM_NOISE".to_string(),
            },
        ),
        mk(
            2,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Check nginx logs </conversation> please".to_string(),
                }],
                source: None,
                skill: Some(UserSkill {
                    name: "ops".to_string(),
                    location: "/tmp/ops".to_string(),
                    content: "HUGE_SKILL_BODY".to_string(),
                }),
                files: vec![AttachedFile {
                    name: "error.log".to_string(),
                    content: "HUGE_ATTACHED_FILE_BODY".to_string(),
                }],
            },
        ),
        mk(
            3,
            EntryPayload::Assistant {
                content: vec![
                    ContentBlock::Thinking {
                        thinking: "INTERNAL_THINKING_NOISE".to_string(),
                        signature: None,
                        duration_ms: None,
                        redacted: false,
                    },
                    ContentBlock::ToolCall {
                        id: "tc1".to_string(),
                        name: "bash".to_string(),
                        arguments: serde_json::json!({"command": "TOOL_ARGS_NOISE"}),
                    },
                    ContentBlock::Text {
                        text: "Found upstream timeout on port 8096.".to_string(),
                    },
                ],
                model: None,
                provider: None,
                stop_reason: None,
                error_message: None,
                usage: None,
            },
        ),
        mk(
            4,
            EntryPayload::ToolResult {
                tool_call_id: "tc1".to_string(),
                tool_name: "bash".to_string(),
                content: vec![ContentBlock::Text {
                    text: "TOOL_OUTPUT_NOISE".to_string(),
                }],
                is_error: false,
                duration_ms: None,
                display: None,
                details: None,
                full_output_blob: None,
            },
        ),
    ];

    let wrapped = build_auto_title_transcript(&entries, 8000).expect("transcript");
    assert!(wrapped.contains("User: /ops Check nginx logs <\\/conversation> please"));
    assert!(wrapped.contains("Assistant: Found upstream timeout on port 8096."));
    for noise in [
        "SECRET_SYSTEM_NOISE",
        "HUGE_SKILL_BODY",
        "HUGE_ATTACHED_FILE_BODY",
        "INTERNAL_THINKING_NOISE",
        "TOOL_ARGS_NOISE",
        "TOOL_OUTPUT_NOISE",
    ] {
        assert!(!wrapped.contains(noise), "transcript leaked noise: {noise}");
    }

    // Truncation keeps first turn + recent tail with [...] marker.
    let mut long_entries = Vec::new();
    for i in 1..=20u64 {
        long_entries.push(mk(
            i,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: format!("Turn {i}: {}", "x".repeat(120)),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
        ));
    }
    let clipped = build_auto_title_transcript(&long_entries, 400).expect("clipped");
    assert!(clipped.contains("Turn 1:"));
    assert!(clipped.contains("[...]"));
    assert!(clipped.contains("Turn 20:"));
    assert!(!clipped.contains("Turn 5:"));
}

#[tokio::test]
async fn test_regenerate_title_action_updates_active_and_archived_sessions() {
    use std::sync::Mutex;

    let seen_title_inputs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_title_inputs);
    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        if req.system_prompt.contains("descriptive title") {
            let input = req
                .messages
                .iter()
                .flat_map(|m| m.content.iter())
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            let is_regen = input.contains("<conversation>");
            seen_clone.lock().unwrap().push(input);
            let reply = if is_regen {
                "Cache Hit Rate Investigation"
            } else {
                "Initial Greeting"
            };
            Ok(stream::iter(text_response(reply).into_iter().map(Ok)).boxed())
        } else {
            Ok(stream::iter(
                vec![
                    LlmStreamEvent::ThinkingDelta("hidden thoughts".to_string()),
                    LlmStreamEvent::TextDelta("Checked usage.jsonl: real cache hit rate is 93%.".to_string()),
                    LlmStreamEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage::default(),
                    },
                ]
                .into_iter()
                .map(Ok),
            )
            .boxed())
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = Some("mock".to_string());
    cfg.auto_title.model = Some("test-model".to_string());

    let env = TestEnv::new(mock, cfg, Arc::new(LuaExtCatalog::empty()));

    // Empty session returns an error.
    let empty = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    let empty_err = env
        .runtime
        .send_action(&empty.id, SessionAction::RegenerateTitle)
        .await
        .unwrap_err();
    assert!(empty_err.to_string().contains("no messages"));

    // Active session with conversation regenerates title from clean User/Assistant text.
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Old Wrong Title".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Why is magpie cache hit rate 70%?".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let (_snap, mut stream) = env
        .runtime
        .subscribe_session(&summary.id, None)
        .await
        .unwrap();

    let ack = env
        .runtime
        .send_action(&summary.id, SessionAction::RegenerateTitle)
        .await
        .unwrap();
    assert!(ack.ok);

    let mut saw_meta_title = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) =
            tokio::time::timeout(Duration::from_millis(150), stream.next()).await
            && let SessionEventPayload::SessionMetaUpdated { meta, .. } = ev.payload
            && meta.title == "Cache Hit Rate Investigation"
        {
            saw_meta_title = Some(meta.title);
            break;
        }
    }
    assert_eq!(
        saw_meta_title.as_deref(),
        Some("Cache Hit Rate Investigation")
    );
    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored.title, "Cache Hit Rate Investigation");

    {
        let inputs = seen_title_inputs.lock().unwrap();
        let regen_input = inputs
            .iter()
            .find(|s| s.contains("<conversation>"))
            .expect("regen input");
        assert!(regen_input.contains("User: Why is magpie cache hit rate 70%?"));
        assert!(regen_input.contains("Assistant: Checked usage.jsonl: real cache hit rate is 93%."));
        assert!(!regen_input.contains("hidden thoughts"));
    }

    // Archived session can also regenerate title without waking an actor.
    env.runtime
        .archive_session(&summary.id, None, true)
        .await
        .unwrap();
    env.store
        .update_session_title(&summary.id, "Stale Archived Title")
        .unwrap();
    let ack2 = env
        .runtime
        .send_action(&summary.id, SessionAction::RegenerateTitle)
        .await
        .unwrap();
    assert!(ack2.ok);
    let stored2 = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored2.title, "Cache Hit Rate Investigation");
}

#[test]
fn test_compute_session_stats_populates_last_turn_usage() {
    use crate::actor::compute_session_stats;
    use door_proto::{Entry, EntryId};

    let sid = SessionId::new();
    let mk_asst = |seq: u64, usage: Option<TokenUsage>| Entry {
        id: EntryId::new(),
        session_id: sid.clone(),
        seq,
        parent_entry_id: None,
        msg_id: None,
        payload: EntryPayload::Assistant {
            content: vec![ContentBlock::Text {
                text: format!("reply {seq}"),
            }],
            model: None,
            provider: None,
            stop_reason: Some(StopReason::EndTurn),
            error_message: None,
            usage,
        },
        created_at: seq as i64,
    };

    let u1 = TokenUsage {
        input: 1000,
        output: 100,
        cache_read: 9000,
        cache_write: 0,
    };
    let u2 = TokenUsage {
        input: 5000,
        output: 50,
        cache_read: 0,
        cache_write: 0,
    };
    let total = TokenUsage {
        input: 6000,
        output: 150,
        cache_read: 9000,
        cache_write: 0,
    };
    let entries = vec![
        mk_asst(1, Some(u1)),
        mk_asst(2, Some(u2.clone())),
        mk_asst(3, Some(TokenUsage::default())),
    ];

    let stats = compute_session_stats(&entries, &total, 0.0, Some(5050), 200_000);
    assert_eq!(stats.last_turn_usage, Some(u2));
    assert_eq!(stats.tokens, total);
}

#[tokio::test]
async fn test_sse_transient_error_before_first_token_retries_cleanly() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let llm = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = calls_ref.fetch_add(1, Ordering::SeqCst);
        if n == 0 {
            let err: DoorResult<LlmStreamEvent> = Err(DoorError::Llm {
                provider: "mock".to_string(),
                status: None,
                message: "overloaded_error: busy".to_string(),
            });
            Ok(stream::iter(vec![err]).boxed())
        } else {
            Ok(stream::iter(text_response("Recovered cleanly").into_iter().map(Ok)).boxed())
        }
    });

    let env = TestEnv::new(llm.clone(), TestEnv::default_config(), Arc::new(LuaExtCatalog::new(PathBuf::new())));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.to_string_lossy().to_string(),
            provider: None,
            model_id: None,
            thinking_level: None,
            title: None,
            initial_message: None,
            initial_images: vec![],
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Say hi".to_string(),
                images: vec![],
                files: vec![],
                client_id: "c-retry-1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    let assistants: Vec<_> = snap
        .entries
        .iter()
        .filter_map(|e| match &e.payload {
            EntryPayload::Assistant {
                content,
                error_message,
                stop_reason,
                ..
            } => Some((content, error_message, stop_reason)),
            _ => None,
        })
        .collect();
    assert_eq!(assistants.len(), 1, "no error assistant should be persisted on retry");
    assert!(assistants[0].1.is_none());
    assert_eq!(assistants[0].2.as_ref(), Some(&StopReason::EndTurn));
    let body: String = assistants[0]
        .0
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(body, "Recovered cleanly");
}

#[tokio::test]
async fn test_reactive_overflow_compaction_and_retry() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let llm = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = calls_ref.fetch_add(1, Ordering::SeqCst);
        match n {
            // Round 0 attempt 1: context overflow error before any output.
            0 => Err(DoorError::Llm {
                provider: "mock".to_string(),
                status: Some(400),
                message: "invalid_request_error: prompt is too long: 210000 tokens > 200000 maximum"
                    .to_string(),
            }),
            // Emergency trimmed compaction request.
            1 => Ok(stream::iter(
                text_response("<analysis>scratch</analysis><summary>Recovered task summary</summary>")
                    .into_iter()
                    .map(Ok),
            )
            .boxed()),
            // Retried round 0 after compaction.
            _ => Ok(stream::iter(
                text_response("Done after overflow recovery")
                    .into_iter()
                    .map(Ok),
            )
            .boxed()),
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.compaction.enabled = true;
    let env = TestEnv::new(llm.clone(), cfg, Arc::new(LuaExtCatalog::new(PathBuf::new())));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.to_string_lossy().to_string(),
            provider: None,
            model_id: None,
            thinking_level: None,
            title: None,
            initial_message: None,
            initial_images: vec![],
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Huge request that overflows".to_string(),
                images: vec![],
                files: vec![],
                client_id: "c-ovf-1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = llm.recorded();
    assert_eq!(reqs.len(), 3, "expected overflow -> trimmed compact -> retry");
    // Trimmed compaction call must drop tools & cache_key and wrap <conversation>.
    assert!(reqs[1].tools.is_empty());
    assert!(reqs[1].cache_key.is_none());
    let compact_text = messages_to_text(&reqs[1]);
    assert!(compact_text.contains("<conversation>"));
    assert!(compact_text.contains("Huge request that overflows"));

    // Retried round receives compaction summary without any error assistant entry.
    let retry_text = messages_to_text(&reqs[2]);
    assert!(retry_text.contains("<compaction_summary>\nRecovered task summary\n</compaction_summary>"));

    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert!(snap.entries.iter().any(|e| matches!(
        &e.payload,
        EntryPayload::Compaction {
            summary,
            kept_from_entry_id: None,
            ..
        } if summary == "Recovered task summary"
    )));
    let error_assistants = snap
        .entries
        .iter()
        .filter(|e| matches!(&e.payload, EntryPayload::Assistant { error_message: Some(_), .. }))
        .count();
    assert_eq!(error_assistants, 0);
}

#[tokio::test]
async fn test_proactive_mid_turn_compaction_between_tool_rounds() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let llm = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = calls_ref.fetch_add(1, Ordering::SeqCst);
        match n {
            // Round 0: tool call whose reported usage crosses 85% of 128_000 window.
            0 => Ok(stream::iter(
                vec![
                    LlmStreamEvent::ToolCallStart {
                        index: 0,
                        id: "tc_mid_1".to_string(),
                        name: "bash".to_string(),
                    },
                    LlmStreamEvent::ToolCallArgsDelta {
                        index: 0,
                        partial_json: json!({ "command": "echo hi" }).to_string(),
                    },
                    LlmStreamEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage {
                            input: 112_000,
                            output: 500,
                            cache_read: 0,
                            cache_write: 0,
                        },
                    },
                ]
                .into_iter()
                .map(Ok),
            )
            .boxed()),
            // Proactive in-session compaction between round 0 and round 1.
            1 => Ok(stream::iter(
                text_response("<summary>Mid-turn checkpoint after echo hi</summary>")
                    .into_iter()
                    .map(Ok),
            )
            .boxed()),
            // Round 1 continues after compaction with low token usage.
            _ => Ok(stream::iter(
                text_response("Finished after mid-turn compaction")
                    .into_iter()
                    .map(Ok),
            )
            .boxed()),
        }
    });

    let mut cfg = TestEnv::default_config();
    cfg.compaction.enabled = true;
    cfg.compaction.auto_trigger_percent = 85.0;
    let env = TestEnv::new(llm.clone(), cfg, Arc::new(LuaExtCatalog::new(PathBuf::new())));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.to_string_lossy().to_string(),
            provider: None,
            model_id: None,
            thinking_level: None,
            title: None,
            initial_message: None,
            initial_images: vec![],
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Run echo hi".to_string(),
                images: vec![],
                files: vec![],
                client_id: "c-mid-1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = llm.recorded();
    assert_eq!(reqs.len(), 3, "expected round 0 -> mid-turn compact -> round 1");
    // Proactive mid-turn compaction preserves prompt cache (same prefix, tools, cache_key).
    assert_eq!(reqs[1].system_prompt, reqs[0].system_prompt);
    assert_eq!(reqs[1].tools, reqs[0].tools);
    assert_eq!(reqs[1].cache_key, Some(summary.id.0.clone()));
    // Round 1 sees the compaction summary.
    assert!(messages_to_text(&reqs[2]).contains("Mid-turn checkpoint after echo hi"));
}

#[tokio::test]
async fn test_manual_compact_falls_back_to_trimmed_on_overflow() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let llm = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = calls_ref.fetch_add(1, Ordering::SeqCst);
        match n {
            // Turn 0 normal reply.
            0 => Ok(stream::iter(text_response("Initial answer").into_iter().map(Ok)).boxed()),
            // Manual /compact attempt 1 (full in-session) overflows.
            1 => Err(DoorError::Llm {
                provider: "mock".to_string(),
                status: Some(400),
                message: "context_length_exceeded: maximum context length reached".to_string(),
            }),
            // Automatic trimmed compaction fallback succeeds.
            _ => Ok(stream::iter(
                text_response("<summary>Fallback trimmed summary</summary>")
                    .into_iter()
                    .map(Ok),
            )
            .boxed()),
        }
    });

    let env = TestEnv::new(llm.clone(), TestEnv::default_config(), Arc::new(LuaExtCatalog::new(PathBuf::new())));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.to_string_lossy().to_string(),
            provider: None,
            model_id: None,
            thinking_level: None,
            title: None,
            initial_message: None,
            initial_images: vec![],
        })
        .await
        .unwrap();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "First turn".to_string(),
                images: vec![],
                files: vec![],
                client_id: "c-man-1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let ack = env
        .runtime
        .send_action(&summary.id, SessionAction::Compact)
        .await
        .unwrap();
    assert!(ack.ok);
    wait_for_idle(&env.runtime, &summary.id, 5000).await;

    let reqs = llm.recorded();
    assert_eq!(reqs.len(), 3, "turn 0 -> full compact (overflow) -> trimmed compact");
    assert!(reqs[2].tools.is_empty());
    assert!(reqs[2].cache_key.is_none());
    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert!(snap.entries.iter().any(|e| matches!(
        &e.payload,
        EntryPayload::Compaction {
            summary,
            kept_from_entry_id: None,
            ..
        } if summary == "Fallback trimmed summary"
    )));
}

#[tokio::test]
async fn test_empty_sessions_hidden_until_first_message_and_deleted_when_abandoned() {
    let mock = MockLlmTransport::from_queue(vec![text_response("Hello back")]);
    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );

    // 1. Creating an empty session ("Open empty") keeps it hidden from list_sessions.
    let empty_a = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    assert!(
        env.runtime.list_sessions().await.unwrap().is_empty(),
        "empty session must stay hidden from catalog"
    );
    // Direct snapshot/reload still works while open.
    let snap = env.runtime.get_snapshot(&empty_a.id).await.unwrap();
    assert_eq!(snap.meta.id, empty_a.id);
    env.runtime
        .send_action(&empty_a.id, SessionAction::Reload)
        .await
        .unwrap();
    assert!(
        env.runtime.list_sessions().await.unwrap().is_empty(),
        "/reload must keep empty session hidden from catalog"
    );

    // 2. While subscribed, abandoned-empty eviction does NOT delete it.
    let (_snap, sub) = env
        .runtime
        .subscribe_session(&empty_a.id, None)
        .await
        .unwrap();
    env.runtime.evict_idle_sessions_with_empty_timeout(0).await;
    assert!(env.runtime.get_snapshot(&empty_a.id).await.is_ok());

    // 3. Dropping the last subscriber allows eviction to delete the abandoned empty session.
    drop(sub);
    env.runtime.evict_idle_sessions_with_empty_timeout(0).await;
    assert!(
        env.runtime.get_snapshot(&empty_a.id).await.is_err(),
        "abandoned empty session should be deleted from store"
    );

    // 4. Sending a message promotes an empty session into the active catalog.
    let empty_b = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    assert!(env.runtime.list_sessions().await.unwrap().is_empty());

    env.runtime
        .send_action(
            &empty_b.id,
            SessionAction::Send {
                message: "Promote me".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "c1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_for_idle(&env.runtime, &empty_b.id, 5000).await;

    let listed = env.runtime.list_sessions().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, empty_b.id);
}


#[tokio::test]
async fn test_done_attention_suppressed_while_subagents_running_only() {
    use door_proto::SessionAttention;
    use tokio::sync::Notify;

    let release_sub1 = Arc::new(Notify::new());
    let release_sub2 = Arc::new(Notify::new());
    let sub1_started = Arc::new(Notify::new());
    let sub2_started = Arc::new(Notify::new());
    let parent_turns = Arc::new(AtomicUsize::new(0));

    let r1 = Arc::clone(&release_sub1);
    let r2 = Arc::clone(&release_sub2);
    let s1 = Arc::clone(&sub1_started);
    let s2 = Arc::clone(&sub2_started);
    let pt = Arc::clone(&parent_turns);

    let mock = MockLlmTransport::from_fn(move |req, _cancel| {
        let is_subagent = req.system_prompt.contains("<subagent>");
        let all_text = messages_to_text(&req);

        if is_subagent {
            let (started, release, reply) = if all_text.contains("TASK_ONE") {
                (Arc::clone(&s1), Arc::clone(&r1), "RESULT_ONE")
            } else {
                (Arc::clone(&s2), Arc::clone(&r2), "RESULT_TWO")
            };
            let gated = stream::once(async move {
                started.notify_one();
                release.notified().await;
                stream::iter(text_response(reply).into_iter().map(Ok))
            })
            .flatten()
            .boxed();
            return Ok(gated);
        }

        let n = pt.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            // Turn 0 round 0: spawn two subagents in parallel.
            0 => tool_call_response(vec![
                (
                    "sp1",
                    "agent_spawn",
                    json!({ "name": "worker-1", "prompt": "TASK_ONE" }),
                ),
                (
                    "sp2",
                    "agent_spawn",
                    json!({ "name": "worker-2", "prompt": "TASK_TWO" }),
                ),
            ]),
            // Turn 0 round 1: end turn while both subagents are still running.
            1 => text_response("Waiting for both subagents."),
            // Turn 1: woken by worker-1 while worker-2 is still running.
            2 => text_response("Got worker-1, waiting for worker-2."),
            // Turn 2: woken by worker-2, all subagents now idle -> real final answer.
            _ => text_response("All subagents finished."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let parent = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Multi Subagent".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Run two workers".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    // Wait until both subagents are actively running and parent finished its initial turn.
    tokio::time::timeout(Duration::from_secs(5), sub1_started.notified())
        .await
        .expect("sub1 started");
    tokio::time::timeout(Duration::from_secs(5), sub2_started.notified())
        .await
        .expect("sub2 started");
    wait_for_idle(&env.runtime, &parent.id, 5000).await;

    let listed = env.runtime.list_sessions().await.unwrap();
    let p_sum = listed.iter().find(|s| s.id == parent.id).unwrap();
    assert_eq!(
        p_sum.attention,
        SessionAttention::None,
        "parent must NOT become Done while 2 subagents are running"
    );
    assert!(p_sum.active_work);

    // Let subagent 1 finish while subagent 2 is still running.
    release_sub1.notify_one();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if parent_turns.load(Ordering::SeqCst) >= 3 {
            let snap = env.runtime.get_snapshot(&parent.id).await.unwrap();
            if snap.status == SessionStatus::Idle {
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for parent turn after subagent 1"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    let listed = env.runtime.list_sessions().await.unwrap();
    let p_sum = listed.iter().find(|s| s.id == parent.id).unwrap();
    assert_eq!(
        p_sum.attention,
        SessionAttention::None,
        "parent must NOT become Done when 1 of 2 subagents returns and 1 is still running"
    );

    // Let subagent 2 finish; now 0 subagents are running (both Idle).
    release_sub2.notify_one();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if parent_turns.load(Ordering::SeqCst) >= 4 {
            let snap = env.runtime.get_snapshot(&parent.id).await.unwrap();
            if snap.status == SessionStatus::Idle {
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for parent final turn after subagent 2"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    let listed = env.runtime.list_sessions().await.unwrap();
    let p_sum = listed.iter().find(|s| s.id == parent.id).unwrap();
    assert_eq!(
        p_sum.attention,
        SessionAttention::Done,
        "parent must become Done once all running subagents are idle"
    );
}

#[tokio::test]
async fn test_done_attention_not_suppressed_by_background_bash_only() {
    use door_proto::SessionAttention;

    let turns = Arc::new(AtomicUsize::new(0));
    let t = Arc::clone(&turns);

    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = t.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            0 => tool_call_response(vec![(
                "bg1",
                "bash",
                json!({ "command": "sleep 10", "run_in_background": true }),
            )]),
            _ => text_response("Started background server."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let sess = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("BG Bash".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Start bg process".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    wait_for_idle(&env.runtime, &sess.id, 5000).await;
    let listed = env.runtime.list_sessions().await.unwrap();
    let sum = listed.iter().find(|s| s.id == sess.id).unwrap();
    assert!(sum.active_work, "background bash process should set active_work");
    assert_eq!(
        sum.attention,
        SessionAttention::Done,
        "background bash task alone must NOT suppress Done attention"
    );

    let _ = env.runtime.archive_session(&sess.id, None, true).await;
}

#[tokio::test]
async fn test_queued_message_exposes_persisted_images_and_files_before_drain() {
    use door_proto::AttachedFile;
    use tokio::sync::Notify;

    let turn_started = Arc::new(Notify::new());
    let release_turn = Arc::new(Notify::new());
    let turns = Arc::new(AtomicUsize::new(0));

    let started_clone = Arc::clone(&turn_started);
    let release_clone = Arc::clone(&release_turn);
    let turns_clone = Arc::clone(&turns);

    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = turns_clone.fetch_add(1, Ordering::SeqCst);
        let started_inner = Arc::clone(&started_clone);
        let release_inner = Arc::clone(&release_clone);
        if n == 0 {
            let gated = stream::once(async move {
                started_inner.notify_one();
                release_inner.notified().await;
                stream::iter(text_response("Working...").into_iter().map(Ok))
            })
            .flatten()
            .boxed();
            Ok(gated)
        } else {
            Ok(stream::iter(text_response("Saw queued attachments.").into_iter().map(Ok)).boxed())
        }
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let sess = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Queued Attachments".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Start slow turn".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    turn_started.notified().await;

    let (_, mut live_events) = env.runtime.subscribe_session(&sess.id, None).await.unwrap();

    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=".to_string();
    let ack = env
        .runtime
        .send_action(
            &sess.id,
            SessionAction::Send {
                message: "Check this attachment".to_string(),
                images: vec![ContentBlock::Image {
                    data: Some(png_b64),
                    mime_type: "image/png".to_string(),
                    blob_hash: None,
                    url: None,
                }],
                files: vec![AttachedFile {
                    name: "notes.txt".to_string(),
                    content: "queued note".to_string(),
                }],
                client_id: "q-img-1".to_string(),
                mode: Some("followUp".to_string()),
            },
        )
        .await
        .unwrap();
    assert!(ack.ok);

    // QueueUpdated event must already carry the persisted blob-backed image and attached file.
    let queue_items = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(ev) = live_events.next().await {
            if let SessionEventPayload::QueueUpdated { items } = ev.payload
                && !items.is_empty()
            {
                return items;
            }
        }
        panic!("event stream ended before QueueUpdated");
    })
    .await
    .expect("timed out waiting for QueueUpdated");

    assert_eq!(queue_items.len(), 1);
    let q = &queue_items[0];
    assert_eq!(q.id, "q-img-1");
    assert_eq!(q.image_count, 1);
    assert_eq!(q.files.len(), 1);
    assert_eq!(q.files[0].name, "notes.txt");
    assert_eq!(q.images.len(), 1);
    let queued_hash = match &q.images[0] {
        ContentBlock::Image {
            data,
            mime_type,
            blob_hash,
            url,
        } => {
            assert!(data.is_none(), "queued image must strip inline base64 after blob persistence");
            assert_eq!(mime_type, "image/png");
            let hash = blob_hash.as_ref().expect("queued image must have blob_hash");
            assert_eq!(url.as_deref(), Some(format!("/api/blobs/{}", hash.as_str()).as_str()));
            hash.clone()
        }
        other => panic!("expected ContentBlock::Image, got {other:?}"),
    };

    // Snapshot while still queued must match and the blob must already be readable.
    let snap = env.runtime.get_snapshot(&sess.id).await.unwrap();
    assert_eq!(snap.queue.len(), 1);
    assert_eq!(snap.queue[0].images, q.images);
    let (bytes, mime) = env.runtime.read_blob(&queued_hash).await.unwrap();
    assert!(!bytes.is_empty());
    assert_eq!(mime, "image/png");

    // Release first turn so the queued message drains and commits into entries cleanly.
    release_turn.notify_one();
    wait_for_idle(&env.runtime, &sess.id, 5000).await;

    let final_snap = env.runtime.get_snapshot(&sess.id).await.unwrap();
    assert!(final_snap.queue.is_empty());
    let committed_user = final_snap.entries.iter().rev().find_map(|e| match &e.payload {
        EntryPayload::User { content, files, .. } if !files.is_empty() => Some((content, files)),
        _ => None,
    });
    let (content, files) = committed_user.expect("queued user entry must be committed");
    assert_eq!(files[0].name, "notes.txt");
    assert!(content.iter().any(|b| matches!(
        b,
        ContentBlock::Image { blob_hash: Some(h), data: None, .. } if *h == queued_hash
    )));
}

async fn start_stream_and_queue(rt: &Arc<NodeRuntime>, dir: &std::path::Path, queued: &str) -> SessionId {
    let summary = rt
        .create_session(CreateSessionRequest {
            cwd: dir.join("workspace").display().to_string(),
            title: Some("Stopped".to_string()),
            ..CreateSessionRequest::default()
        })
        .await
        .unwrap();
    let (_snap, mut stream) = rt.subscribe_session(&summary.id, None).await.unwrap();
    rt.send_action(&summary.id, send_text("Long stream", "st0", None)).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::ContentDelta { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    rt.send_action(&summary.id, send_text(queued, "st1", Some("followUp"))).await.unwrap();
    summary.id
}

fn send_text(text: &str, client_id: &str, mode: Option<&str>) -> SessionAction {
    SessionAction::Send {
        message: text.to_string(),
        images: Vec::new(),
        files: Vec::new(),
        client_id: client_id.to_string(),
        mode: mode.map(str::to_string),
    }
}

#[tokio::test]
async fn test_stopped_session_is_not_revived_by_restart() {
    let dir = std::env::temp_dir().join(format!("door-stop-restart-{}", Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("workspace")).unwrap();
    let mock1 = MockLlmTransport::from_fn(|_req, cancel| Ok(async_stream_abort(cancel)));
    let (rt1, store1) = build_runtime_on_dir(&dir, mock1.clone(), TestEnv::default_config());
    let restart = CancellationToken::new();
    rt1.set_restart_cancel(restart.clone());
    let id = start_stream_and_queue(&rt1, &dir, "KEPT_BY_STOP").await;

    rt1.send_action(&id, SessionAction::Abort { take_queue: false }).await.unwrap();
    wait_until(5000, || async { !rt1.get_snapshot(&id).await.unwrap().is_streaming }).await;
    rt1.request_restart(false).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), restart.cancelled()).await.unwrap();
    rt1.shutdown().await;
    drop(rt1);
    drop(store1);

    let mock2 = MockLlmTransport::from_fn(|_req, _cancel| {
        Ok(stream::iter(text_response("ok").into_iter().map(Ok)).boxed())
    });
    let (rt2, _store2) = build_runtime_on_dir(&dir, mock2.clone(), TestEnv::default_config());
    assert_eq!(rt2.resume_from_restart_checkpoint().await.unwrap(), 0);
    wait_until(5000, || async { rt2.get_snapshot(&id).await.unwrap().queue.len() == 1 }).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(mock2.recorded().is_empty(), "a stopped session must stay stopped after restart");

    // The user's next message runs, and the kept one follows it.
    rt2.send_action(&id, send_text("CONTINUE", "st2", None)).await.unwrap();
    wait_until(5000, || async { mock2.recorded().len() >= 2 }).await;
    assert!(messages_to_text(&mock2.recorded()[0]).contains("CONTINUE"));
    assert!(messages_to_text(&mock2.recorded()[1]).contains("KEPT_BY_STOP"));

    rt2.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_stop_while_paused_for_restart_cancels_the_resume() {
    let dir = std::env::temp_dir().join(format!("door-stop-paused-{}", Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("workspace")).unwrap();
    let mock = MockLlmTransport::from_fn(|req, cancel| {
        if messages_to_text(&req).contains("RUN_TOOL") {
            let call = tool_call_response(vec![("p1", "bash", json!({ "command": "sleep 0.2" }))]);
            return Ok(stream::iter(call.into_iter().map(Ok)).boxed());
        }
        Ok(async_stream_abort(cancel))
    });
    let (rt, store) = build_runtime_on_dir(&dir, mock.clone(), TestEnv::default_config());
    let restart = CancellationToken::new();
    rt.set_restart_cancel(restart.clone());
    // A second busy session holds the restart barrier open.
    let busy = start_stream_and_queue(&rt, &dir, "unused").await;
    let paused = rt
        .create_session(CreateSessionRequest {
            cwd: dir.join("workspace").display().to_string(),
            ..CreateSessionRequest::default()
        })
        .await
        .unwrap()
        .id;
    rt.send_action(&paused, send_text("RUN_TOOL", "p0", None)).await.unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    rt.request_restart(false).await.unwrap();
    wait_until(5000, || async { rt.get_snapshot(&paused).await.unwrap().paused_for_restart }).await;

    rt.send_action(&paused, SessionAction::Abort { take_queue: true }).await.unwrap();
    assert!(!rt.get_snapshot(&paused).await.unwrap().paused_for_restart);
    let ack = rt.send_action(&busy, SessionAction::Abort { take_queue: true }).await.unwrap();
    assert_eq!(ack.returned.len(), 1);
    tokio::time::timeout(Duration::from_secs(5), restart.cancelled()).await.unwrap();
    assert_eq!(store.get_kv(crate::runtime::KV_RESTART_CHECKPOINT).unwrap(), None);

    rt.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_message_sent_right_after_stop_runs() {
    let dir = std::env::temp_dir().join(format!("door-stop-send-{}", Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("workspace")).unwrap();
    let mock = MockLlmTransport::from_fn(|req, cancel| {
        if messages_to_text(&req).contains("AFTER_STOP") {
            return Ok(stream::iter(text_response("ok").into_iter().map(Ok)).boxed());
        }
        Ok(async_stream_abort(cancel))
    });
    let (rt, _store) = build_runtime_on_dir(&dir, mock.clone(), TestEnv::default_config());
    let id = start_stream_and_queue(&rt, &dir, "TAKEN_BACK").await;
    rt.send_action(&id, SessionAction::Abort { take_queue: true }).await.unwrap();
    rt.send_action(&id, send_text("AFTER_STOP", "a1", Some("followUp"))).await.unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 2 }).await;
    let sent = messages_to_text(&mock.recorded()[1]);
    assert!(sent.contains("AFTER_STOP") && !sent.contains("TAKEN_BACK"), "{sent}");

    rt.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn test_parallel_results_persist_as_they_finish_and_reach_model_in_call_order() {
    let count = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&count);
    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let events = match c.fetch_add(1, Ordering::SeqCst) {
            0 => tool_call_response(vec![
                ("slow", "bash", json!({ "command": "sleep 1.5 && echo SLOW" })),
                ("fast", "bash", json!({ "command": "echo FAST" })),
            ]),
            _ => text_response("done"),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });
    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Parallel Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("go".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let stored = |entries: &[door_proto::Entry]| -> Vec<String> {
        entries
            .iter()
            .filter_map(|e| match &e.payload {
                EntryPayload::ToolResult { tool_call_id, .. } => Some(tool_call_id.clone()),
                _ => None,
            })
            .collect()
    };
    // A page opened now sees the finished call although its neighbour still runs.
    let mid_batch = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
            let ids = stored(&snap.entries);
            if !ids.is_empty() {
                break (ids, snap.is_streaming);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(mid_batch, (vec!["fast".to_string()], true));

    wait_for_idle(&env.runtime, &summary.id, 5000).await;
    let snap = env.runtime.get_snapshot(&summary.id).await.unwrap();
    assert_eq!(stored(&snap.entries), ["fast", "slow"]);

    let sent: Vec<_> = mock.recorded()[1]
        .messages
        .iter()
        .filter_map(|m| m.tool_call_id.clone())
        .collect();
    assert_eq!(sent, ["slow", "fast"]);

    // An entry stored between two results must not tear them away from their calls.
    let mut entries = snap.entries.clone();
    let slow_at = entries
        .iter()
        .position(|e| matches!(&e.payload, EntryPayload::ToolResult { tool_call_id, .. } if tool_call_id == "slow"))
        .unwrap();
    let mut note = entries[slow_at].clone();
    note.id = door_proto::EntryId::new();
    note.payload = EntryPayload::User {
        content: vec![ContentBlock::Text { text: "between".to_string() }],
        source: None,
        skill: None,
        files: Vec::new(),
    };
    entries.insert(slow_at, note);
    for entry in &mut entries {
        entry.parent_entry_id = None;
    }
    let compiled = crate::prompt::compile_messages(&entries, None);
    let at = compiled
        .iter()
        .position(|m| m.tool_call_id.as_deref() == Some("slow"))
        .unwrap();
    assert_eq!(compiled[at + 1].tool_call_id.as_deref(), Some("fast"));
    assert_eq!(compiled[at + 2].role, LlmRole::User);
}

#[tokio::test]
async fn test_self_archive_catalog_stream_never_flashes_active_done() {
    use door_proto::SessionAttention;
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        let text = messages_to_text(&req);
        if text.contains("Session scheduled to archive") {
            return Ok(stream::iter(text_response("Done, archiving.").into_iter().map(Ok)).boxed());
        }
        Ok(stream::iter(
            tool_call_response(vec![(
                "ar1",
                "session_archive",
                json!({ "reason": "wrapped up" }),
            )])
            .into_iter()
            .map(Ok),
        )
        .boxed())
    });

    let env = TestEnv::new(
        mock,
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Self Archive".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: None,
            initial_images: Vec::new(),
        })
        .await
        .unwrap();

    let mut catalog_stream = env.runtime.subscribe_catalog().await.unwrap();
    let seen = Arc::new(Mutex::new(Vec::<(SessionLifecycle, SessionAttention, SessionStatus)>::new()));
    let seen_bg = Arc::clone(&seen);
    let sid = summary.id.clone();
    let collector = tokio::spawn(async move {
        while let Some(batch) = catalog_stream.next().await {
            if let Some(item) = batch.into_iter().find(|s| s.id == sid) {
                seen_bg
                    .lock()
                    .unwrap()
                    .push((item.lifecycle, item.attention, item.status));
            }
        }
    });

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Please archive".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "sa1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();

    wait_until(5000, || async {
        seen.lock()
            .unwrap()
            .last()
            .is_some_and(|(lc, _, _)| *lc == SessionLifecycle::Archived)
    })
    .await;

    // Give any lagging async catalog work a brief window to surface out-of-order frames.
    tokio::time::sleep(Duration::from_millis(80)).await;
    collector.abort();

    let events = seen.lock().unwrap().clone();
    assert!(!events.is_empty(), "expected catalog updates");
    assert!(
        !events.iter().any(|(lc, att, _)| *lc == SessionLifecycle::Active && *att == SessionAttention::Done),
        "self-archiving turn must not broadcast active+done: {events:?}"
    );
    assert_eq!(
        events.last(),
        Some(&(
            SessionLifecycle::Archived,
            SessionAttention::None,
            SessionStatus::Stopped,
        )),
        "final catalog snapshot must stay archived with no attention: {events:?}"
    );

    let stored = env.store.get_session(&summary.id).unwrap().unwrap();
    assert_eq!(stored.lifecycle, SessionLifecycle::Archived);
    assert_eq!(stored.attention, SessionAttention::None);
    assert_eq!(stored.attention_at, None);
    assert_eq!(stored.archive_reason.as_deref(), Some("wrapped up"));

    let listed = env.runtime.list_sessions().await.unwrap();
    let item = listed.into_iter().find(|s| s.id == summary.id).unwrap();
    assert_eq!(item.lifecycle, SessionLifecycle::Archived);
    assert_eq!(item.attention, SessionAttention::None);
    assert_eq!(item.attention_at, None);
    assert_eq!(item.status, SessionStatus::Stopped);
}


#[tokio::test]
async fn test_session_search_deferred_flag_and_end_to_end() {
    // 1. When disabled (default), session_search / session_read are not exposed at all.
    let mock_disabled = MockLlmTransport::from_fn(|_req, _cancel| {
        Ok(stream::iter(text_response("ok").into_iter().map(Ok)).boxed())
    });
    let env_disabled = TestEnv::new(
        mock_disabled.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let s_dis = env_disabled
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env_disabled.workspace.display().to_string(),
            title: Some("Disabled Test".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("hi".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    wait_for_idle(&env_disabled.runtime, &s_dis.id, 5000).await;
    let dis_reqs = mock_disabled.recorded();
    assert!(!dis_reqs[0].tools.iter().any(|t| t.name == "session_search" || t.name == "session_read"));
    let dis_sys_text: String = dis_reqs[0]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .flat_map(|m| m.content.iter())
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!dis_sys_text.contains("session_search"));
    assert!(!dis_sys_text.contains("session_read"));

    // 2. When enabled, tools start deferred, load via tool_search, and search/read past Q&A.
    let past_sid = Arc::new(std::sync::Mutex::new(String::new()));
    let past_sid_cb = Arc::clone(&past_sid);
    let step = Arc::new(AtomicUsize::new(0));
    let step_cb = Arc::clone(&step);

    let mock = MockLlmTransport::from_fn(move |_req, _cancel| {
        let n = step_cb.fetch_add(1, Ordering::SeqCst);
        let events = match n {
            0 => tool_call_response(vec![(
                "ts1",
                "tool_search",
                json!({ "names": ["session_search", "session_read"] }),
            )]),
            1 => tool_call_response(vec![(
                "ss1",
                "session_search",
                json!({ "query": "zephyr_migration" }),
            )]),
            2 => {
                let target_id = past_sid_cb.lock().unwrap().clone();
                tool_call_response(vec![(
                    "sr1",
                    "session_read",
                    json!({ "session_id": target_id, "around_seq": 1, "limit": 10 }),
                )])
            }
            _ => text_response("Found past decision."),
        };
        Ok(stream::iter(events.into_iter().map(Ok)).boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.session_search.enabled = true;
    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));

    // Seed a past archived session directly in store with Q&A + noisy tool_result.
    let mut past_rec = door_store::NewSessionRecord::new(
        env.workspace.display().to_string(),
        "magpie",
        "mock/model",
    );
    past_rec.title = "Zephyr Migration Plan".to_string();
    let past_session = env.store.create_session(past_rec).unwrap();
    *past_sid.lock().unwrap() = past_session.id.0.clone();
    env.store
        .update_session_lifecycle(&past_session.id, SessionLifecycle::Archived, Some("done"))
        .unwrap();
    env.store
        .append_entry(
            &past_session.id,
            None,
            None,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Why did we pick zephyr_migration strategy B?".to_string(),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
        )
        .unwrap();
    env.store
        .append_entry(
            &past_session.id,
            None,
            None,
            EntryPayload::ToolResult {
                tool_call_id: "t1".to_string(),
                tool_name: "bash".to_string(),
                content: vec![ContentBlock::Text {
                    text: "huge raw log with secret_tool_noise".to_string(),
                }],
                is_error: false,
                duration_ms: Some(5),
                display: None,
                details: None,
                full_output_blob: None,
            },
        )
        .unwrap();
    env.store
        .append_entry(
            &past_session.id,
            None,
            None,
            EntryPayload::Assistant {
                content: vec![
                    ContentBlock::Thinking {
                        thinking: "private_thought".to_string(),
                        signature: None,
                        redacted: false,
                        duration_ms: None,
                    },
                    ContentBlock::Text {
                        text: "Strategy B avoided downtime during zephyr_migration.".to_string(),
                    },
                ],
                provider: None,
                model: None,
                stop_reason: None,
                usage: None,
                error_message: None,
            },
        )
        .unwrap();

    let current = env
        .runtime
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: env.workspace.display().to_string(),
            title: Some("Current Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Recall zephyr_migration decision".to_string()),
            initial_images: Vec::new(),
        })
        .await
        .unwrap();
    wait_until(5000, || async { mock.recorded().len() >= 4 }).await;
    wait_for_idle(&env.runtime, &current.id, 5000).await;

    let reqs = mock.recorded();
    // Call 0: deferred (not in active tools, listed in <deferred_tools>).
    assert!(!reqs[0].tools.iter().any(|t| t.name == "session_search"));
    assert!(!reqs[0].tools.iter().any(|t| t.name == "session_read"));
    let init_sys: String = reqs[0]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .flat_map(|m| m.content.iter())
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(init_sys.contains("session_search"));
    assert!(init_sys.contains("session_read"));

    // Call 1: after tool_search, both tools are active.
    assert!(reqs[1].tools.iter().any(|t| t.name == "session_search"));
    assert!(reqs[1].tools.iter().any(|t| t.name == "session_read"));

    // Verify tool_result contents in current session branch.
    let branch = env.store.get_active_branch(&current.id).unwrap();
    let search_out = branch
        .iter()
        .find_map(|e| match &e.payload {
            EntryPayload::ToolResult {
                tool_name, content, ..
            } if tool_name == "session_search" => content.iter().find_map(|b| match b {
                ContentBlock::Text { text } => Some(text.clone()),
                _ => None,
            }),
            _ => None,
        })
        .expect("session_search result");
    assert!(search_out.contains(past_session.id.as_str()));
    assert!(search_out.contains("Zephyr Migration Plan"));
    assert!(search_out.contains("[title match]"));
    assert!(!search_out.contains(current.id.as_str()));

    let read_out = branch
        .iter()
        .find_map(|e| match &e.payload {
            EntryPayload::ToolResult {
                tool_name, content, ..
            } if tool_name == "session_read" => content.iter().find_map(|b| match b {
                ContentBlock::Text { text } => Some(text.clone()),
                _ => None,
            }),
            _ => None,
        })
        .expect("session_read result");
    assert!(read_out.contains("Strategy B avoided downtime"));
    assert!(!read_out.contains("secret_tool_noise"));
    assert!(!read_out.contains("private_thought"));
}
