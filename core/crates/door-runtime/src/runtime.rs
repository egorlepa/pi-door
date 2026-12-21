use crate::actor::{
    CaptureCheckpointOutcome, SessionActor, SessionCheckpoint, SessionHandle,
    build_auto_title_transcript, compute_session_stats, extract_assistant_text,
    generate_auto_title_text, last_turn_context_tokens, resolve_model_display,
};
use crate::agent_bus::{LocalAgentBus, load_agent_template};
use serde::de::DeserializeOwned;
use async_trait::async_trait;
use chrono::Utc;
use dashmap::DashMap;
use door_ext::LuaExtCatalog;
use door_llm::{HttpTransport, ModelCatalog, clamp_thinking_level};
use door_mcp::{McpManager, load_global_mcp_configs, load_trusted_mcp_file, normalize_project_path};
use door_proto::{
    ActionAck, AgentBus, BlobHash, CreateSessionRequest, DoorConfig, DoorError,
    DoorPaths, DoorResult, DraftModelsResponse, Entry, EntryPayload, FileContentResponse,
    FileSearchResponse, FileTreeResponse, FileWatchEvent, FolderListing, FolderSearchResponse,
    GitDiffResponse, GitStatusResponse, LlmTransport, McpServerConfig, ModelRef,
    NodeId, NodePort, RawFileData, RestartBlocker, RestartStatus, ScopeConfig, ScopesConfig,
    ScopesResponse, SessionAction, SessionCommand,
    SessionEvent, SessionEventPayload, SessionId, SessionLifecycle, SessionMeta, SessionSnapshot,
    SessionStatus, SessionSummary, StopReason, SubagentStatus, SubagentSummary,
};
use door_store::{DoorStore, NewSessionRecord, StoredSession};
use door_tools::{
    SkillRegistry, build_scopes_response, expand_home, home_dir, resolve_scope, workspace,
};
use futures::StreamExt;
use futures::stream::{self, BoxStream};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;
use tokio::sync::{Mutex, Notify, broadcast};
use tokio::task::JoinHandle;
use tokio_stream::wrappers::{BroadcastStream, UnboundedReceiverStream};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};
use uuid::Uuid;

const CATALOG_BROADCAST_CAPACITY: usize = 64;
const ACTOR_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const MODEL_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const DRAIN_FINALIZE_GRACE: Duration = Duration::from_millis(120);
const DRAIN_POLL_FALLBACK: Duration = Duration::from_millis(500);
pub const KV_RESTART_CHECKPOINT: &str = "restart_checkpoint";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RestartCheckpoint {
    created_at: i64,
    sessions: Vec<SessionCheckpoint>,
}

/// In-process execution node implementing `door_proto::NodePort`.
/// Owns all live `SessionActor`s, `LocalAgentBus`, idle eviction, and workspace operations.
pub struct NodeRuntime {
    node_id: NodeId,
    config: Arc<RwLock<DoorConfig>>,
    paths: DoorPaths,
    store: DoorStore,
    catalog: Arc<RwLock<ModelCatalog>>,
    llm: Arc<dyn LlmTransport>,
    mcp: McpManager,
    ext_catalog: Arc<LuaExtCatalog>,
    scopes: Arc<RwLock<ScopesConfig>>,
    agent_bus: Arc<LocalAgentBus>,
    actors: DashMap<SessionId, Arc<SessionHandle>>,
    spawn_lock: Mutex<()>,
    trusted_hook_dirs: std::sync::Mutex<Vec<PathBuf>>,
    catalog_tx: broadcast::Sender<Vec<SessionSummary>>,
    shutdown_cancel: CancellationToken,
    draining: AtomicBool,
    restart_requested_at: std::sync::Mutex<Option<i64>>,
    restart_ready_exit: AtomicBool,
    barrier_notify: Arc<Notify>,
    drain_lock: Mutex<()>,
    drain_task: std::sync::Mutex<Option<JoinHandle<()>>>,
    restart_cancel_slot: std::sync::Mutex<Option<CancellationToken>>,
    self_weak: Weak<NodeRuntime>,
}

impl std::fmt::Debug for NodeRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeRuntime")
            .field("node_id", &self.node_id)
            .field("live_actors", &self.actors.len())
            .finish()
    }
}

impl Drop for NodeRuntime {
    fn drop(&mut self) {
        self.shutdown_cancel.cancel();
    }
}

impl NodeRuntime {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        config: DoorConfig,
        paths: DoorPaths,
        store: DoorStore,
        catalog: ModelCatalog,
        llm: Arc<dyn LlmTransport>,
        mcp: McpManager,
        ext_catalog: Arc<LuaExtCatalog>,
        scopes: ScopesConfig,
    ) -> Arc<Self> {
        if let Err(err) = store.mark_all_bg_tasks_stopped() {
            warn!(error = %err, "failed to reset stale bg_tasks on runtime startup");
        }

        let node_id = if config.node_id.trim().is_empty() {
            NodeId::local()
        } else {
            NodeId(config.node_id.clone())
        };
        let eviction_secs = config.session_eviction_secs;
        let (catalog_tx, _) = broadcast::channel(CATALOG_BROADCAST_CAPACITY);
        let shutdown_cancel = CancellationToken::new();

        let runtime = Arc::new_cyclic(|weak| Self {
            node_id,
            config: Arc::new(RwLock::new(config)),
            paths,
            store,
            catalog: Arc::new(RwLock::new(catalog)),
            llm,
            mcp,
            ext_catalog,
            scopes: Arc::new(RwLock::new(scopes)),
            agent_bus: Arc::new(LocalAgentBus::new(weak.clone())),
            actors: DashMap::new(),
            spawn_lock: Mutex::new(()),
            trusted_hook_dirs: std::sync::Mutex::new(Vec::new()),
            catalog_tx,
            shutdown_cancel: shutdown_cancel.clone(),
            draining: AtomicBool::new(false),
            restart_requested_at: std::sync::Mutex::new(None),
            restart_ready_exit: AtomicBool::new(false),
            barrier_notify: Arc::new(Notify::new()),
            drain_lock: Mutex::new(()),
            drain_task: std::sync::Mutex::new(None),
            restart_cancel_slot: std::sync::Mutex::new(None),
            self_weak: weak.clone(),
        });

        // Start background idle session eviction loop if configured.
        if eviction_secs > 0 {
            let weak = Arc::downgrade(&runtime);
            let cancel = shutdown_cancel;
            let interval_secs = (eviction_secs / 2).clamp(1, 60);
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = ticker.tick() => {
                            let Some(rt) = weak.upgrade() else {
                                break;
                            };
                            rt.evict_idle_sessions().await;
                        }
                    }
                }
            });
        }

        runtime
    }

    /// Gracefully shuts down all live session actors, awaiting cleanup (with bounded timeout)
    /// so child process groups are terminated before returning, then shuts down MCP clients.
    pub async fn shutdown(&self) {
        if let Ok(mut task) = self.drain_task.lock()
            && let Some(handle) = task.take()
        {
            handle.abort();
        }
        self.shutdown_cancel.cancel();
        let handles: Vec<Arc<SessionHandle>> =
            self.actors.iter().map(|e| Arc::clone(e.value())).collect();
        for handle in &handles {
            let _ = handle.send_command(SessionCommand::Shutdown);
        }
        self.actors.clear();
        let waits = handles
            .iter()
            .map(|h| h.wait_stopped(ACTOR_SHUTDOWN_TIMEOUT));
        futures::future::join_all(waits).await;
        self.mcp.shutdown_all().await;
    }

    /// Returns this node's identifier.
    pub fn node_id(&self) -> &NodeId {
        &self.node_id
    }

    /// Registers the server's graceful-shutdown cancellation token so a completed
    /// restart drain stops the HTTP server cleanly before exiting with `RESTART_EXIT_CODE`.
    pub fn set_restart_cancel(&self, cancel: CancellationToken) {
        if let Ok(mut slot) = self.restart_cancel_slot.lock() {
            *slot = Some(cancel);
        }
    }

    /// Returns `true` when a scheduled restart drain has persisted its checkpoint and
    /// requested process exit with `RESTART_EXIT_CODE`.
    pub fn should_restart_exit(&self) -> bool {
        self.restart_ready_exit.load(Ordering::SeqCst)
    }

    pub(crate) fn is_draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst)
    }

    pub(crate) fn notify_barrier(&self) {
        self.barrier_notify.notify_waiters();
    }

    fn collect_restart_blockers(&self) -> Vec<RestartBlocker> {
        let mut blockers: Vec<RestartBlocker> = self
            .actors
            .iter()
            .filter_map(|entry| entry.value().restart_blocker())
            .collect();
        blockers.sort_by(|a, b| a.session_id.as_str().cmp(b.session_id.as_str()));
        blockers
    }

    fn build_restart_status(&self) -> RestartStatus {
        let blockers = self.collect_restart_blockers();
        let draining = self.is_draining();
        let ready = draining && blockers.is_empty();
        let requested_at = self.restart_requested_at.lock().ok().and_then(|g| *g);
        let paused_sessions = self
            .actors
            .iter()
            .filter(|entry| entry.value().is_paused_for_restart())
            .count();
        RestartStatus {
            pid: std::process::id(),
            draining,
            ready,
            requested_at,
            paused_sessions,
            blockers,
        }
    }

    /// Reads and atomically deletes any persisted `restart_checkpoint`, reviving
    /// paused or queued sessions on startup.
    pub async fn resume_from_restart_checkpoint(&self) -> DoorResult<usize> {
        let Some(raw) = self
            .store
            .take_kv_async(KV_RESTART_CHECKPOINT.to_string())
            .await?
        else {
            return Ok(0);
        };
        let checkpoint: RestartCheckpoint = match serde_json::from_str(&raw) {
            Ok(cp) => cp,
            Err(err) => {
                warn!(error = %err, "ignoring malformed restart_checkpoint in kv_state");
                return Ok(0);
            }
        };

        let mut resumed = 0usize;
        for sc in checkpoint.sessions {
            if !sc.resume_turn && sc.pending_queue.is_empty() {
                continue;
            }
            let Some(stored) = self.store.get_session_async(sc.session_id.clone()).await? else {
                continue;
            };
            if stored.lifecycle == SessionLifecycle::Archived {
                continue;
            }
            match self.ensure_actor(&sc.session_id).await {
                Ok((handle, _)) => {
                    handle.resume_from_checkpoint(sc.resume_turn, sc.pending_queue);
                    resumed += 1;
                }
                Err(err) => {
                    warn!(
                        session_id = %sc.session_id,
                        error = %err,
                        "failed to revive session from restart checkpoint"
                    );
                }
            }
        }
        Ok(resumed)
    }

    async fn finalize_restart_checkpoint(&self) -> DoorResult<bool> {
        let _guard = self.drain_lock.lock().await;
        if !self.is_draining() || self.restart_ready_exit.load(Ordering::SeqCst) {
            return Ok(false);
        }
        if !self.collect_restart_blockers().is_empty() {
            return Ok(false);
        }

        let handles: Vec<Arc<SessionHandle>> =
            self.actors.iter().map(|e| Arc::clone(e.value())).collect();
        let mut sessions = Vec::new();
        for handle in handles {
            match handle.capture_checkpoint().await {
                CaptureCheckpointOutcome::Busy => return Ok(false),
                CaptureCheckpointOutcome::Idle => {}
                CaptureCheckpointOutcome::Checkpoint(cp) => sessions.push(cp),
            }
        }

        if !sessions.is_empty() {
            let checkpoint = RestartCheckpoint {
                created_at: Utc::now().timestamp_millis(),
                sessions,
            };
            let encoded = serde_json::to_string(&checkpoint).map_err(|e| {
                DoorError::Internal(format!("failed to serialize restart checkpoint: {e}"))
            })?;
            self.store
                .set_kv_async(KV_RESTART_CHECKPOINT.to_string(), encoded)
                .await?;
        }

        self.restart_ready_exit.store(true, Ordering::SeqCst);
        if let Ok(slot) = self.restart_cancel_slot.lock()
            && let Some(ref cancel) = *slot
        {
            cancel.cancel();
        }
        Ok(true)
    }

    /// Exposes the local `AgentBus` implementation.
    pub fn agent_bus(&self) -> Arc<dyn AgentBus> {
        Arc::clone(&self.agent_bus) as Arc<dyn AgentBus>
    }

    /// Returns the number of currently live in-memory `SessionActor`s.
    pub fn live_session_count(&self) -> usize {
        self.actors.len()
    }

    /// Runs a single prompt to completion in a fresh session and returns the final assistant text.
    /// Designed for `door run -p "..."` headless CLI usage.
    pub async fn run_oneshot(
        &self,
        cwd: &str,
        prompt: &str,
        provider: Option<&str>,
        model: Option<&str>,
        thinking: Option<&str>,
    ) -> DoorResult<String> {
        let summary = self
            .create_session(CreateSessionRequest {
                cwd: cwd.to_string(),
                title: None,
                provider: provider.map(str::to_string),
                model_id: model.map(str::to_string),
                thinking_level: thinking.map(str::to_string),
                initial_message: None,
                initial_images: Vec::new(),
            })
            .await?;

        let session_id = summary.id;
        let (_snapshot, mut stream) = self.subscribe_session(&session_id, None).await?;

        self.send_action(
            &session_id,
            SessionAction::Send {
                message: prompt.to_string(),
                images: Vec::new(),
                client_id: format!("oneshot-{}", Uuid::new_v4()),
                mode: None,
                files: Vec::new(),
            },
        )
        .await?;

        let mut last_assistant_text = String::new();
        let mut final_result: DoorResult<()> = Ok(());

        while let Some(ev) = stream.next().await {
            match ev.payload {
                SessionEventPayload::EntryAppended { entry } => {
                    if let EntryPayload::Assistant { content, .. } = entry.payload {
                        let text = extract_assistant_text(&content);
                        if !text.is_empty() {
                            last_assistant_text = text;
                        }
                    }
                }
                SessionEventPayload::TurnEnded {
                    stop_reason,
                    error_message,
                    ..
                } => match stop_reason {
                    StopReason::ToolUse => continue,
                    StopReason::Aborted => {
                        final_result = Err(DoorError::Aborted);
                        break;
                    }
                    StopReason::Error => {
                        final_result = Err(DoorError::Internal(
                            error_message.unwrap_or_else(|| "assistant turn failed".to_string()),
                        ));
                        break;
                    }
                    _ => break,
                },
                _ => {}
            }
        }

        let _ = self.stop_actor(&session_id, false).await;
        final_result?;
        Ok(last_assistant_text)
    }

    // --- Internal helpers shared with SessionActor, LocalAgentBus, and system tools ---

    pub(crate) fn store(&self) -> &DoorStore {
        &self.store
    }

    pub(crate) fn paths(&self) -> &DoorPaths {
        &self.paths
    }

    pub(crate) fn config_snapshot(&self) -> DoorConfig {
        self.config
            .read()
            .map(|c| c.clone())
            .unwrap_or_default()
    }

    pub(crate) fn scopes_snapshot(&self) -> ScopesConfig {
        self.scopes
            .read()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub(crate) fn catalog_snapshot(&self) -> ModelCatalog {
        self.catalog
            .read()
            .map(|c| c.clone())
            .unwrap_or_else(|_| ModelCatalog::default_magpie())
    }

    pub(crate) fn llm(&self) -> Arc<dyn LlmTransport> {
        Arc::clone(&self.llm)
    }

    pub(crate) fn mcp(&self) -> McpManager {
        self.mcp.clone()
    }

    pub(crate) fn ext_catalog(&self) -> Arc<LuaExtCatalog> {
        Arc::clone(&self.ext_catalog)
    }

    pub(crate) async fn reload_shared_configs(&self) {
        reload_toml_slot(&self.paths.config_file(), &self.config, "config.toml");
        reload_toml_slot(&self.paths.scopes_file(), &self.scopes, "scopes.toml");

        let providers_path = self.paths.providers_file();
        let mut next_catalog = if providers_path.is_file() {
            match ModelCatalog::from_toml_file(&providers_path) {
                Ok(c) => Some(c),
                Err(err) => {
                    warn!(path = %providers_path.display(), error = %err, "failed to reload providers.toml");
                    None
                }
            }
        } else {
            Some(self.catalog_snapshot())
        };

        if let Some(ref mut cat) = next_catalog {
            let needs_discovery = cat
                .config()
                .providers
                .values()
                .any(|p| p.discover_models);
            if needs_discovery {
                let http = HttpTransport::new();
                cat.discover_with_timeout(http.client(), MODEL_DISCOVERY_TIMEOUT)
                    .await;
            }
            if let Ok(mut guard) = self.catalog.write() {
                *guard = cat.clone();
            }
        }
    }

    pub(crate) async fn scan_skills(&self, cwd: &str, scope: Option<&ScopeConfig>) -> SkillRegistry {
        let trusted = self
            .store
            .is_trusted_async(normalize_project_path(cwd))
            .await
            .unwrap_or(false);
        let scope_skills_dirs: Vec<PathBuf> = scope
            .map(|s| s.skills_dirs.iter().map(|d| expand_home(d)).collect())
            .unwrap_or_default();
        SkillRegistry::scan_default(
            &self.paths.config_dir,
            &scope_skills_dirs,
            trusted.then(|| Path::new(cwd)),
        )
    }

    async fn finalize_lifecycle_change(&self, session_id: &SessionId) -> DoorResult<SessionSummary> {
        let stored = self
            .store
            .get_session_async(session_id.clone())
            .await?
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        let subs = self.list_subagent_summaries(session_id).await?;
        let scopes = self.scopes_snapshot();
        let catalog = self.catalog_snapshot();
        let summary = self.build_session_summary(&stored, subs, &scopes, &catalog);
        self.notify_catalog_changed();
        Ok(summary)
    }

    pub(crate) async fn ensure_trusted_project_hooks(&self, cwd: &str) {
        let norm = normalize_project_path(cwd);
        if norm.is_empty() {
            return;
        }
        let trusted = self.store.is_trusted_async(norm).await.unwrap_or(false);
        if !trusted {
            return;
        }
        let hooks_dir = PathBuf::from(cwd).join(".door").join("hooks");
        if !hooks_dir.is_dir() {
            return;
        }

        let updated = {
            let Ok(mut dirs) = self.trusted_hook_dirs.lock() else {
                return;
            };
            if dirs.contains(&hooks_dir) {
                None
            } else {
                dirs.push(hooks_dir);
                Some(dirs.clone())
            }
        };

        if let Some(all_dirs) = updated
            && let Err(err) = self.ext_catalog.set_project_dirs(all_dirs)
        {
            warn!(cwd = %cwd, error = %err, "failed to load trusted project hooks directory");
        }
    }

    fn load_scope_mcp_map(&self, scope: &ScopeConfig) -> HashMap<String, McpServerConfig> {
        let mut merged: HashMap<String, McpServerConfig> = HashMap::new();
        for raw_file in &scope.mcp_files {
            let trimmed = raw_file.trim();
            if trimmed.is_empty() {
                continue;
            }
            let expanded = expand_home(trimmed);
            let path = if expanded.is_relative() {
                self.paths.config_dir.join(expanded)
            } else {
                expanded
            };
            if !path.is_file() {
                continue;
            }
            match load_trusted_mcp_file(&path) {
                Ok(cfg) => merged.extend(cfg.servers),
                Err(err) => {
                    warn!(path = %path.display(), error = %err, "failed to load scope mcp_file");
                }
            }
        }
        merged
    }

    fn normalized_scope_roots(scope: &ScopeConfig) -> Vec<String> {
        scope
            .roots
            .iter()
            .map(|root| normalize_project_path(&expand_home(root).to_string_lossy()))
            .filter(|root| !root.is_empty())
            .collect()
    }

    pub(crate) async fn ensure_scope_mcp_files(&self, cwd: &str) {
        let scopes = self.scopes_snapshot();
        let cwd_expanded = expand_home(cwd);
        let norm_cwd = normalize_project_path(&cwd_expanded.to_string_lossy());
        let cwd_path = Path::new(&norm_cwd);

        for scope in &scopes.scopes {
            let norm_roots = Self::normalized_scope_roots(scope);
            let matches = norm_roots
                .iter()
                .any(|root| cwd_path.starts_with(Path::new(root)));
            if !matches {
                continue;
            }

            let merged = self.load_scope_mcp_map(scope);
            self.mcp
                .ensure_scope_servers(&scope.id, norm_roots, merged)
                .await;
        }
    }

    /// Reloads global (`mcp.toml` + `mcp.d/*`), scope (`scopes.toml` `mcp_files`),
    /// and trusted project (`<cwd>/.mcp.json`) MCP servers concurrently.
    pub(crate) async fn reload_mcp(&self, cwd: &str) {
        let global_fut = async {
            match load_global_mcp_configs(&self.paths.mcp_file(), &self.paths.mcp_dir()) {
                Ok(global_cfgs) => {
                    self.mcp.connect_global(global_cfgs).await;
                }
                Err(err) => {
                    warn!(
                        mcp_file = %self.paths.mcp_file().display(),
                        mcp_dir = %self.paths.mcp_dir().display(),
                        error = %err,
                        "failed to reload global MCP configs; keeping existing global MCP servers"
                    );
                }
            }
        };

        let scope_fut = async {
            let scopes = self.scopes_snapshot();
            let valid_ids: HashSet<String> = scopes.scopes.iter().map(|s| s.id.clone()).collect();
            self.mcp.retain_scopes(&valid_ids).await;

            let cwd_expanded = expand_home(cwd);
            let norm_cwd = normalize_project_path(&cwd_expanded.to_string_lossy());
            let cwd_path = Path::new(&norm_cwd);

            for scope in &scopes.scopes {
                let norm_roots = Self::normalized_scope_roots(scope);
                let matches = norm_roots
                    .iter()
                    .any(|root| cwd_path.starts_with(Path::new(root)));
                if matches {
                    let merged = self.load_scope_mcp_map(scope);
                    self.mcp
                        .reload_scope_servers(&scope.id, norm_roots, merged)
                        .await;
                } else if self.mcp.has_scope(&scope.id) {
                    let merged = self.load_scope_mcp_map(scope);
                    self.mcp
                        .ensure_scope_servers(&scope.id, norm_roots, merged)
                        .await;
                }
            }
        };

        let project_fut = async {
            if let Err(err) = self.mcp.reload_project_servers(cwd).await {
                warn!(cwd = %cwd, error = %err, "failed to reload project MCP servers");
            }
        };

        tokio::join!(global_fut, scope_fut, project_fut);
    }

    pub(crate) fn get_live_actor(&self, session_id: &SessionId) -> Option<Arc<SessionHandle>> {
        self.actors.get(session_id).map(|e| Arc::clone(e.value()))
    }

    pub(crate) fn remove_live_actor(&self, session_id: &SessionId) {
        self.actors.remove(session_id);
    }

    pub(crate) async fn spawn_actor_with_template(
        &self,
        stored: StoredSession,
        template_body: Option<String>,
    ) -> DoorResult<Arc<SessionHandle>> {
        let _guard = self.spawn_lock.lock().await;
        if let Some(existing) = self.get_live_actor(&stored.id) {
            return Ok(existing);
        }
        let arc_self = self
            .self_weak
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;
        let sid = stored.id.clone();
        let handle = SessionActor::spawn(arc_self, stored, template_body).await?;
        self.actors.insert(sid, Arc::clone(&handle));
        Ok(handle)
    }

    pub(crate) async fn ensure_actor(
        &self,
        session_id: &SessionId,
    ) -> DoorResult<(Arc<SessionHandle>, bool)> {
        if let Some(existing) = self.get_live_actor(session_id) {
            return Ok((existing, false));
        }
        let _guard = self.spawn_lock.lock().await;
        if let Some(existing) = self.get_live_actor(session_id) {
            return Ok((existing, false));
        }

        let stored = self
            .store
            .get_session_async(session_id.clone())
            .await?
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;

        // Reload subagent template when reviving an evicted/dormant subagent so
        // `<agent_template>` stays present in `fixed_system_prefix`.
        let template_body = stored.subagent_type.as_deref().and_then(|tpl_name| {
            let scopes = self.scopes_snapshot();
            let scope = resolve_scope(&scopes, &stored.cwd);
            let scope_agents_dirs = scope_agents_dirs(scope);
            load_agent_template(tpl_name, &self.paths.config_dir, &scope_agents_dirs)
                .map(|t| t.body)
                .filter(|b| !b.is_empty())
        });

        let arc_self = self
            .self_weak
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;
        let handle = SessionActor::spawn(arc_self, stored, template_body).await?;
        self.actors.insert(session_id.clone(), Arc::clone(&handle));
        Ok((handle, true))
    }

    pub(crate) async fn stop_actor(&self, session_id: &SessionId, abort: bool) -> bool {
        let Some((_, handle)) = self.actors.remove(session_id) else {
            return false;
        };
        if abort {
            let _ = handle.send_command(SessionCommand::Action(SessionAction::Abort));
        }
        let _ = handle.send_command(SessionCommand::Shutdown);
        handle.wait_stopped(ACTOR_SHUTDOWN_TIMEOUT).await;
        true
    }

    pub(crate) async fn deliver_command(
        &self,
        session_id: &SessionId,
        cmd: SessionCommand,
        wake: bool,
    ) -> DoorResult<bool> {
        // Never wake or run turns on archived sessions (for example, archived parents
        // receiving late subagent completion results).
        if let Some(stored) = self.store.get_session_async(session_id.clone()).await?
            && stored.lifecycle == SessionLifecycle::Archived
        {
            return Ok(false);
        }

        let (handle, revived) = if wake {
            self.ensure_actor(session_id).await?
        } else {
            let h = self
                .get_live_actor(session_id)
                .ok_or_else(|| DoorError::NotFound(format!("live session {session_id}")))?;
            (h, false)
        };
        handle.send_command(cmd)?;
        Ok(revived)
    }

    pub(crate) async fn refresh_parent_subagents(&self, parent_id: &SessionId) {
        if let Some(parent_handle) = self.get_live_actor(parent_id) {
            parent_handle.notify_refresh_subagents();
        }
    }

    pub(crate) async fn list_subagent_summaries(
        &self,
        parent_id: &SessionId,
    ) -> DoorResult<Vec<SubagentSummary>> {
        let subs = self.store.list_subagents_async(parent_id.clone()).await?;
        let mut out = Vec::with_capacity(subs.len());
        for s in subs {
            out.push(self.build_subagent_summary(&s));
        }
        Ok(out)
    }

    pub(crate) async fn count_running_subagents(&self, parent_id: &SessionId) -> usize {
        let Ok(subs) = self.store.list_subagents_async(parent_id.clone()).await else {
            return 0;
        };
        subs.iter()
            .filter(|s| {
                self.get_live_actor(&s.id).is_some_and(|h| {
                    matches!(h.status(), SessionStatus::Running) || h.has_active_work()
                })
            })
            .count()
    }

    /// Regenerates a session's title from its clean User/Assistant transcript without
    /// blocking any active turn or waking a cold/archived actor.
    pub(crate) async fn regenerate_session_title(&self, session_id: &SessionId) -> DoorResult<String> {
        let entries = self.store.get_active_branch_async(session_id.clone()).await?;
        let max_chars = self.config_snapshot().auto_title.max_transcript_chars;
        let wrapped_input = build_auto_title_transcript(&entries, max_chars).ok_or_else(|| {
            DoorError::InvalidArgument("Session has no messages to title.".to_string())
        })?;
        let title = generate_auto_title_text(self, session_id, wrapped_input)
            .await
            .map_err(DoorError::Internal)?;
        self.store
            .update_session_title_async(session_id.clone(), title.clone())
            .await?;
        if let Some(handle) = self.get_live_actor(session_id) {
            handle.update_title(title.clone());
        } else {
            self.notify_catalog_changed();
        }
        Ok(title)
    }

    pub(crate) fn notify_catalog_changed(&self) {
        if self.catalog_tx.receiver_count() == 0 {
            return;
        }
        let Some(rt) = self.self_weak.upgrade() else {
            return;
        };
        tokio::spawn(async move {
            if let Ok(list) = rt.list_sessions().await {
                let _ = rt.catalog_tx.send(list);
            }
        });
    }

    async fn evict_idle_sessions(&self) {
        if self.is_draining() {
            return;
        }
        let eviction_secs = self.config_snapshot().session_eviction_secs;
        if eviction_secs == 0 {
            return;
        }
        let eviction_ms = (eviction_secs as i64).saturating_mul(1000);
        let now_ms = Utc::now().timestamp_millis();

        let to_evict: Vec<SessionId> = self
            .actors
            .iter()
            .filter(|entry| entry.value().is_idle_for_eviction(now_ms, eviction_ms))
            .map(|entry| entry.key().clone())
            .collect();

        for sid in to_evict {
            if self.count_running_subagents(&sid).await > 0 {
                continue;
            }
            debug!(session_id = %sid, "evicting idle session actor");
            self.stop_actor(&sid, false).await;
        }
    }

    fn build_subagent_summary(&self, stored: &StoredSession) -> SubagentSummary {
        if let Some(handle) = self.get_live_actor(&stored.id)
            && let Some(live_sum) = handle.subagent_summary()
        {
            return live_sum;
        }
        SubagentSummary {
            id: stored.id.clone(),
            node_id: stored.node_id.clone(),
            r#ref: stored
                .subagent_ref
                .clone()
                .unwrap_or_else(|| stored.id.0.clone()),
            name: stored
                .subagent_name
                .clone()
                .unwrap_or_else(|| stored.title.clone()),
            r#type: stored.subagent_type.clone(),
            cwd: Some(stored.cwd.clone()),
            model: Some(format!("{}/{}", stored.model_provider, stored.model_id)),
            thinking: Some(stored.thinking_level.clone()),
            status: SubagentStatus::Stopped,
            current_tool: None,
            turns: 0,
            tokens: stored.usage.total(),
            started_at: stored.created_at,
            active_ms: 0,
            run_started_at: None,
        }
    }

    fn build_session_summary(
        &self,
        stored: &StoredSession,
        subagents: Vec<SubagentSummary>,
        scopes: &ScopesConfig,
        catalog: &ModelCatalog,
    ) -> SessionSummary {
        let scope = resolve_scope(scopes, &stored.cwd);
        let scope_label = scope.map(|s| s.label.clone());
        let scope_root = scope.and_then(|s| s.roots.first().cloned());

        if let Some(handle) = self.get_live_actor(&stored.id)
            && let Some(v) = handle.live_view()
        {
            let active_work = handle.has_active_work()
                || subagents
                    .iter()
                    .any(|s| matches!(s.status, SubagentStatus::Starting | SubagentStatus::Running));
            return SessionSummary {
                id: v.meta.id,
                node_id: v.meta.node_id,
                parent_session_id: v.meta.parent_session_id,
                parent_node_id: stored.parent_node_id.clone(),
                cwd: v.meta.cwd,
                title: v.meta.title,
                status: v.status,
                lifecycle: v.meta.lifecycle,
                archive_reason: v.meta.archive_reason,
                attention: v.attention,
                attention_at: v.attention_at,
                active_work,
                paused_for_restart: v.paused_for_restart,
                scope_label: v.meta.scope_label.or(scope_label),
                scope_root: v.meta.scope_root.or(scope_root),
                model: v.model,
                thinking_level: v.thinking_level,
                last_seq: handle.last_seq().max(stored.last_seq),
                last_seen_seq: v.last_seen_seq,
                created_at: v.created_at,
                updated_at: v.updated_at.max(stored.updated_at),
                subagents,
            };
        }

        let (model_ref, levels, _) =
            resolve_model_display(catalog, &stored.model_provider, &stored.model_id);
        let thinking_level = clamp_thinking_level(&levels, &stored.thinking_level);
        let status = match stored.lifecycle {
            SessionLifecycle::Archived => SessionStatus::Stopped,
            SessionLifecycle::Active => SessionStatus::Saved,
        };
        let active_work = subagents
            .iter()
            .any(|s| matches!(s.status, SubagentStatus::Starting | SubagentStatus::Running));

        SessionSummary {
            id: stored.id.clone(),
            node_id: stored.node_id.clone(),
            parent_session_id: stored.parent_session_id.clone(),
            parent_node_id: stored.parent_node_id.clone(),
            cwd: stored.cwd.clone(),
            title: stored.title.clone(),
            status,
            lifecycle: stored.lifecycle,
            archive_reason: stored.archive_reason.clone(),
            attention: stored.attention,
            attention_at: stored.attention_at,
            active_work,
            paused_for_restart: false,
            scope_label,
            scope_root,
            model: model_ref,
            thinking_level,
            last_seq: stored.last_seq,
            last_seen_seq: stored.last_seen_seq,
            created_at: stored.created_at,
            updated_at: stored.updated_at,
            subagents,
        }
    }

    async fn build_dormant_snapshot(&self, stored: StoredSession) -> DoorResult<SessionSnapshot> {
        let cfg = self.config_snapshot();
        let scopes = self.scopes_snapshot();
        let catalog = self.catalog_snapshot();

        let scope = resolve_scope(&scopes, &stored.cwd);
        let scope_label = scope.map(|s| s.label.clone());
        let scope_root = scope.and_then(|s| s.roots.first().cloned());

        let (model_ref, thinking_levels, context_window) =
            resolve_model_display(&catalog, &stored.model_provider, &stored.model_id);
        let thinking_level = clamp_thinking_level(&thinking_levels, &stored.thinking_level);

        let entries = self.store.get_active_branch_async(stored.id.clone()).await?;
        let last_ctx = last_turn_context_tokens(&entries);
        let stats = compute_session_stats(
            &entries,
            &stored.usage,
            stored.cost_usd,
            last_ctx,
            context_window,
        );

        let subagents = self.list_subagent_summaries(&stored.id).await?;
        let bg_tasks = self.store.list_bg_tasks_async(stored.id.clone()).await?;
        let mcp_servers = self.mcp.list_statuses(Some(&stored.cwd));

        let skills = crate::actor::skills_with_builtins(&self.scan_skills(&stored.cwd, scope).await);

        let draft = catalog.to_draft_models_response(&cfg);
        let models: Vec<ModelRef> = draft.models.into_iter().map(|m| m.model).collect();

        let status = match stored.lifecycle {
            SessionLifecycle::Archived => SessionStatus::Stopped,
            SessionLifecycle::Active => SessionStatus::Saved,
        };

        Ok(SessionSnapshot {
            meta: SessionMeta {
                id: stored.id,
                node_id: stored.node_id,
                cwd: stored.cwd,
                title: stored.title,
                lifecycle: stored.lifecycle,
                archive_reason: stored.archive_reason,
                scope_label,
                scope_root,
                parent_session_id: stored.parent_session_id,
            },
            status,
            model: model_ref,
            thinking_level,
            thinking_levels,
            is_streaming: false,
            is_compacting: false,
            paused_for_restart: false,
            last_seq: stored.last_seq,
            entries,
            models,
            queue: Vec::new(),
            statuses: Vec::new(),
            widgets: Vec::new(),
            subagents,
            background_tasks: bg_tasks,
            skills,
            mcp_servers,
            stats,
            active_dialog: None,
        })
    }
}

#[async_trait]
impl NodePort for NodeRuntime {
    fn node_id(&self) -> &NodeId {
        &self.node_id
    }

    async fn list_sessions(&self) -> DoorResult<Vec<SessionSummary>> {
        let all = self.store.list_sessions_async().await?;
        let scopes = self.scopes_snapshot();
        let catalog = self.catalog_snapshot();

        let mut subs_by_parent: HashMap<SessionId, Vec<SubagentSummary>> = HashMap::new();
        let mut top_level: Vec<StoredSession> = Vec::new();

        for s in all {
            if let Some(ref parent_id) = s.parent_session_id {
                subs_by_parent
                    .entry(parent_id.clone())
                    .or_default()
                    .push(self.build_subagent_summary(&s));
            } else {
                top_level.push(s);
            }
        }

        let mut summaries = Vec::with_capacity(top_level.len());
        for s in top_level {
            let subs = subs_by_parent.remove(&s.id).unwrap_or_default();
            summaries.push(self.build_session_summary(&s, subs, &scopes, &catalog));
        }

        Ok(summaries)
    }

    async fn create_session(&self, req: CreateSessionRequest) -> DoorResult<SessionSummary> {
        let cfg = self.config_snapshot();
        let scopes = self.scopes_snapshot();
        let catalog = self.catalog_snapshot();

        let raw_cwd = req.cwd.trim();
        let cwd = if raw_cwd.is_empty() {
            home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .display()
                .to_string()
        } else {
            expand_home(raw_cwd).display().to_string()
        };

        let scope = resolve_scope(&scopes, &cwd);

        let (provider, model_id) = resolve_provider_model(
            &catalog,
            &cfg,
            req.provider.as_deref(),
            req.model_id.as_deref(),
        )
        .unwrap_or_else(|| {
            let p = req
                .provider
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&cfg.default_provider);
            (p.to_string(), cfg.default_model.clone())
        });

        let raw_thinking = req
            .thinking_level
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&cfg.default_thinking_level);
        let (_, levels, _) = resolve_model_display(&catalog, &provider, &model_id);
        let thinking_level = clamp_thinking_level(&levels, raw_thinking);

        let mut rec = NewSessionRecord::new(&cwd, &provider, &model_id);
        rec.node_id = self.node_id.clone();
        rec.scope_id = scope.map(|s| s.id.clone());
        rec.title = req.title.unwrap_or_default();
        rec.thinking_level = thinking_level;

        let stored = self.store.create_session_async(rec).await?;
        let handle = self.spawn_actor_with_template(stored.clone(), None).await?;

        let has_initial_msg = req
            .initial_message
            .as_deref()
            .is_some_and(|m| !m.trim().is_empty());
        if has_initial_msg || !req.initial_images.is_empty() {
            let _ = handle
                .send_action(SessionAction::Send {
                    message: req.initial_message.unwrap_or_default(),
                    images: req.initial_images,
                    client_id: format!("init-{}", Uuid::new_v4()),
                    mode: None,
                    files: Vec::new(),
                })
                .await?;
        }

        let summary = self.build_session_summary(&stored, Vec::new(), &scopes, &catalog);
        self.notify_catalog_changed();
        Ok(summary)
    }

    async fn get_snapshot(&self, session_id: &SessionId) -> DoorResult<SessionSnapshot> {
        if let Some(handle) = self.get_live_actor(session_id) {
            return handle.snapshot().await;
        }
        let stored = self
            .store
            .get_session_async(session_id.clone())
            .await?
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        self.build_dormant_snapshot(stored).await
    }

    async fn subscribe_session(
        &self,
        session_id: &SessionId,
        from_seq: Option<u64>,
    ) -> DoorResult<(SessionSnapshot, BoxStream<'static, SessionEvent>)> {
        if let Some(handle) = self.get_live_actor(session_id) {
            return handle.subscribe(from_seq).await;
        }

        let stored = self
            .store
            .get_session_async(session_id.clone())
            .await?
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;

        if stored.lifecycle == SessionLifecycle::Archived {
            let snapshot = self.build_dormant_snapshot(stored).await?;
            return Ok((snapshot, stream::empty().boxed()));
        }

        let (handle, _) = self.ensure_actor(session_id).await?;
        handle.subscribe(from_seq).await
    }

    async fn subscribe_catalog(&self) -> DoorResult<BoxStream<'static, Vec<SessionSummary>>> {
        let rx = self.catalog_tx.subscribe();
        let stream = BroadcastStream::new(rx)
            .filter_map(|item| async move { item.ok() })
            .boxed();
        Ok(stream)
    }

    async fn send_action(
        &self,
        session_id: &SessionId,
        action: SessionAction,
    ) -> DoorResult<ActionAck> {
        let stored = self
            .store
            .get_session_async(session_id.clone())
            .await?
            .ok_or_else(|| DoorError::NotFound(format!("session {session_id}")))?;
        if matches!(action, SessionAction::RegenerateTitle) {
            if stored.parent_session_id.is_some() {
                return Err(DoorError::InvalidArgument(
                    "cannot regenerate title for a subagent session".to_string(),
                ));
            }
            self.regenerate_session_title(session_id).await?;
            return Ok(ActionAck::ok(None));
        }
        if stored.lifecycle == SessionLifecycle::Archived {
            return Err(DoorError::Conflict(format!(
                "session {session_id} is archived; reopen it before sending actions"
            )));
        }

        let (handle, _) = self.ensure_actor(session_id).await?;
        handle.send_action(action).await
    }

    async fn mark_seen(&self, session_id: &SessionId) -> DoorResult<()> {
        if let Some(handle) = self.get_live_actor(session_id) {
            handle.send_command(SessionCommand::MarkSeen)?;
        } else {
            self.store
                .mark_session_seen_async(session_id.clone())
                .await?;
            self.notify_catalog_changed();
        }
        Ok(())
    }

    async fn archive_session(
        &self,
        session_id: &SessionId,
        reason: Option<String>,
        force: bool,
    ) -> DoorResult<SessionSummary> {
        let running_subs = self.count_running_subagents(session_id).await;
        let (is_streaming, is_compacting, running_bg) = self
            .get_live_actor(session_id)
            .and_then(|h| h.live_view())
            .map(|v| {
                (
                    v.is_streaming,
                    v.is_compacting,
                    v.background_tasks.iter().filter(|t| t.running).count(),
                )
            })
            .unwrap_or((false, false, 0));

        if !force && (is_streaming || is_compacting || running_subs > 0 || running_bg > 0) {
            return Err(DoorError::ActiveWork(format!(
                "cannot archive session {session_id}: streaming={is_streaming}, compacting={is_compacting}, running_subagents={running_subs}, running_bg={running_bg}; pass force=true"
            )));
        }

        if force {
            let _ = self.agent_bus.stop(session_id, None).await;
        }

        self.stop_actor(session_id, force).await;

        self.store
            .update_session_lifecycle_async(
                session_id.clone(),
                SessionLifecycle::Archived,
                reason,
            )
            .await?;

        self.finalize_lifecycle_change(session_id).await
    }

    async fn reopen_session(&self, session_id: &SessionId) -> DoorResult<SessionSummary> {
        self.store
            .update_session_lifecycle_async(session_id.clone(), SessionLifecycle::Active, None)
            .await?;
        self.finalize_lifecycle_change(session_id).await
    }

    async fn get_scopes(&self) -> DoorResult<ScopesResponse> {
        let scopes = self.scopes_snapshot();
        Ok(build_scopes_response(&scopes))
    }

    async fn get_models(&self) -> DoorResult<DraftModelsResponse> {
        let catalog = self.catalog_snapshot();
        let cfg = self.config_snapshot();
        Ok(catalog.to_draft_models_response(&cfg))
    }

    async fn list_folders(&self, path: Option<&str>) -> DoorResult<FolderListing> {
        let scopes = self.scopes_snapshot();
        workspace::list_folders(path, &scopes).await
    }

    async fn search_folders(&self, query: &str) -> DoorResult<FolderSearchResponse> {
        let scopes = self.scopes_snapshot();
        workspace::search_folders(query, &scopes).await
    }

    async fn files_tree(&self, dir: &str, include_hidden: bool) -> DoorResult<FileTreeResponse> {
        workspace::list_file_tree(dir, include_hidden).await
    }

    async fn files_search(&self, root: &str, query: &str) -> DoorResult<FileSearchResponse> {
        workspace::search_workspace_files(root, query).await
    }

    async fn files_content(
        &self,
        path: &str,
        base_dir: Option<&str>,
    ) -> DoorResult<FileContentResponse> {
        workspace::read_file_preview(path, base_dir).await
    }

    async fn files_raw(&self, path: &str, base_dir: Option<&str>) -> DoorResult<RawFileData> {
        workspace::read_raw_file(path, base_dir).await
    }

    async fn files_watch(&self, dir: &str) -> DoorResult<BoxStream<'static, FileWatchEvent>> {
        let rx = workspace::watch_directory(dir)?;
        Ok(UnboundedReceiverStream::new(rx).boxed())
    }

    async fn git_status(&self, dir: &str) -> DoorResult<GitStatusResponse> {
        workspace::get_git_status(dir).await
    }

    async fn git_diff(&self, dir: &str, file_path: &str) -> DoorResult<GitDiffResponse> {
        workspace::get_git_diff(dir, file_path).await
    }

    async fn read_blob(&self, hash: &BlobHash) -> DoorResult<(Vec<u8>, String)> {
        self.store.get_blob_async(hash.clone()).await
    }

    async fn search_entries(&self, query: &str, limit: usize) -> DoorResult<Vec<Entry>> {
        self.store.search_entries_async(query.to_string(), limit).await
    }

    async fn restart_status(&self) -> DoorResult<RestartStatus> {
        Ok(self.build_restart_status())
    }

    async fn request_restart(&self, kill_bg: bool) -> DoorResult<RestartStatus> {
        let _guard = self.drain_lock.lock().await;
        if self.restart_ready_exit.load(Ordering::SeqCst) {
            return Ok(self.build_restart_status());
        }

        let already_draining = self.draining.swap(true, Ordering::SeqCst);
        if !already_draining {
            if let Ok(mut ts) = self.restart_requested_at.lock() {
                *ts = Some(Utc::now().timestamp_millis());
            }
            if let Some(rt) = self.self_weak.upgrade() {
                let handle = tokio::spawn(async move {
                    loop {
                        let notified = rt.barrier_notify.notified();
                        if !rt.is_draining() {
                            return;
                        }
                        if rt.collect_restart_blockers().is_empty() {
                            tokio::time::sleep(DRAIN_FINALIZE_GRACE).await;
                            if !rt.is_draining() {
                                return;
                            }
                            match rt.finalize_restart_checkpoint().await {
                                Ok(true) => return,
                                Ok(false) => {}
                                Err(err) => {
                                    warn!(error = %err, "failed to persist restart checkpoint");
                                }
                            }
                        }
                        tokio::select! {
                            _ = notified => {}
                            _ = rt.shutdown_cancel.cancelled() => return,
                            _ = tokio::time::sleep(DRAIN_POLL_FALLBACK) => {}
                        }
                    }
                });
                if let Ok(mut slot) = self.drain_task.lock()
                    && let Some(prev) = slot.replace(handle)
                {
                    prev.abort();
                }
            }
        }

        if kill_bg {
            let handles: Vec<Arc<SessionHandle>> =
                self.actors.iter().map(|e| Arc::clone(e.value())).collect();
            for handle in handles {
                let _ = handle.stop_all_bg().await;
            }
            self.notify_barrier();
        }

        Ok(self.build_restart_status())
    }

    async fn cancel_restart(&self) -> DoorResult<RestartStatus> {
        let _guard = self.drain_lock.lock().await;
        if self.restart_ready_exit.load(Ordering::SeqCst) {
            return Err(DoorError::Conflict(
                "restart is already finalizing".to_string(),
            ));
        }
        if let Ok(mut slot) = self.drain_task.lock()
            && let Some(handle) = slot.take()
        {
            handle.abort();
        }
        let was_draining = self.draining.swap(false, Ordering::SeqCst);
        if let Ok(mut ts) = self.restart_requested_at.lock() {
            *ts = None;
        }
        if was_draining {
            let handles: Vec<Arc<SessionHandle>> =
                self.actors.iter().map(|e| Arc::clone(e.value())).collect();
            for handle in handles {
                handle.resume_after_drain_cancel();
            }
        }
        Ok(self.build_restart_status())
    }
}

fn reload_toml_slot<T: DeserializeOwned>(path: &Path, slot: &RwLock<T>, label: &str) {
    if !path.is_file() {
        return;
    }
    match std::fs::read_to_string(path)
        .map_err(|e| e.to_string())
        .and_then(|raw| toml::from_str::<T>(&raw).map_err(|e| e.to_string()))
    {
        Ok(parsed) => {
            if let Ok(mut guard) = slot.write() {
                *guard = parsed;
            }
        }
        Err(err) => {
            warn!(path = %path.display(), error = %err, "failed to reload {label}");
        }
    }
}

pub(crate) fn scope_agents_dirs(scope: Option<&ScopeConfig>) -> Vec<PathBuf> {
    scope
        .map(|s| s.agents_dirs.iter().map(|d| expand_home(d)).collect())
        .unwrap_or_default()
}

/// Resolves an explicit `(provider, model)` pair or model alias via `ModelCatalog`.
/// Returns `None` when no non-empty model identifier was supplied.
pub(crate) fn resolve_provider_model(
    catalog: &ModelCatalog,
    cfg: &DoorConfig,
    provider: Option<&str>,
    model: Option<&str>,
) -> Option<(String, String)> {
    let p = provider.map(str::trim).filter(|s| !s.is_empty());
    let m = model.map(str::trim).filter(|s| !s.is_empty())?;
    match p {
        Some(prov) => Some((prov.to_string(), m.to_string())),
        None => Some(catalog.resolve_alias(cfg, m)),
    }
}
