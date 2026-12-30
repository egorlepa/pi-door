use crate::{
    DoorServerState, KV_VAPID_PRIVATE_PEM, KV_VAPID_PUBLIC_KEY, PushService, UiAssets,
    build_router, collect_attention_transitions, serve, should_run_attention_watcher,
    spawn_attention_watcher,
};
use async_trait::async_trait;
use axum::Router;
use axum::body::Body;
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG, IF_NONE_MATCH,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::routing::post;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use door_proto::{
    ActionAck, BlobHash, ContentBlock, CreateSessionRequest, DefaultModelRef, DoorError,
    DoorResult, DraftModelOption, DraftModelsResponse, Entry, EntryId, EntryPayload,
    FileContentResponse, FileSearchResponse, FileSearchResult, FileTreeEntry, FileTreeResponse,
    FileWatchEvent, FolderEntry, FolderListing, FolderSearchResponse, GitChangedFile,
    GitDiffResponse, GitStatusResponse, ModelRef, NodeId, NodePort, PushPayload, PushSubscription,
    PushSubscriptionKeys, RawFileData, RestartStatus, ScopePreset, ScopesResponse, ServerConfig, SessionAction,
    SessionAttention, SessionEvent, SessionEventPayload, SessionId, SessionLifecycle, SessionMeta,
    SessionSnapshot, SessionStats, SessionStatus, SessionSummary, StreamDelta, TokenUsage,
};
use door_store::DoorStore;
use futures::stream::{self, BoxStream, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

// Valid P-256 uncompressed public key (65 bytes, 0x04 prefix) and 16-byte auth secret from RFC 8291 test vectors.
const TEST_P256DH: &str =
    "BH1HTeKM7-NwaLGHEqxeu2IamQaVVLkcsFHPIHmsCnqxcBHPQBprF41bEMOr3O1hUQ2jU1opNEm1F_lZV_sxMP8";
const TEST_AUTH: &str = "sBXU5_tIYz-5w7G2B25BEw";

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("door-server-test-{label}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sample_model() -> ModelRef {
    ModelRef {
        provider: "magpie".to_string(),
        id: "test-model".to_string(),
        name: Some("Test Model".to_string()),
        reasoning: Some(true),
        context_window: Some(200_000),
        max_tokens: Some(8_192),
    }
}

fn sample_session_summary(id: &str, title: &str) -> SessionSummary {
    SessionSummary {
        id: SessionId(id.to_string()),
        node_id: NodeId("node-test".to_string()),
        parent_session_id: None,
        parent_node_id: None,
        cwd: "/workspace/demo".to_string(),
        title: title.to_string(),
        status: SessionStatus::Idle,
        lifecycle: SessionLifecycle::Active,
        archive_reason: None,
        attention: SessionAttention::None,
        attention_at: None,
        active_work: false,
        paused_for_restart: false,
        scope_label: Some("personal".to_string()),
        scope_root: Some("/workspace".to_string()),
        model: sample_model(),
        thinking_level: "high".to_string(),
        last_seq: 3,
        last_seen_seq: 3,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_100,
        subagents: Vec::new(),
        node_offline: false,
    }
}

fn sample_snapshot(summary: &SessionSummary) -> SessionSnapshot {
    SessionSnapshot {
        meta: SessionMeta {
            id: summary.id.clone(),
            node_id: summary.node_id.clone(),
            cwd: summary.cwd.clone(),
            title: summary.title.clone(),
            lifecycle: summary.lifecycle,
            archive_reason: summary.archive_reason.clone(),
            scope_label: summary.scope_label.clone(),
            scope_root: summary.scope_root.clone(),
            parent_session_id: summary.parent_session_id.clone(),
        },
        status: summary.status,
        model: summary.model.clone(),
        thinking_level: summary.thinking_level.clone(),
        thinking_levels: vec!["off".to_string(), "low".to_string(), "high".to_string()],
        is_streaming: false,
        is_compacting: false,
        paused_for_restart: false,
        last_seq: summary.last_seq,
        entries: Vec::new(),
        models: vec![summary.model.clone()],
        queue: Vec::new(),
        statuses: Vec::new(),
        widgets: Vec::new(),
        subagents: Vec::new(),
        background_tasks: Vec::new(),
        skills: Vec::new(),
        mcp_servers: Vec::new(),
        stats: SessionStats {
            user_messages: 1,
            assistant_messages: 1,
            tool_calls: 0,
            tool_results: 0,
            total_messages: 2,
            tokens: TokenUsage::default(),
            last_turn_usage: None,
            cost: 0.0,
            context_usage: None,
        },
        active_dialog: None,
    }
}

struct MockNode {
    node_id: NodeId,
    sessions: Mutex<HashMap<SessionId, SessionSummary>>,
    blobs: Mutex<HashMap<String, (Vec<u8>, String)>>,
    seen_calls: Mutex<Vec<SessionId>>,
    last_from_seq: Mutex<Option<Option<u64>>>,
    last_files_tree_hidden: Mutex<Option<bool>>,
    catalog_tx: broadcast::Sender<Vec<SessionSummary>>,
    live_session_events: Mutex<Vec<SessionEvent>>,
    file_watch_events: Mutex<Vec<FileWatchEvent>>,
    watched_dirs: Mutex<Vec<String>>,
    draining: Mutex<(bool, bool)>,
}

impl MockNode {
    fn new() -> Arc<Self> {
        let (catalog_tx, _) = broadcast::channel(32);
        let mut sessions = HashMap::new();
        let s1 = sample_session_summary("sess-1", "Alpha Session");
        sessions.insert(s1.id.clone(), s1);

        let mut blobs = HashMap::new();
        let blob_hash = "a".repeat(64);
        blobs.insert(blob_hash, (b"png-bytes".to_vec(), "image/png".to_string()));

        Arc::new(Self {
            node_id: NodeId("node-test".to_string()),
            sessions: Mutex::new(sessions),
            blobs: Mutex::new(blobs),
            seen_calls: Mutex::new(Vec::new()),
            last_from_seq: Mutex::new(None),
            last_files_tree_hidden: Mutex::new(None),
            catalog_tx,
            live_session_events: Mutex::new(Vec::new()),
            file_watch_events: Mutex::new(Vec::new()),
            watched_dirs: Mutex::new(Vec::new()),
            draining: Mutex::new((false, false)),
        })
    }
}

#[async_trait]
impl NodePort for MockNode {
    fn node_id(&self) -> &NodeId {
        &self.node_id
    }

    async fn list_sessions(&self) -> DoorResult<Vec<SessionSummary>> {
        let guard = self.sessions.lock().unwrap();
        let mut list: Vec<_> = guard.values().cloned().collect();
        list.sort_by(|a, b| a.id.as_str().cmp(b.id.as_str()));
        Ok(list)
    }

    async fn create_session(&self, req: CreateSessionRequest) -> DoorResult<SessionSummary> {
        if req.cwd.trim().is_empty() {
            return Err(DoorError::InvalidArgument("cwd is required".to_string()));
        }
        let id = "sess-created";
        let mut summary = sample_session_summary(id, req.title.as_deref().unwrap_or("New Session"));
        summary.cwd = req.cwd;
        self.sessions
            .lock()
            .unwrap()
            .insert(summary.id.clone(), summary.clone());
        Ok(summary)
    }

    async fn get_snapshot(&self, session_id: &SessionId) -> DoorResult<SessionSnapshot> {
        let guard = self.sessions.lock().unwrap();
        let summary = guard
            .get(session_id)
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        Ok(sample_snapshot(summary))
    }

    async fn subscribe_session(
        &self,
        session_id: &SessionId,
        from_seq: Option<u64>,
    ) -> DoorResult<(SessionSnapshot, BoxStream<'static, SessionEvent>)> {
        *self.last_from_seq.lock().unwrap() = Some(from_seq);
        let snapshot = self.get_snapshot(session_id).await?;
        let events = self.live_session_events.lock().unwrap().clone();
        Ok((snapshot, stream::iter(events).boxed()))
    }

    async fn subscribe_catalog(&self) -> DoorResult<BoxStream<'static, Vec<SessionSummary>>> {
        let rx = self.catalog_tx.subscribe();
        let stream = BroadcastStream::new(rx).filter_map(|res| async move { res.ok() });
        Ok(stream.boxed())
    }

    async fn send_action(
        &self,
        session_id: &SessionId,
        action: SessionAction,
    ) -> DoorResult<ActionAck> {
        if !self.sessions.lock().unwrap().contains_key(session_id) {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        }
        let client_id = match action {
            SessionAction::Send { client_id, .. } => Some(client_id),
            _ => None,
        };
        Ok(ActionAck {
            ok: true,
            client_id,
            ..ActionAck::ok(None)
        })
    }

    async fn mark_seen(&self, session_id: &SessionId) -> DoorResult<()> {
        if !self.sessions.lock().unwrap().contains_key(session_id) {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        }
        self.seen_calls.lock().unwrap().push(session_id.clone());
        Ok(())
    }

    async fn archive_session(
        &self,
        session_id: &SessionId,
        reason: Option<String>,
        force: bool,
    ) -> DoorResult<SessionSummary> {
        let mut guard = self.sessions.lock().unwrap();
        let summary = guard
            .get_mut(session_id)
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        if summary.active_work && !force {
            return Err(DoorError::ActiveWork(
                "session has active work; pass force=true".to_string(),
            ));
        }
        summary.lifecycle = SessionLifecycle::Archived;
        summary.archive_reason = reason;
        Ok(summary.clone())
    }

    async fn reopen_session(&self, session_id: &SessionId) -> DoorResult<SessionSummary> {
        let mut guard = self.sessions.lock().unwrap();
        let summary = guard
            .get_mut(session_id)
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        summary.lifecycle = SessionLifecycle::Active;
        summary.archive_reason = None;
        Ok(summary.clone())
    }

    async fn get_scopes(&self) -> DoorResult<ScopesResponse> {
        let preset = ScopePreset {
            id: "personal".to_string(),
            path: "/workspace".to_string(),
            label: "Personal".to_string(),
            is_general: Some(false),
        };
        Ok(ScopesResponse {
            home: "/home/tester".to_string(),
            presets: vec![preset.clone()],
            scopes: vec![preset],
        })
    }

    async fn get_models(&self) -> DoorResult<DraftModelsResponse> {
        Ok(DraftModelsResponse {
            models: vec![DraftModelOption {
                model: sample_model(),
                thinking_levels: vec!["off".to_string(), "high".to_string()],
                default_thinking_level: Some("high".to_string()),
            }],
            default_model: Some(DefaultModelRef {
                provider: "magpie".to_string(),
                id: "test-model".to_string(),
            }),
            default_thinking_level: "high".to_string(),
        })
    }

    async fn list_folders(&self, path: Option<&str>) -> DoorResult<FolderListing> {
        let dir = path.unwrap_or("/home/tester").to_string();
        Ok(FolderListing {
            path: dir.clone(),
            ancestors: vec![FolderEntry {
                name: "/".to_string(),
                path: "/".to_string(),
                is_git: None,
                scope_label: None,
            }],
            directories: vec![FolderEntry {
                name: "demo".to_string(),
                path: format!("{dir}/demo"),
                is_git: Some(true),
                scope_label: Some("Personal".to_string()),
            }],
            truncated: false,
        })
    }

    async fn search_folders(&self, query: &str) -> DoorResult<FolderSearchResponse> {
        Ok(FolderSearchResponse {
            query: query.to_string(),
            directories: vec![FolderEntry {
                name: "pi-door".to_string(),
                path: "/workspace/pi-door".to_string(),
                is_git: Some(true),
                scope_label: None,
            }],
            truncated: false,
        })
    }

    async fn files_tree(&self, dir: &str, include_hidden: bool) -> DoorResult<FileTreeResponse> {
        *self.last_files_tree_hidden.lock().unwrap() = Some(include_hidden);
        if dir == "/forbidden" {
            return Err(DoorError::PermissionDenied("outside workspace".to_string()));
        }
        Ok(FileTreeResponse {
            path: dir.to_string(),
            entries: vec![FileTreeEntry {
                name: "Cargo.toml".to_string(),
                path: format!("{dir}/Cargo.toml"),
                kind: "file".to_string(),
                is_symlink: None,
                broken: None,
            }],
            truncated: false,
            total_count: 1,
        })
    }

    async fn files_search(&self, root: &str, query: &str) -> DoorResult<FileSearchResponse> {
        Ok(FileSearchResponse {
            root: root.to_string(),
            query: query.to_string(),
            results: vec![FileSearchResult {
                name: "lib.rs".to_string(),
                path: format!("{root}/src/lib.rs"),
                relative_path: "src/lib.rs".to_string(),
                kind: "file".to_string(),
            }],
            truncated: false,
        })
    }

    async fn files_content(
        &self,
        path: &str,
        _base_dir: Option<&str>,
    ) -> DoorResult<FileContentResponse> {
        Ok(FileContentResponse::Text {
            path: path.to_string(),
            name: "lib.rs".to_string(),
            size: 12,
            mtime_ms: 1_700_000_000_000,
            content: "fn main() {}".to_string(),
            truncated: false,
            line_count: 1,
            max_bytes: 512 * 1024,
        })
    }

    async fn files_raw(&self, path: &str, _base_dir: Option<&str>) -> DoorResult<RawFileData> {
        if path.ends_with(".svg") {
            return Ok(RawFileData {
                bytes: b"<svg></svg>".to_vec(),
                mime_type: "image/svg+xml".to_string(),
                filename: "diagram.svg".to_string(),
            });
        }
        Ok(RawFileData {
            bytes: vec![0x89, 0x50, 0x4E, 0x47],
            mime_type: "image/png".to_string(),
            filename: "logo.png".to_string(),
        })
    }

    async fn files_watch(&self, dir: &str) -> DoorResult<BoxStream<'static, FileWatchEvent>> {
        self.watched_dirs.lock().unwrap().push(dir.to_string());
        let events: Vec<_> = self
            .file_watch_events
            .lock()
            .unwrap()
            .iter()
            .filter(|ev| ev.dir == dir)
            .cloned()
            .collect();
        Ok(stream::iter(events).boxed())
    }

    async fn git_status(&self, dir: &str) -> DoorResult<GitStatusResponse> {
        Ok(GitStatusResponse {
            is_repo: true,
            repo_root: Some(dir.to_string()),
            git_dir: Some(format!("{dir}/.git")),
            branch: Some("main".to_string()),
            detached: Some(false),
            ahead: Some(1),
            behind: Some(0),
            files: vec![GitChangedFile {
                path: "src/lib.rs".to_string(),
                abs_path: format!("{dir}/src/lib.rs"),
                status: "modified".to_string(),
                xy: " M".to_string(),
                old_path: None,
                staged: false,
                unstaged: true,
                untracked: false,
            }],
            truncated: None,
            total_count: 1,
        })
    }

    async fn git_diff(&self, dir: &str, file_path: &str) -> DoorResult<GitDiffResponse> {
        Ok(GitDiffResponse {
            path: file_path.to_string(),
            abs_path: format!("{dir}/{file_path}"),
            repo_root: dir.to_string(),
            status: "modified".to_string(),
            old_path: None,
            binary: false,
            empty: false,
            diff: "@@ -1 +1 @@\n-old\n+new\n".to_string(),
            truncated: false,
            max_bytes: 512 * 1024,
            additions: 1,
            deletions: 1,
        })
    }

    async fn read_blob(&self, hash: &BlobHash) -> DoorResult<(Vec<u8>, String)> {
        self.blobs
            .lock()
            .unwrap()
            .get(hash.as_str())
            .cloned()
            .ok_or_else(|| DoorError::NotFound(format!("blob {hash}")))
    }

    async fn search_entries(&self, query: &str, limit: usize) -> DoorResult<Vec<Entry>> {
        if query.trim().is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        Ok(vec![Entry {
            id: EntryId("entry-1".to_string()),
            session_id: SessionId("sess-1".to_string()),
            seq: 1,
            parent_entry_id: None,
            msg_id: None,
            payload: EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: format!("matched {query}"),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
            created_at: 1_700_000_000_000,
        }])
    }

    async fn restart_status(&self) -> DoorResult<RestartStatus> {
        let (draining, _) = *self.draining.lock().unwrap();
        Ok(RestartStatus {
            pid: std::process::id(),
            draining,
            ready: draining,
            requested_at: draining.then_some(12345),
            paused_sessions: 0,
            blockers: Vec::new(),
        })
    }

    async fn request_restart(&self, kill_bg: bool) -> DoorResult<RestartStatus> {
        *self.draining.lock().unwrap() = (true, kill_bg);
        self.restart_status().await
    }

    async fn cancel_restart(&self) -> DoorResult<RestartStatus> {
        *self.draining.lock().unwrap() = (false, false);
        self.restart_status().await
    }
}

fn make_test_state(
    node: Arc<MockNode>,
    ui_dist_dir: Option<PathBuf>,
) -> (DoorServerState, TempDirGuard) {
    let tmp = temp_dir("store");
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();
    let config = ServerConfig {
        ui_dist_dir: ui_dist_dir.clone(),
        ..ServerConfig::default()
    };
    let push = Arc::new(PushService::new(store.clone(), config.vapid_subject.clone()).unwrap());
    let assets = Arc::new(UiAssets::new(ui_dist_dir));
    let federation = crate::FederationManager::standalone(node.clone(), store.clone());
    let state = DoorServerState {
        node,
        store,
        push,
        assets,
        config,
        ui: door_proto::UiConfig::default(),
        federation,
    };
    (state, TempDirGuard(tmp))
}

async fn read_json(resp: axum::response::Response) -> Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn read_text(resp: axum::response::Response) -> String {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[tokio::test]
async fn health_and_security_headers() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node, None);
    let app = build_router(state);

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    let body = read_json(resp).await;
    assert_eq!(body, json!({ "ok": true, "nodeId": "node-test" }));
}

#[tokio::test]
async fn ui_config_returns_sanitized_composer_actions() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/ui/config")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await, json!({ "composerActions": [] }));

    let (state, _guard2) = make_test_state(node, None);
    let state = state.with_ui_config(door_proto::UiConfig {
        composer_actions: vec![
            door_proto::ComposerActionConfig {
                label: " Checkpoint ".to_string(),
                command: " /checkpoint ".to_string(),
                icon: Some(" checkpoint ".to_string()),
                title: Some("  ".to_string()),
            },
            door_proto::ComposerActionConfig {
                label: "   ".to_string(),
                command: "/skip".to_string(),
                icon: None,
                title: None,
            },
            door_proto::ComposerActionConfig {
                label: "Die".to_string(),
                command: "/die".to_string(),
                icon: Some("die".to_string()),
                title: Some("Close out session".to_string()),
            },
        ],
    });
    let app = build_router(state);
    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/ui/config")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        read_json(resp).await,
        json!({
            "composerActions": [
                { "label": "Checkpoint", "command": "/checkpoint", "icon": "checkpoint" },
                { "label": "Die", "command": "/die", "icon": "die", "title": "Close out session" }
            ]
        })
    );
}

#[tokio::test]
async fn sessions_crud_lifecycle_and_actions() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    // List sessions
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/sessions")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let list_json = read_json(resp).await;
    assert_eq!(list_json["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(list_json["sessions"][0]["id"], "sess-1");

    // Create session -> 201
    let create_body = json!({
        "cwd": "/workspace/new-proj",
        "title": "Created Session"
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(create_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let created = read_json(resp).await;
    assert_eq!(created["session"]["id"], "sess-created");
    assert_eq!(created["session"]["title"], "Created Session");

    // Snapshot
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/sessions/sess-1/snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let snap = read_json(resp).await;
    assert_eq!(snap["meta"]["id"], "sess-1");
    assert_eq!(snap["lastSeq"], 3);

    // Action
    let action_body = json!({
        "type": "send",
        "message": "hello",
        "clientId": "cli-42"
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/action")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(action_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let ack = read_json(resp).await;
    assert_eq!(ack["ok"], true);
    assert_eq!(ack["clientId"], "cli-42");

    // Seen
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/seen")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await, json!({ "ok": true }));
    assert_eq!(
        node.seen_calls.lock().unwrap().as_slice(),
        &[SessionId("sess-1".to_string())]
    );

    // Archive with JSON body
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/archive")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "reason": "done", "force": false }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let archived = read_json(resp).await;
    assert_eq!(archived["session"]["lifecycle"], "archived");
    assert_eq!(archived["session"]["archiveReason"], "done");

    // Reopen
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/reopen")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let reopened = read_json(resp).await;
    assert_eq!(reopened["session"]["lifecycle"], "active");

    // Archive with empty body also succeeds
    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/archive")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["session"]["lifecycle"], "archived");
}

#[tokio::test]
async fn sse_session_events_emits_snapshot_then_live_events() {
    let node = MockNode::new();
    node.live_session_events.lock().unwrap().push(SessionEvent {
        session_id: SessionId("sess-1".to_string()),
        seq: 4,
        ts: 1_700_000_000_500,
        payload: SessionEventPayload::ContentDelta {
            entry_id: EntryId("e-4".to_string()),
            block_index: 0,
            delta: StreamDelta::Text {
                text: "chunk-1".to_string(),
            },
        },
    });

    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/sessions/sess-1/events?fromSeq=3")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/event-stream")
    );
    assert_eq!(
        resp.headers()
            .get("x-accel-buffering")
            .and_then(|v| v.to_str().ok()),
        Some("no")
    );
    assert_eq!(*node.last_from_seq.lock().unwrap(), Some(Some(3)));

    let body = read_text(resp).await;
    assert!(body.contains("event: snapshot\n"), "body was: {body}");
    assert!(body.contains("\"lastSeq\":3"), "body was: {body}");
    assert!(body.contains("event: session\n"), "body was: {body}");
    assert!(body.contains("\"chunk-1\""), "body was: {body}");
}

#[tokio::test]
async fn sse_catalog_events_emits_initial_and_updates() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/sessions/events")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("x-accel-buffering")
            .and_then(|v| v.to_str().ok()),
        Some("no")
    );

    // Send a live update and read the first two SSE frames from the body stream.
    let updated = vec![sample_session_summary("sess-2", "Live Update")];
    let _ = node.catalog_tx.send(updated);

    let mut stream = resp.into_body().into_data_stream();
    let mut collected = String::new();
    for _ in 0..4 {
        let next = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("timed out waiting for catalog SSE frame");
        if let Some(Ok(data)) = next {
            collected.push_str(&String::from_utf8_lossy(&data));
            if collected.contains("sess-1") && collected.contains("sess-2") {
                break;
            }
        }
    }

    assert!(collected.contains("event: catalog\n"), "got: {collected}");
    assert!(collected.contains("sess-1"), "got: {collected}");
    assert!(collected.contains("sess-2"), "got: {collected}");
}

#[tokio::test]
async fn workspace_files_git_folders_scopes_models_search_and_blobs() {
    let node = MockNode::new();
    node.file_watch_events.lock().unwrap().push(FileWatchEvent {
        dir: "/workspace".to_string(),
        filename: Some("main.rs".to_string()),
        kind: "modify".to_string(),
    });
    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    // Scopes
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/scopes").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["home"], "/home/tester");

    // Models
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/models").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["defaultThinkingLevel"], "high");

    // Folders list
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/folders?path=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let listing = read_json(resp).await;
    assert_eq!(listing["path"], "/workspace");
    assert_eq!(listing["directories"][0]["name"], "demo");

    // Folders search
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/folders?query=door")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let search = read_json(resp).await;
    assert_eq!(search["query"], "door");
    assert_eq!(search["directories"][0]["name"], "pi-door");

    // Files tree
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/tree?dir=/workspace&hidden=true")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(*node.last_files_tree_hidden.lock().unwrap(), Some(true));
    assert_eq!(read_json(resp).await["totalCount"], 1);

    // Files search
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/search?root=/workspace&q=lib")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["results"][0]["name"], "lib.rs");

    // Files content
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/content?path=src/lib.rs&baseDir=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let content = read_json(resp).await;
    assert_eq!(content["kind"], "text");
    assert_eq!(content["content"], "fn main() {}");

    // Files raw (PNG gets unconditional strict CSP sandbox)
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/raw?path=logo.png&baseDir=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        resp.headers()
            .get(CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(bytes.as_ref(), &[0x89, 0x50, 0x4E, 0x47]);

    // Files raw (SVG also gets unconditional strict CSP sandbox)
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/raw?path=diagram.svg&baseDir=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );

    // Files watch SSE
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/watch?dir=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let watch_body = read_text(resp).await;
    assert!(watch_body.contains("main.rs"), "body was: {watch_body}");

    // Git status
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/git/status?dir=/workspace")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["branch"], "main");

    // Git diff
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/git/diff?dir=/workspace&path=src/lib.rs")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["additions"], 1);

    // Search entries
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/search?q=hello&limit=10")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let search_entries = read_json(resp).await;
    assert_eq!(search_entries["entries"].as_array().unwrap().len(), 1);

    // Blobs (with immutable Cache-Control and ETag / 304)
    let sha = "a".repeat(64);
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/blobs/{sha}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert!(
        resp.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .contains("immutable")
    );
    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_string();
    let blob_bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(blob_bytes.as_ref(), b"png-bytes");

    let resp_304 = app
        .oneshot(
            Request::builder()
                .uri(format!("/api/blobs/{sha}"))
                .header(IF_NONE_MATCH, etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_304.status(), StatusCode::NOT_MODIFIED);
}

#[tokio::test]
async fn push_vapid_persistence_and_subscribe_unsubscribe_routes() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node, None);

    // VAPID keypair persisted in DoorStore kv_state
    let persisted_pem = state.store.get_kv(KV_VAPID_PRIVATE_PEM).unwrap().unwrap();
    let persisted_pub = state.store.get_kv(KV_VAPID_PUBLIC_KEY).unwrap().unwrap();
    assert!(persisted_pem.contains("BEGIN EC PRIVATE KEY"));
    assert_eq!(persisted_pub, state.push.public_key());

    // Decoding public key yields a 65-byte uncompressed P-256 point
    let raw_pub = B64_URL.decode(&persisted_pub).unwrap();
    assert_eq!(raw_pub.len(), 65);
    assert_eq!(raw_pub[0], 0x04);

    // Re-instantiating PushService against the same store loads the exact same keypair
    let second = PushService::new(state.store.clone(), "https://example.com").unwrap();
    assert_eq!(second.public_key(), persisted_pub);

    let app = build_router(state.clone());

    // GET /api/push/vapid-key
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/push/vapid-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["publicKey"], persisted_pub);

    // POST /api/push/subscribe
    let sub = json!({
        "endpoint": "https://push.example.com/sub/abc123",
        "keys": {
            "p256dh": TEST_P256DH,
            "auth": TEST_AUTH
        }
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/push/subscribe")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(sub.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await, json!({ "ok": true }));
    assert_eq!(state.store.list_push_subscriptions_async().await.unwrap().len(), 1);

    // Invalid endpoint (non-https) rejected with 400
    let bad_sub = json!({
        "endpoint": "http://127.0.0.1:9999/sub",
        "keys": {
            "p256dh": TEST_P256DH,
            "auth": TEST_AUTH
        }
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/push/subscribe")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(bad_sub.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // POST /api/push/unsubscribe
    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/push/unsubscribe")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "endpoint": "https://push.example.com/sub/abc123" }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await, json!({ "ok": true }));
    assert!(state.store.list_push_subscriptions_async().await.unwrap().is_empty());
}

#[tokio::test]
async fn push_delivery_encrypts_and_removes_404_410_subscriptions() {
    let tmp = temp_dir("push-delivery");
    let _guard = TempDirGuard(tmp.clone());
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();
    let push = PushService::new_for_test(store.clone(), "https://github.com/egorlepa/pi-door").unwrap();

    struct CapturedPushRequest {
        encoding: String,
        auth: String,
        ttl: String,
        body_len: usize,
    }

    #[derive(Clone, Default)]
    struct Captured {
        requests: Arc<Mutex<Vec<CapturedPushRequest>>>,
    }
    let captured = Captured::default();
    let cap_ok = captured.clone();

    let mock_push_app = Router::new()
        .route(
            "/ok",
            post(move |headers: HeaderMap, body: axum::body::Bytes| {
                let cap = cap_ok.clone();
                async move {
                    let encoding = headers
                        .get("content-encoding")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string();
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string();
                    let ttl = headers
                        .get("ttl")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string();
                    cap.requests.lock().unwrap().push(CapturedPushRequest {
                        encoding,
                        auth,
                        ttl,
                        body_len: body.len(),
                    });
                    StatusCode::CREATED
                }
            }),
        )
        .route("/gone", post(|| async { StatusCode::GONE }))
        .route("/missing", post(|| async { StatusCode::NOT_FOUND }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_push_app).await;
    });

    for path in ["/ok", "/gone", "/missing"] {
        push.subscribe(PushSubscription {
            endpoint: format!("http://{addr}{path}"),
            keys: PushSubscriptionKeys {
                p256dh: TEST_P256DH.to_string(),
                auth: TEST_AUTH.to_string(),
            },
        })
        .await
        .unwrap();
    }
    assert_eq!(store.list_push_subscriptions_async().await.unwrap().len(), 3);

    let report = push
        .send_notification(&PushPayload {
            title: "Build Done".to_string(),
            body: "Session finished".to_string(),
            url: "/s/sess-1".to_string(),
            tag: "door-session-sess-1".to_string(),
            session_id: "sess-1".to_string(),
            kind: "done".to_string(),
        })
        .await
        .unwrap();

    assert_eq!(report.attempted, 3);
    assert_eq!(report.delivered, 1);
    assert_eq!(report.removed_stale, 2);
    assert_eq!(report.failed, 0);

    // 410 and 404 endpoints must have been deleted; only /ok remains.
    let remaining = store.list_push_subscriptions_async().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert!(remaining[0].endpoint.ends_with("/ok"));

    // Verify encrypted request headers and ciphertext.
    let reqs = captured.requests.lock().unwrap();
    assert_eq!(reqs.len(), 1);
    let captured_req = &reqs[0];
    assert_eq!(captured_req.encoding, "aes128gcm");
    assert!(
        captured_req.auth.starts_with("vapid t="),
        "auth header was: {}",
        captured_req.auth
    );
    assert!(captured_req.auth.contains(&format!("k={}", push.public_key())));
    assert_eq!(captured_req.ttl, "300");
    assert!(captured_req.body_len > 64);

    server_task.abort();
}

#[tokio::test]
async fn attention_transitions_and_background_watcher() {
    let mut prev = HashMap::new();
    let mut s1 = sample_session_summary("sess-1", "Main Task");
    let mut archived = sample_session_summary("sess-2", "Archived Task");
    archived.lifecycle = SessionLifecycle::Archived;
    archived.attention = SessionAttention::Done;
    let mut subagent = sample_session_summary("sess-3", "Subagent");
    subagent.parent_session_id = Some(SessionId("sess-1".to_string()));
    subagent.attention = SessionAttention::Done;

    // Initial seed: s1 is None -> no notifications; archived and subagent ignored.
    let p0 = collect_attention_transitions(&mut prev, &[s1.clone(), archived, subagent]);
    assert!(p0.is_empty());

    // Transition None -> Done emits 1 notification.
    s1.attention = SessionAttention::Done;
    let p1 = collect_attention_transitions(&mut prev, &[s1.clone()]);
    assert_eq!(p1.len(), 1);
    assert_eq!(p1[0].kind, "done");
    assert_eq!(p1[0].url, "/s/sess-1");

    // Repeated Done does NOT re-emit.
    let p2 = collect_attention_transitions(&mut prev, &[s1.clone()]);
    assert!(p2.is_empty());

    // Transition Done -> Dialog emits dialog notification.
    s1.attention = SessionAttention::Dialog;
    let p3 = collect_attention_transitions(&mut prev, &[s1.clone()]);
    assert_eq!(p3.len(), 1);
    assert_eq!(p3[0].kind, "dialog");

    // Also smoke-test the live watcher task end-to-end with CancellationToken.
    let node = MockNode::new();
    let tmp = temp_dir("watcher");
    let _guard = TempDirGuard(tmp.clone());
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();
    let push = Arc::new(PushService::new_for_test(store, "https://example.com").unwrap());
    let cancel = CancellationToken::new();
    let handle = spawn_attention_watcher(node.clone(), push, cancel.clone());
    tokio::time::sleep(Duration::from_millis(30)).await;
    let _ = node.catalog_tx.send(vec![s1]);
    tokio::time::sleep(Duration::from_millis(30)).await;
    cancel.cancel();
    handle.await.unwrap();
}

#[test]
fn attention_watcher_skipped_on_spoke_only() {
    use door_proto::{FederationConfig, FederationPeerConfig};

    let node = MockNode::new();
    let tmp = temp_dir("spoke-watcher");
    let _guard = TempDirGuard(tmp.clone());
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();

    // Standalone node runs local attention push watcher.
    let standalone = crate::FederationManager::standalone(node.clone(), store.clone());
    assert!(should_run_attention_watcher(&standalone));

    // Spoke node delegates push notifications to its hub.
    let spoke_cfg = FederationConfig {
        hub_url: Some("https://hub.example.test:3737".to_string()),
        ..FederationConfig::default()
    };
    let spoke = crate::FederationManager::new(node.clone(), store.clone(), spoke_cfg, None).unwrap();
    assert!(!should_run_attention_watcher(&spoke));

    // Hub node runs the merged attention push watcher for itself and its spokes.
    let mut peers = HashMap::new();
    peers.insert(
        "spoke-a".to_string(),
        FederationPeerConfig {
            label: Some("Spoke A".to_string()),
            description: None,
            url: Some("https://spoke-a.example.test:3737".to_string()),
            urls: Vec::new(),
            token: None,
            token_env: None,
            token_cmd: None,
            allow_spawn_from: Vec::new(),
        },
    );
    let hub_cfg = FederationConfig {
        peers,
        ..FederationConfig::default()
    };
    let hub = crate::FederationManager::new(node, store, hub_cfg, None).unwrap();
    assert!(should_run_attention_watcher(&hub));
}

#[tokio::test]
async fn static_assets_fallback_and_hot_reload() {
    // 1. No ui_dist_dir -> serves fallback HTML on `/` and `/s/{id}`
    let node = MockNode::new();
    let (state, _store_guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    let html = read_text(resp).await;
    assert!(html.contains("Door Server"));

    let resp_spa = app
        .oneshot(
            Request::builder()
                .uri("/s/sess-1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_spa.status(), StatusCode::OK);
    assert!(read_text(resp_spa).await.contains("Door Server"));

    // 2. Populated ui_dist_dir + live reload()
    let dist = temp_dir("ui-dist");
    let _dist_guard = TempDirGuard(dist.clone());
    fs::create_dir_all(dist.join("assets")).unwrap();
    fs::create_dir_all(dist.join("icons")).unwrap();
    fs::write(dist.join("index.html"), "<html>v1</html>").unwrap();
    fs::write(dist.join("assets/app.js"), "console.log('v1');").unwrap();
    fs::write(dist.join("sw.js"), "self.addEventListener('push', () => {});").unwrap();
    fs::write(dist.join("manifest.json"), r#"{"name":"Door"}"#).unwrap();
    fs::write(dist.join("icons/icon-192.png"), [1u8, 2, 3, 4]).unwrap();

    let (state2, _store_guard2) = make_test_state(node, Some(dist.clone()));
    let app2 = build_router(state2.clone());

    // Index v1 + ETag
    let resp = app2
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let etag_v1 = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_string();
    assert_eq!(read_text(resp).await, "<html>v1</html>");

    // 304 Not Modified when If-None-Match matches
    let resp_304 = app2
        .clone()
        .oneshot(
            Request::builder()
                .uri("/")
                .header(IF_NONE_MATCH, &etag_v1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_304.status(), StatusCode::NOT_MODIFIED);

    // /assets/app.js, /sw.js, /manifest.json, /icons/icon-192.png
    let resp_js = app2
        .clone()
        .oneshot(
            Request::builder()
                .uri("/assets/app.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_js.status(), StatusCode::OK);
    assert_eq!(
        resp_js.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(read_text(resp_js).await, "console.log('v1');");

    let resp_sw = app2
        .clone()
        .oneshot(Request::builder().uri("/sw.js").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp_sw.status(), StatusCode::OK);
    assert_eq!(
        resp_sw
            .headers()
            .get("service-worker-allowed")
            .and_then(|v| v.to_str().ok()),
        Some("/")
    );

    let resp_manifest = app2
        .clone()
        .oneshot(
            Request::builder()
                .uri("/manifest.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_manifest.status(), StatusCode::OK);
    assert_eq!(
        resp_manifest
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/json; charset=utf-8")
    );

    let resp_icon = app2
        .clone()
        .oneshot(
            Request::builder()
                .uri("/icons/icon-192.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_icon.status(), StatusCode::OK);
    assert_eq!(
        resp_icon
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );

    // Update files on disk and reload live
    fs::write(dist.join("index.html"), "<html>v2</html>").unwrap();
    fs::write(dist.join("assets/app.js"), "console.log('v2');").unwrap();
    let count = state2.assets.reload().unwrap();
    assert_eq!(count, 5);

    let resp_v2 = app2
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let etag_v2 = resp_v2
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_string();
    assert_ne!(etag_v1, etag_v2);
    assert_eq!(read_text(resp_v2).await, "<html>v2</html>");

    // Missing asset returns 404 (not index.html)
    let resp_missing = app2
        .oneshot(
            Request::builder()
                .uri("/assets/does-not-exist.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn error_status_codes_400_403_404_409() {
    let node = MockNode::new();
    {
        let mut sessions = node.sessions.lock().unwrap();
        sessions.get_mut(&SessionId("sess-1".to_string())).unwrap().active_work = true;
    }
    let (state, _guard) = make_test_state(node, None);
    let app = build_router(state);

    // 400: invalid session ID
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/sessions/bad$id/snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert!(read_json(resp).await["error"].is_string());

    // 400: invalid blob hash
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/blobs/not-a-sha256")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 400: invalid JSON payload
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from("{invalid"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert!(read_json(resp).await["error"].is_string());

    // 403: permission denied
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/tree?dir=/forbidden")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 404: unknown session
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/sessions/nonexistent/snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // 404: unknown API route returns JSON 404, not index.html
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/no-such-endpoint")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    assert!(read_json(resp).await["error"].is_string());

    // 409: ActiveWork archiving active session without force includes activeWork: true
    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/archive")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "force": false }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body = read_json(resp).await;
    assert_eq!(body["error"], "session has active work; pass force=true");
    assert_eq!(body["activeWork"], true);
}

#[tokio::test]
async fn serve_binds_and_shuts_down_gracefully() {
    let node = MockNode::new();
    let (mut state, _guard) = make_test_state(node, None);
    state.config.host = "127.0.0.1".to_string();
    state.config.port = 0;

    let cancel = CancellationToken::new();
    let cancel_child = cancel.clone();
    let server_handle = tokio::spawn(async move { serve(state, cancel_child).await });

    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel.cancel();

    let res = tokio::time::timeout(Duration::from_secs(3), server_handle)
        .await
        .expect("server did not shut down in time")
        .unwrap();
    assert!(res.is_ok());
}

#[tokio::test]
async fn body_limit_allows_above_2mib_and_sse_skips_gzip() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node, None);
    let app = build_router(state);

    // 3 MiB JSON payload exceeds Axum's default 2 MiB limit but is within our 16 MiB limit.
    let big_text = "x".repeat(3 * 1024 * 1024);
    let action_body = json!({
        "type": "send",
        "message": big_text,
        "clientId": "big-1"
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/sess-1/action")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(action_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(read_json(resp).await["clientId"], "big-1");

    // SSE response must NOT be gzip-compressed even if client asks for Accept-Encoding: gzip.
    let resp_sse = app
        .oneshot(
            Request::builder()
                .uri("/api/sessions/sess-1/events")
                .header("accept-encoding", "gzip")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_sse.status(), StatusCode::OK);
    assert!(resp_sse.headers().get("content-encoding").is_none());
    let body = read_text(resp_sse).await;
    assert!(body.contains("event: snapshot\n"));
}

#[tokio::test]
async fn active_work_vs_conflict_error_serialization() {
    use axum::response::IntoResponse;

    let active_resp = crate::ApiError::from(DoorError::ActiveWork("still running".to_string()))
        .into_response();
    assert_eq!(active_resp.status(), StatusCode::CONFLICT);
    let active_json = read_json(active_resp).await;
    assert_eq!(
        active_json,
        json!({ "error": "still running", "activeWork": true })
    );

    let conflict_resp =
        crate::ApiError::from(DoorError::Conflict("already exists".to_string())).into_response();
    assert_eq!(conflict_resp.status(), StatusCode::CONFLICT);
    let conflict_json = read_json(conflict_resp).await;
    assert_eq!(conflict_json["error"], "conflict: already exists");
    assert!(conflict_json.get("activeWork").is_none());
}

#[tokio::test]
async fn files_watch_supports_multi_dir_multi_file_and_path_alias() {
    let node = MockNode::new();
    {
        let mut evs = node.file_watch_events.lock().unwrap();
        evs.push(FileWatchEvent {
            dir: "/a".to_string(),
            filename: Some("one.rs".to_string()),
            kind: "modify".to_string(),
        });
        evs.push(FileWatchEvent {
            dir: "/b".to_string(),
            filename: None,
            kind: "create".to_string(),
        });
        evs.push(FileWatchEvent {
            dir: "/c".to_string(),
            filename: Some("foo.txt".to_string()),
            kind: "modify".to_string(),
        });
        evs.push(FileWatchEvent {
            dir: "/d".to_string(),
            filename: Some("bar.rs".to_string()),
            kind: "modify".to_string(),
        });
    }

    let (state, _guard) = make_test_state(node.clone(), None);
    let app = build_router(state);

    // Multi-dir + file param watches /a, /b, and parent /c of /c/foo.txt without 400
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/watch?dir=/a&dir=/b&file=/c/foo.txt")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        node.watched_dirs.lock().unwrap().as_slice(),
        &["/a".to_string(), "/b".to_string(), "/c".to_string()]
    );

    let body = read_text(resp).await;
    let payloads: Vec<Value> = body
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|raw| serde_json::from_str(raw.trim()).unwrap())
        .collect();
    assert_eq!(payloads.len(), 3, "SSE body was:\n{body}");

    let ev_a = payloads.iter().find(|p| p["dir"] == "/a").unwrap();
    assert_eq!(ev_a["filename"], "one.rs");
    assert_eq!(ev_a["kind"], "modify");
    assert_eq!(ev_a["dirs"], json!(["/a"]));
    assert_eq!(ev_a["files"], json!(["/a/one.rs"]));

    let ev_b = payloads.iter().find(|p| p["dir"] == "/b").unwrap();
    assert_eq!(ev_b["dirs"], json!(["/b"]));
    assert!(ev_b.get("files").is_none());

    let ev_c = payloads.iter().find(|p| p["dir"] == "/c").unwrap();
    assert_eq!(ev_c["filename"], "foo.txt");
    assert_eq!(ev_c["dirs"], json!(["/c"]));
    assert_eq!(ev_c["files"], json!(["/c/foo.txt"]));

    // `path` alias works cleanly
    node.watched_dirs.lock().unwrap().clear();
    let resp_alias = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/files/watch?path=/d")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_alias.status(), StatusCode::OK);
    assert_eq!(
        node.watched_dirs.lock().unwrap().as_slice(),
        &["/d".to_string()]
    );
    let alias_body = read_text(resp_alias).await;
    assert!(alias_body.contains("/d/bar.rs"), "body was: {alias_body}");

    // Empty query rejected with 400
    let resp_empty = app
        .oneshot(
            Request::builder()
                .uri("/api/files/watch")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_empty.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn folders_multi_root_files_search_hidden_and_git_diff_old_path() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node, None);
    let app = build_router(state);

    // Repeated root params + search param on /api/folders
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/folders?search=door&root=/workspace&root=/home/tester/projects")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let search_json = read_json(resp).await;
    assert_eq!(search_json["query"], "door");

    // complete=1 and select=1 on /api/folders
    let resp_complete = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/folders?path=/workspace&complete=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_complete.status(), StatusCode::OK);
    assert_eq!(read_json(resp_complete).await["path"], "/workspace");

    let resp_select = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/folders?path=/workspace&select=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_select.status(), StatusCode::OK);
    assert_eq!(read_json(resp_select).await["path"], "/workspace");

    // Optional hidden param on /api/files/search
    for hidden_val in ["0", "1", "true", "false"] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/files/search?root=/workspace&q=lib&hidden={hidden_val}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(read_json(resp).await["results"][0]["name"], "lib.rs");
    }

    // Optional oldPath param on /api/git/diff
    let resp_diff = app
        .oneshot(
            Request::builder()
                .uri("/api/git/diff?dir=/workspace&path=src/new.rs&oldPath=src/old.rs")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_diff.status(), StatusCode::OK);
    assert_eq!(read_json(resp_diff).await["path"], "src/new.rs");
}


#[tokio::test]
async fn system_restart_routes_work_on_primary_and_are_hidden_on_lan() {
    let node = MockNode::new();
    let (state, _guard) = make_test_state(node.clone(), None);
    let primary = build_router(state.clone());
    let lan = crate::build_router_with_options(state, false);

    // 1. Primary GET -> not draining
    let resp = primary
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/system/restart")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = read_json(resp).await;
    assert_eq!(body["draining"], json!(false));

    // 2. Primary POST with killBg -> draining
    let resp = primary
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/system/restart")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"killBg":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = read_json(resp).await;
    assert_eq!(body["draining"], json!(true));
    assert_eq!(*node.draining.lock().unwrap(), (true, true));

    // 3. Primary DELETE -> cancelled
    let resp = primary
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri("/api/system/restart")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = read_json(resp).await;
    assert_eq!(body["draining"], json!(false));

    // 4. LAN router hides /api/system/restart (404)
    let resp = lan
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/system/restart")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}


#[tokio::test]
async fn federation_proxy_sse_closes_when_peer_disconnects() {
    use axum::response::sse::{Event, Sse};
    use axum::routing::get;
    use door_proto::{FederationConfig, FederationPeerConfig};
    use std::convert::Infallible;
    use tokio_stream::wrappers::UnboundedReceiverStream;
    use tokio_util::sync::CancellationToken;

    let (catalog_tx, catalog_rx) = tokio::sync::mpsc::unbounded_channel::<Result<Event, Infallible>>();
    let (session_tx, session_rx) = tokio::sync::mpsc::unbounded_channel::<Result<Event, Infallible>>();

    let catalog_rx = Arc::new(Mutex::new(Some(catalog_rx)));
    let session_rx = Arc::new(Mutex::new(Some(session_rx)));

    let peer_app = axum::Router::new()
        .route(
            "/api/sessions/events",
            get({
                let catalog_rx = Arc::clone(&catalog_rx);
                move || {
                    let rx = catalog_rx.lock().unwrap().take();
                    async move {
                        let stream = match rx {
                            Some(rx) => UnboundedReceiverStream::new(rx),
                            None => {
                                let (_tx, empty_rx) = tokio::sync::mpsc::unbounded_channel();
                                UnboundedReceiverStream::new(empty_rx)
                            }
                        };
                        Sse::new(stream)
                    }
                }
            }),
        )
        .route(
            "/api/sessions/remote-1/events",
            get({
                let session_rx = Arc::clone(&session_rx);
                move || {
                    let rx = session_rx.lock().unwrap().take();
                    async move {
                        let stream = match rx {
                            Some(rx) => UnboundedReceiverStream::new(rx),
                            None => {
                                let (_tx, empty_rx) = tokio::sync::mpsc::unbounded_channel();
                                UnboundedReceiverStream::new(empty_rx)
                            }
                        };
                        Sse::new(stream)
                    }
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let peer_cancel = CancellationToken::new();
    let server_cancel = peer_cancel.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, peer_app)
            .with_graceful_shutdown(async move {
                server_cancel.cancelled().await;
            })
            .await;
    });

    let _ = catalog_tx.send(Ok(Event::default()
        .event("catalog")
        .data(r#"{"sessions":[]}"#)));
    let _ = session_tx.send(Ok(Event::default()
        .event("snapshot")
        .data(r#"{"ok":true}"#)));

    let node = MockNode::new();
    let tmp = temp_dir("fed-sse");
    let _guard = TempDirGuard(tmp.clone());
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();
    let mut peers = HashMap::new();
    peers.insert(
        "macbook".to_string(),
        FederationPeerConfig {
            label: Some("MacBook".to_string()),
            description: None,
            url: Some(format!("http://{addr}")),
            urls: Vec::new(),
            token: None,
            token_env: None,
            token_cmd: None,
            allow_spawn_from: Vec::new(),
        },
    );
    let fed_cfg = FederationConfig {
        peers,
        ..FederationConfig::default()
    };
    let fed = crate::FederationManager::new(node, store, fed_cfg, None).unwrap();
    let fed_cancel = CancellationToken::new();
    fed.start_background_tasks(fed_cancel.clone());

    // Wait for hub peer watcher to mark macbook online.
    let mut online = false;
    for _ in 0..40 {
        if fed
            .list_nodes()
            .iter()
            .any(|n| n.id.as_str() == "macbook" && n.online)
        {
            online = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(online, "expected mock peer macbook to connect");

    // Open proxied SSE stream to remote session while keeping session_tx alive (simulating half-open socket).
    let resp = fed
        .proxy_http(
            &NodeId("macbook".to_string()),
            axum::http::Method::GET,
            "/api/sessions/remote-1/events",
            &axum::http::HeaderMap::new(),
            axum::body::Bytes::new(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let mut body_stream = resp.into_body().into_data_stream();
    let first_chunk = tokio::time::timeout(std::time::Duration::from_secs(2), body_stream.next())
        .await
        .expect("timed out waiting for first SSE chunk")
        .expect("expected first SSE chunk")
        .unwrap();
    assert!(
        std::str::from_utf8(&first_chunk)
            .unwrap()
            .contains("snapshot"),
        "expected snapshot event in proxied SSE stream"
    );

    // Drop the peer's catalog stream (simulating peer disconnect) while session_tx stays open.
    drop(catalog_tx);

    // Proxied session SSE stream must terminate promptly via peer conn_cancel instead of hanging.
    let end = tokio::time::timeout(std::time::Duration::from_secs(2), body_stream.next())
        .await
        .expect("proxied SSE stream hung after peer disconnect");
    assert!(end.is_none(), "expected proxied SSE stream to end cleanly on peer disconnect");

    // Keep session_tx alive until after assertion so only peer_cancel could have closed the stream.
    drop(session_tx);
    fed_cancel.cancel();
    peer_cancel.cancel();
    let _ = server_task.await;
}


#[test]
fn sse_keepalive_ping_includes_non_empty_data() {
    let ping = axum::response::sse::Event::default()
        .event("ping")
        .data("1");
    let rendered = format!("{ping:?}");
    assert!(
        rendered.contains("event: ping") && rendered.contains("data: 1"),
        "SSE ping must carry non-empty data so EventSource/eventsource-stream dispatches it: {rendered}"
    );
}


#[test]
fn attention_watcher_suppresses_done_only_while_subagents_running() {
    let mut prev = HashMap::new();
    let mut s1 = sample_session_summary("sess-1", "Orchestrator");

    // Seed initial None.
    assert!(collect_attention_transitions(&mut prev, &[s1.clone()]).is_empty());

    // Done while a subagent is running -> suppressed (no push, stays None).
    s1.attention = SessionAttention::Done;
    s1.active_work = true;
    s1.subagents = vec![door_proto::SubagentSummary {
        id: SessionId("sub-1".to_string()),
        node_id: NodeId::local(),
        r#ref: "a1".to_string(),
        name: "worker-1".to_string(),
        r#type: None,
        cwd: None,
        model: None,
        thinking: None,
        status: door_proto::SubagentStatus::Running,
        current_tool: None,
        turns: 1,
        tokens: 0,
        started_at: 1,
        active_ms: 0,
        run_started_at: Some(1),
    }];
    assert!(
        collect_attention_transitions(&mut prev, &[s1.clone()]).is_empty(),
        "Done must be suppressed while a subagent is running"
    );

    // Error while a subagent is still running -> NOT suppressed.
    s1.attention = SessionAttention::Error;
    let p_err = collect_attention_transitions(&mut prev, &[s1.clone()]);
    assert_eq!(p_err.len(), 1);
    assert_eq!(p_err[0].kind, "error");

    // Back to Done while subagent is now Idle (and even if active_work is true from a bg bash task) -> emits Done.
    s1.attention = SessionAttention::Done;
    s1.subagents[0].status = door_proto::SubagentStatus::Idle;
    let p_done = collect_attention_transitions(&mut prev, &[s1.clone()]);
    assert_eq!(p_done.len(), 1);
    assert_eq!(p_done[0].kind, "done");
}


#[tokio::test]
async fn federation_merge_masks_parent_done_while_remote_subagent_running() {
    use axum::Router;
    use axum::routing::get;
    use door_proto::{FederationConfig, FederationPeerConfig, NodeId};
    use tokio::sync::broadcast;
    use tokio_stream::wrappers::BroadcastStream;

    let parent_id = SessionId("parent-1".to_string());
    let mut remote_sub = sample_session_summary("remote-sub-1", "Remote Worker");
    remote_sub.node_id = NodeId("peer-a".to_string());
    remote_sub.parent_session_id = Some(parent_id.clone());
    remote_sub.status = SessionStatus::Running;

    let (catalog_tx, _) = broadcast::channel::<String>(8);
    let initial_payload = serde_json::to_string(&serde_json::json!({
        "sessions": [remote_sub],
    }))
    .unwrap();
    let catalog_tx_route = catalog_tx.clone();
    let initial_route = initial_payload.clone();

    let app = Router::new().route(
        "/api/sessions/events",
        get(move || {
            let rx = catalog_tx_route.subscribe();
            let first = futures::stream::once(futures::future::ready(Ok::<_, std::convert::Infallible>(
                axum::response::sse::Event::default()
                    .event("catalog")
                    .data(initial_route.clone()),
            )));
            let live = BroadcastStream::new(rx).filter_map(|msg| {
                futures::future::ready(msg.ok().map(|data| {
                    Ok::<_, std::convert::Infallible>(
                        axum::response::sse::Event::default()
                            .event("catalog")
                            .data(data),
                    )
                }))
            });
            async move { axum::response::sse::Sse::new(first.chain(live)) }
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let peer_cancel = CancellationToken::new();
    let peer_cancel_srv = peer_cancel.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(peer_cancel_srv.cancelled_owned())
            .await;
    });

    let node = MockNode::new();
    let mut parent = sample_session_summary("parent-1", "Parent");
    parent.attention = SessionAttention::Done;
    parent.attention_at = Some(12345);
    node.sessions
        .lock()
        .unwrap()
        .insert(parent_id.clone(), parent);

    let tmp = temp_dir("fed-sub-done");
    let _guard = TempDirGuard(tmp.clone());
    let store = DoorStore::open_in_memory(tmp.join("blobs")).unwrap();

    let mut peers = HashMap::new();
    peers.insert(
        "peer-a".to_string(),
        FederationPeerConfig {
            label: Some("Peer A".to_string()),
            description: None,
            url: Some(format!("http://{addr}")),
            urls: Vec::new(),
            token: None,
            token_env: None,
            token_cmd: None,
            allow_spawn_from: Vec::new(),
        },
    );
    let fed = crate::FederationManager::new(
        node,
        store,
        FederationConfig {
            peers,
            ..FederationConfig::default()
        },
        None,
    )
    .unwrap();
    let fed_cancel = CancellationToken::new();
    fed.start_background_tasks(fed_cancel.clone());

    // Wait for remote subagent to attach to parent in merged catalog.
    let mut masked = false;
    for _ in 0..40 {
        let merged = fed.list_merged_sessions().await.unwrap();
        if let Some(p) = merged.iter().find(|s| s.id == parent_id)
            && p.subagents.iter().any(|s| s.id.as_str() == "remote-sub-1")
        {
            assert!(p.active_work);
            assert_eq!(
                p.attention,
                SessionAttention::None,
                "federated merge must mask parent Done while remote subagent is running"
            );
            assert_eq!(p.attention_at, None);
            masked = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(masked, "expected remote subagent to attach and mask parent Done");

    // Once remote subagent becomes Idle, parent Done is no longer masked.
    let mut remote_sub_idle = sample_session_summary("remote-sub-1", "Remote Worker");
    remote_sub_idle.node_id = NodeId("peer-a".to_string());
    remote_sub_idle.parent_session_id = Some(parent_id.clone());
    remote_sub_idle.status = SessionStatus::Idle;
    let _ = catalog_tx.send(
        serde_json::to_string(&serde_json::json!({ "sessions": [remote_sub_idle] })).unwrap(),
    );

    let mut unmasked = false;
    for _ in 0..40 {
        let merged = fed.list_merged_sessions().await.unwrap();
        if let Some(p) = merged.iter().find(|s| s.id == parent_id)
            && p.subagents
                .iter()
                .any(|s| s.id.as_str() == "remote-sub-1" && s.status == door_proto::SubagentStatus::Idle)
        {
            assert_eq!(p.attention, SessionAttention::Done);
            unmasked = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(unmasked, "expected parent Done to reappear once remote subagent is idle");

    fed_cancel.cancel();
    peer_cancel.cancel();
    let _ = server_task.await;
}
