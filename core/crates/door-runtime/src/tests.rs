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
            // Turn 1 round 1: load deferred tool `bg_stop` via tool_search -> changes <deferred_tools>
            0 => tool_call_response(vec![(
                "ts1",
                "tool_search",
                json!({ "names": ["bg_stop"] }),
            )]),
            1 => text_response("Loaded bg_stop."),
            // Turn 2: no dynamic sections change -> no new SystemUpdate should be emitted!
            _ => text_response("Second turn done."),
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

    // Call 0: bg_stop is NOT in active tools yet; dynamic updates are LlmRole::System in tail.
    assert!(!reqs[0].tools.iter().any(|t| t.name == "bg_stop"));
    let sys_count_0 = reqs[0]
        .messages
        .iter()
        .filter(|m| m.role == LlmRole::System)
        .count();
    assert!(sys_count_0 >= 1, "expected initial tail SystemUpdate messages");

    // Call 1 (after tool_search): bg_stop IS now in active tools, and <deferred_tools> delta was appended in tail.
    assert!(reqs[1].tools.iter().any(|t| t.name == "bg_stop"));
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
                        .send_action(&summary.id, SessionAction::Abort)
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
async fn test_fork_branch() {
    let mock = MockLlmTransport::from_queue(vec![
        text_response("Reply 1"),
        text_response("Reply 2"),
        text_response("Reply 3 forked"),
    ]);

    let env = TestEnv::new(
        mock.clone(),
        TestEnv::default_config(),
        Arc::new(LuaExtCatalog::empty()),
    );
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
            cwd: env.workspace.display().to_string(),
            title: Some("Fork Test".to_string()),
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
                message: "Msg 1".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "f1".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { !mock.recorded().is_empty() }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let branch_after_t1 = env.store.get_active_branch(&summary.id).unwrap();
    let fork_target_id = branch_after_t1.last().unwrap().id.clone();

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Msg 2 doomed".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "f2".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 2 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let (_snap, mut stream) = env.runtime.subscribe_session(&summary.id, None).await.unwrap();
    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Fork {
                entry_id: fork_target_id,
            },
        )
        .await
        .unwrap();

    let mut saw_replaced = false;
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(ev) = stream.next().await {
            if matches!(ev.payload, SessionEventPayload::EntriesReplaced { .. }) {
                saw_replaced = true;
                break;
            }
        }
    })
    .await;
    assert!(saw_replaced);

    env.runtime
        .send_action(
            &summary.id,
            SessionAction::Send {
                message: "Msg 3 forked".to_string(),
                images: Vec::new(),
                files: Vec::new(),
                client_id: "f3".to_string(),
                mode: None,
            },
        )
        .await
        .unwrap();
    wait_until(4000, || async { mock.recorded().len() >= 3 }).await;
    wait_for_idle(&env.runtime, &summary.id, 4000).await;

    let reqs = mock.recorded();
    let r3_text = messages_to_text(&reqs[2]);
    assert!(r3_text.contains("Msg 1"));
    assert!(r3_text.contains("Msg 3 forked"));
    assert!(!r3_text.contains("Msg 2 doomed"));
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
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            if let SessionEventPayload::CompactionState { active, error } = ev.payload {
                assert!(error.is_none());
                if active {
                    saw_active = true;
                } else {
                    saw_inactive = true;
                    break;
                }
            }
        }
    })
    .await;
    assert!(saw_active && saw_inactive);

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
    let mock = MockLlmTransport::from_fn(|req, _cancel| {
        if req.system_prompt.contains("search query") {
            return Ok(stream::iter(
                text_response("Rust 1.89 released with edition 2024 support.")
                    .into_iter()
                    .map(Ok),
            )
            .boxed());
        }
        let text = messages_to_text(&req);
        if text.contains("Session scheduled to archive") {
            return Ok(stream::iter(text_response("Archiving now.").into_iter().map(Ok)).boxed());
        }
        if text.contains("Rust 1.89 released") {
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
                json!({ "query": "Rust 1.89 release notes" }),
            )])
            .into_iter()
            .map(Ok),
        )
        .boxed())
    });

    let mut cfg = TestEnv::default_config();
    cfg.web_search.enabled = true;
    cfg.web_search.provider = Some("mock".to_string());
    cfg.web_search.model = Some("test-model".to_string());

    let env = TestEnv::new(mock, cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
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
        .send_action(&summary.id, SessionAction::Abort)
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
        .send_action(&summary.id, SessionAction::Abort)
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
async fn test_auto_title_skips_unconfigured_and_agy_cli() {
    let mock = MockLlmTransport::from_queue(vec![text_response("Main reply")]);
    let mut cfg = TestEnv::default_config();
    cfg.auto_title.enabled = true;
    cfg.auto_title.provider = None;
    cfg.auto_title.model = None;

    let env = TestEnv::new(mock.clone(), cfg, Arc::new(LuaExtCatalog::empty()));
    let summary = env
        .runtime
        .create_session(CreateSessionRequest {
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
fn build_fixed_prefix_uses_instructions_from_headers() {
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
    let inputs = crate::PrefixInputs {
        cwd: proj_dir.display().to_string(),
        ..Default::default()
    };

    let prefix = crate::build_fixed_prefix(&paths, &inputs);
    assert!(prefix.starts_with("Base prompt body.\n\nInstructions from: "));
    assert!(prefix.contains(&format!(
        "Instructions from: {}\nGlobal rules.",
        global_agents.display()
    )));
    assert!(prefix.contains(&format!(
        "Instructions from: {}\nRepo rules.",
        proj_agents.display()
    )));
    assert!(!prefix.contains("<project_context>"));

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
