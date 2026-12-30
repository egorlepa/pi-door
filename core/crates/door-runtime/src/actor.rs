use crate::adapters::{StoreBlobSink, persist_image_blocks};
use crate::agent_bus::{
    AgentListTool, AgentSendTool, AgentSpawnTool, AgentStopTool, discover_agent_templates,
    render_agents_section, render_nodes_section,
};
use crate::background::{BgStopTool, MonitorTool, ProcessSupervisor, truncate_utf8};
use crate::prompt::{
    DynamicSections, build_fixed_prefix, build_project_context,
    build_trimmed_compaction_transcript, compile_messages, diff_tail_sections,
    estimate_entry_tokens, extract_compaction_summary, find_compaction_keep_from,
    latest_compaction_index, load_auto_title_prompt, load_compaction_prompt,
    prefix_inputs_for_session, render_deferred_tools_section, strip_xml_blocks_ci,
    visible_branch_entries,
};
use crate::runtime::{NodeRuntime, resolve_provider_model, scope_agents_dirs};
use crate::system_tools::{PendingArchiveSlot, SessionArchiveTool, SessionReadTool, SessionSearchTool, WebSearchTool, collect_text_stream};
use chrono::Utc;
use door_ext::{
    BeforeTurnContext, SessionLuaRuntime, SessionStartContext, ToolCallContext, ToolCallDecision,
    ToolResultContext,
};
use door_llm::{ModelCatalog, clamp_thinking_level};
use door_mcp::{
    ListMcpResourceTemplatesTool, ListMcpResourcesTool, ReadMcpResourceTool, ToolSearchTool,
    parse_mcp_tool_name,
};
use door_proto::{
    ActionAck, AgentSendMode, AttachedFile, BackgroundTaskSummary, ContentBlock, ContextUsage,
    DialogResponse, DoorConfig, DoorError, DoorResult, Entry, EntryId, EntryPayload,
    ExtensionUiStatus, ExtensionUiWidget, HarnessEvent, LlmMessage, LlmRole, LlmStreamEvent,
    McpAction, McpServerStatus, ModelRef, MsgId, NodeId, QueuedPromptItem, RestartBlocker, SessionAction,
    SessionAttention, SessionCommand, SessionDialog, UserSkill,
    SessionEvent, SessionEventPayload, SessionId, SessionLifecycle, SessionMeta, SessionSnapshot,
    SessionStats, SessionStatus, SkillSummary, StopReason, StreamDelta, SubagentStatus,
    SubagentSummary, TokenUsage, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
};
use door_store::StoredSession;
use door_tools::{
    BashTool, OutputGuard, ReadTool, SkillRegistry, SkillTool,
    collect_environment_section, resolve_scope,
};
use futures::StreamExt;
use futures::stream::FuturesUnordered;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use uuid::Uuid;

const EVENT_BROADCAST_CAPACITY: usize = 512;
const MCP_INIT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) enum QueuedPayload {
    User {
        text: String,
        #[serde(default)]
        images: Vec<ContentBlock>,
        #[serde(default)]
        skill: Option<UserSkill>,
        #[serde(default)]
        files: Vec<AttachedFile>,
    },
    HarnessEvent {
        event: HarnessEvent,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct QueuedEntry {
    pub(crate) id: String,
    pub(crate) mode: String,
    pub(crate) payload: QueuedPayload,
    #[serde(default)]
    pub(crate) msg_id: Option<MsgId>,
    pub(crate) created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SessionCheckpoint {
    pub(crate) session_id: SessionId,
    pub(crate) resume_turn: bool,
    /// Stopped by the user: restore the queue, but start nothing.
    #[serde(default)]
    pub(crate) stopped: bool,
    #[serde(default)]
    pub(crate) pending_queue: Vec<QueuedEntry>,
}

pub(crate) enum CaptureCheckpointOutcome {
    Busy,
    Idle,
    Checkpoint(SessionCheckpoint),
}

impl QueuedEntry {
    fn is_user(&self) -> bool {
        matches!(self.payload, QueuedPayload::User { .. })
    }

    fn to_item(&self) -> Option<QueuedPromptItem> {
        match &self.payload {
            QueuedPayload::User {
                text,
                images,
                skill,
                files,
            } => Some(QueuedPromptItem {
                id: self.id.clone(),
                mode: self.mode.clone(),
                text: text.clone(),
                skill: skill.clone(),
                files: files.clone(),
                images: images.clone(),
                image_count: images.len(),
                created_at: self.created_at,
            }),
            QueuedPayload::HarnessEvent { .. } => None,
        }
    }
}

/// Shared read-friendly live view of an active `SessionActor`.
#[derive(Debug, Clone)]
pub(crate) struct SessionLiveView {
    pub meta: SessionMeta,
    pub status: SessionStatus,
    pub model: ModelRef,
    pub thinking_level: String,
    pub thinking_levels: Vec<String>,
    pub is_streaming: bool,
    pub is_compacting: bool,
    pub last_seen_seq: u64,
    pub attention: SessionAttention,
    pub attention_at: Option<i64>,
    pub queue: Vec<QueuedPromptItem>,
    pub statuses: Vec<ExtensionUiStatus>,
    pub widgets: Vec<ExtensionUiWidget>,
    pub subagents: Vec<SubagentSummary>,
    pub background_tasks: Vec<BackgroundTaskSummary>,
    pub skills: Vec<SkillSummary>,
    pub mcp_servers: Vec<McpServerStatus>,
    pub stats: SessionStats,
    pub active_dialog: Option<SessionDialog>,
    pub current_tool: Option<String>,
    pub turns: u32,
    pub active_ms: u64,
    pub run_started_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_activity_at: i64,
    pub parent_node_id: Option<NodeId>,
    pub subagent_ref: Option<String>,
    pub subagent_name: Option<String>,
    pub subagent_type: Option<String>,
    pub paused_for_restart: bool,
    pub pending_notices: Vec<SessionEvent>,
}

enum InternalEvent {
    TurnFinished {
        stop_reason: StopReason,
        final_text: String,
        is_error: bool,
        aborted: bool,
        paused_for_restart: bool,
        elapsed_ms: u64,
        last_context_tokens: Option<u64>,
        context_window: usize,
    },
    CompactionFinished {
        error: Option<String>,
    },
    TitleUpdated {
        title: String,
        expected_provisional: Option<String>,
    },
    Notice {
        level: String,
        message: String,
    },
    BackgroundTasksChanged(Vec<BackgroundTaskSummary>),
    RefreshSubagents,
    OAuthFinished {
        dialog_id: String,
        server_name: String,
        error: Option<String>,
    },
    CaptureCheckpoint(oneshot::Sender<CaptureCheckpointOutcome>),
    ResumeAfterDrainCancel,
    ResumeFromCheckpoint {
        resume_turn: bool,
        stopped: bool,
        pending_queue: Vec<QueuedEntry>,
    },
    StopAllBg(oneshot::Sender<usize>),
}

type ActionEnvelope = (SessionAction, oneshot::Sender<DoorResult<ActionAck>>);

/// Cheaply cloneable handle to a live `SessionActor`.
#[derive(Clone)]
pub struct SessionHandle {
    pub session_id: SessionId,
    cmd_tx: mpsc::UnboundedSender<SessionCommand>,
    action_tx: mpsc::UnboundedSender<ActionEnvelope>,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    event_tx: broadcast::Sender<SessionEvent>,
    seq: Arc<AtomicU64>,
    live: Arc<RwLock<SessionLiveView>>,
    shutdown_rx: watch::Receiver<bool>,
    runtime: Weak<NodeRuntime>,
}

impl std::fmt::Debug for SessionHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionHandle")
            .field("session_id", &self.session_id)
            .finish()
    }
}

impl SessionHandle {
    pub fn send_command(&self, cmd: SessionCommand) -> DoorResult<()> {
        self.cmd_tx
            .send(cmd)
            .map_err(|_| DoorError::Conflict(format!("session actor {} stopped", self.session_id)))
    }

    pub async fn send_action(&self, action: SessionAction) -> DoorResult<ActionAck> {
        let (tx, rx) = oneshot::channel();
        self.action_tx
            .send((action, tx))
            .map_err(|_| DoorError::Conflict(format!("session actor {} stopped", self.session_id)))?;
        rx.await
            .map_err(|_| DoorError::Internal(format!("session actor {} closed", self.session_id)))?
    }

    pub fn notify_refresh_subagents(&self) {
        let _ = self.internal_tx.send(InternalEvent::RefreshSubagents);
    }

    pub async fn wait_stopped(&self, timeout: Duration) -> bool {
        let mut rx = self.shutdown_rx.clone();
        if *rx.borrow() {
            return true;
        }
        let fut = async move {
            loop {
                if *rx.borrow() {
                    return true;
                }
                if rx.changed().await.is_err() {
                    return true;
                }
            }
        };
        tokio::time::timeout(timeout, fut).await.unwrap_or(false)
    }

    pub fn status(&self) -> SessionStatus {
        self.live
            .read()
            .map(|v| v.status)
            .unwrap_or(SessionStatus::Stopped)
    }

    pub fn is_idle_for_eviction(&self, now_ms: i64, eviction_ms: i64) -> bool {
        if self.event_tx.receiver_count() > 0 {
            return false;
        }
        let Ok(v) = self.live.read() else {
            return false;
        };
        if v.is_streaming
            || v.is_compacting
            || v.paused_for_restart
            || v.active_dialog.is_some()
            || !v.queue.is_empty()
            || v.background_tasks.iter().any(|t| t.running)
            || v.subagents
                .iter()
                .any(|s| matches!(s.status, SubagentStatus::Starting | SubagentStatus::Running))
        {
            return false;
        }
        now_ms.saturating_sub(v.last_activity_at) >= eviction_ms
    }

    pub fn is_empty_conversation(&self) -> bool {
        if self.seq.load(Ordering::SeqCst) > 0 {
            return false;
        }
        let Ok(v) = self.live.read() else {
            return false;
        };
        v.meta.parent_session_id.is_none()
            && v.meta.lifecycle == SessionLifecycle::Active
            && v.stats.total_messages == 0
            && !v.is_streaming
            && !v.is_compacting
            && !v.paused_for_restart
            && v.queue.is_empty()
            && v.active_dialog.is_none()
            && v.subagents.is_empty()
            && v.background_tasks.is_empty()
    }

    pub fn has_active_work(&self) -> bool {
        let Ok(v) = self.live.read() else {
            return false;
        };
        v.is_streaming
            || v.is_compacting
            || v.paused_for_restart
            || v.background_tasks.iter().any(|t| t.running)
            || v.subagents
                .iter()
                .any(|s| matches!(s.status, SubagentStatus::Starting | SubagentStatus::Running))
    }

    pub fn running_bg_count(&self) -> usize {
        self.live
            .read()
            .map(|v| v.background_tasks.iter().filter(|t| t.running).count())
            .unwrap_or(0)
    }

    pub fn is_paused_for_restart(&self) -> bool {
        self.live
            .read()
            .map(|v| v.paused_for_restart)
            .unwrap_or(false)
    }

    pub fn restart_blocker(&self) -> Option<RestartBlocker> {
        let Ok(v) = self.live.read() else {
            return None;
        };
        let mut reasons = Vec::new();
        if v.is_streaming {
            if let Some(ref tool) = v.current_tool {
                reasons.push(format!("round (tool: {tool})"));
            } else {
                reasons.push("round".to_string());
            }
        }
        if v.is_compacting {
            reasons.push("compaction".to_string());
        }
        for task in v.background_tasks.iter().filter(|t| t.running) {
            let cmd: String = task.command.chars().take(48).collect();
            reasons.push(format!("{}:{cmd}", task.kind));
        }
        if v.active_dialog.is_some() {
            reasons.push("dialog".to_string());
        }
        if reasons.is_empty() {
            None
        } else {
            Some(RestartBlocker {
                session_id: self.session_id.clone(),
                title: v.meta.title.clone(),
                reasons,
            })
        }
    }

    pub(crate) async fn capture_checkpoint(&self) -> CaptureCheckpointOutcome {
        let (tx, rx) = oneshot::channel();
        if self
            .internal_tx
            .send(InternalEvent::CaptureCheckpoint(tx))
            .is_err()
        {
            return CaptureCheckpointOutcome::Idle;
        }
        tokio::time::timeout(Duration::from_secs(2), rx)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(CaptureCheckpointOutcome::Busy)
    }

    pub(crate) fn update_title(&self, title: String) {
        let _ = self.internal_tx.send(InternalEvent::TitleUpdated {
            title,
            expected_provisional: None,
        });
    }

    pub(crate) fn resume_after_drain_cancel(&self) {
        let _ = self.internal_tx.send(InternalEvent::ResumeAfterDrainCancel);
    }

    pub(crate) fn resume_from_checkpoint(
        &self,
        resume_turn: bool,
        stopped: bool,
        pending_queue: Vec<QueuedEntry>,
    ) {
        let _ = self.internal_tx.send(InternalEvent::ResumeFromCheckpoint {
            resume_turn,
            stopped,
            pending_queue,
        });
    }

    pub(crate) async fn stop_all_bg(&self) -> usize {
        let (tx, rx) = oneshot::channel();
        if self.internal_tx.send(InternalEvent::StopAllBg(tx)).is_err() {
            return 0;
        }
        tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(0)
    }

    pub fn subagent_summary(&self) -> Option<SubagentSummary> {
        let v = self.live.read().ok()?;
        let status = if v.is_streaming || v.is_compacting {
            SubagentStatus::Running
        } else {
            match v.status {
                SessionStatus::Running => SubagentStatus::Running,
                SessionStatus::Idle => SubagentStatus::Idle,
                SessionStatus::Stopped | SessionStatus::Saved => SubagentStatus::Stopped,
            }
        };
        Some(SubagentSummary {
            id: v.meta.id.clone(),
            node_id: v.meta.node_id.clone(),
            r#ref: v
                .subagent_ref
                .clone()
                .unwrap_or_else(|| v.meta.id.0.clone()),
            name: v
                .subagent_name
                .clone()
                .unwrap_or_else(|| v.meta.title.clone()),
            r#type: v.subagent_type.clone(),
            cwd: Some(v.meta.cwd.clone()),
            model: Some(format!("{}/{}", v.model.provider, v.model.id)),
            thinking: Some(v.thinking_level.clone()),
            status,
            current_tool: v.current_tool.clone(),
            turns: v.turns,
            tokens: v.stats.tokens.total(),
            started_at: v.created_at,
            active_ms: v.active_ms,
            run_started_at: v.run_started_at,
        })
    }

    pub(crate) fn live_view(&self) -> Option<SessionLiveView> {
        self.live.read().ok().map(|v| v.clone())
    }

    pub fn last_seq(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }

    pub async fn snapshot(&self) -> DoorResult<SessionSnapshot> {
        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;
        let full_entries = rt
            .store()
            .get_active_branch_async(self.session_id.clone())
            .await?;
        let last_seq = full_entries.last().map(|e| e.seq).unwrap_or(0);
        let entries = visible_branch_entries(&full_entries).to_vec();

        let catalog = rt.catalog_snapshot();
        let cfg = rt.config_snapshot();
        let draft = catalog.to_draft_models_response(&cfg);
        let models: Vec<ModelRef> = draft.models.into_iter().map(|m| m.model).collect();

        let view = self
            .live
            .read()
            .map_err(|_| DoorError::Internal("live state lock poisoned".to_string()))?
            .clone();

        Ok(SessionSnapshot {
            meta: view.meta,
            status: view.status,
            model: view.model,
            thinking_level: view.thinking_level,
            thinking_levels: view.thinking_levels,
            is_streaming: view.is_streaming,
            is_compacting: view.is_compacting,
            paused_for_restart: view.paused_for_restart,
            last_seq,
            entries,
            models,
            queue: view.queue,
            statuses: view.statuses,
            widgets: view.widgets,
            subagents: view.subagents,
            background_tasks: view.background_tasks,
            skills: view.skills,
            mcp_servers: view.mcp_servers,
            stats: view.stats,
            active_dialog: view.active_dialog,
        })
    }

    pub async fn subscribe(
        &self,
        from_seq: Option<u64>,
    ) -> DoorResult<(SessionSnapshot, BoxStream<'static, SessionEvent>)> {
        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;

        // Subscribe before reading snapshot/entries so no events are missed in the gap.
        let rx = self.event_tx.subscribe();
        let drained_notices = self
            .live
            .write()
            .map(|mut v| std::mem::take(&mut v.pending_notices))
            .unwrap_or_default();
        let snapshot = self.snapshot().await?;

        let mut replay_events: Vec<SessionEvent> = Vec::new();
        let mut max_replayed_seq = from_seq.unwrap_or(snapshot.last_seq);

        if let Some(since) = from_seq
            && since < snapshot.last_seq
        {
            for entry in snapshot.entries.iter().filter(|e| e.seq > since).cloned() {
                if entry.seq > max_replayed_seq {
                    max_replayed_seq = entry.seq;
                }
                replay_events.push(SessionEvent {
                    session_id: self.session_id.clone(),
                    seq: entry.seq,
                    ts: entry.created_at,
                    payload: SessionEventPayload::EntryAppended { entry },
                });
            }
        }
        replay_events.extend(drained_notices);

        struct SubscriberActivityGuard(Arc<RwLock<SessionLiveView>>);
        impl Drop for SubscriberActivityGuard {
            fn drop(&mut self) {
                if let Ok(mut v) = self.0.write() {
                    v.last_activity_at = Utc::now().timestamp_millis();
                }
            }
        }
        let activity_guard = Arc::new(SubscriberActivityGuard(Arc::clone(&self.live)));
        let session_id = self.session_id.clone();
        let store = rt.store().clone();
        let bstream = BroadcastStream::new(rx);
        let live_stream = stream::unfold(
            (bstream, max_replayed_seq, false),
            move |(mut bs, mut max_seq, ended)| {
                let sid = session_id.clone();
                let st = store.clone();
                let _activity_guard = Arc::clone(&activity_guard);
                async move {
                    if ended {
                        return None;
                    }
                    loop {
                        match bs.next().await? {
                            Ok(ev) => {
                                match ev.payload {
                                    SessionEventPayload::EntryAppended { ref entry } => {
                                        if entry.seq <= max_seq {
                                            continue;
                                        }
                                        max_seq = entry.seq;
                                    }
                                    SessionEventPayload::EntriesReplaced { ref entries } => {
                                        let seq = entries.last().map(|e| e.seq).unwrap_or(ev.seq);
                                        if seq <= max_seq {
                                            continue;
                                        }
                                        max_seq = seq;
                                    }
                                    _ => {}
                                }
                                return Some((ev, (bs, max_seq, false)));
                            }
                            Err(BroadcastStreamRecvError::Lagged(_)) => {
                                // Never silently drop events: emit a fresh EntriesReplaced resync
                                // from SQLite, or terminate cleanly so the SSE client reconnects.
                                match st.get_active_branch_async(sid.clone()).await {
                                    Ok(full_entries) => {
                                        let seq = full_entries.last().map(|e| e.seq).unwrap_or(0);
                                        let entries = visible_branch_entries(&full_entries).to_vec();
                                        if seq > max_seq {
                                            max_seq = seq;
                                        }
                                        let resync = SessionEvent {
                                            session_id: sid.clone(),
                                            seq,
                                            ts: Utc::now().timestamp_millis(),
                                            payload: SessionEventPayload::EntriesReplaced {
                                                entries,
                                            },
                                        };
                                        return Some((resync, (bs, max_seq, false)));
                                    }
                                    Err(_) => return None,
                                }
                            }
                        }
                    }
                }
            },
        );

        let combined = stream::iter(replay_events).chain(live_stream).boxed();
        Ok((snapshot, combined))
    }
}

#[derive(Clone)]
struct SessionEmitter {
    session_id: SessionId,
    event_tx: broadcast::Sender<SessionEvent>,
    seq: Arc<AtomicU64>,
    live: Arc<RwLock<SessionLiveView>>,
}

impl SessionEmitter {
    fn touch_activity(&self) {
        if let Ok(mut v) = self.live.write() {
            v.last_activity_at = Utc::now().timestamp_millis();
        }
    }

    fn current_cwd(&self) -> String {
        self.live
            .read()
            .map(|v| v.meta.cwd.clone())
            .unwrap_or_default()
    }

    fn emit(&self, payload: SessionEventPayload) {
        let _ = self.event_tx.send(SessionEvent {
            session_id: self.session_id.clone(),
            seq: self.seq.load(Ordering::SeqCst),
            ts: Utc::now().timestamp_millis(),
            payload,
        });
    }

    fn emit_notice(&self, level: impl Into<String>, message: impl Into<String>) {
        let ev = SessionEvent {
            session_id: self.session_id.clone(),
            seq: self.seq.load(Ordering::SeqCst),
            ts: Utc::now().timestamp_millis(),
            payload: SessionEventPayload::Notice {
                level: level.into(),
                message: message.into(),
            },
        };
        if let Ok(mut v) = self.live.write() {
            if self.event_tx.receiver_count() > 0 {
                let _ = self.event_tx.send(ev);
            } else {
                if v.pending_notices.len() >= 8 {
                    v.pending_notices.remove(0);
                }
                v.pending_notices.push(ev);
            }
        } else {
            let _ = self.event_tx.send(ev);
        }
    }

    fn emit_entry(&self, entry: Entry) {
        let seq = entry.seq;
        let ts = entry.created_at;
        self.seq.fetch_max(seq, Ordering::SeqCst);
        if let Ok(mut v) = self.live.write() {
            v.updated_at = ts;
            v.last_activity_at = ts;
        }
        let _ = self.event_tx.send(SessionEvent {
            session_id: self.session_id.clone(),
            seq,
            ts,
            payload: SessionEventPayload::EntryAppended { entry },
        });
    }

    fn emit_entries_replaced(&self, seq: u64, ts: i64, entries: Vec<Entry>) {
        self.seq.fetch_max(seq, Ordering::SeqCst);
        if let Ok(mut v) = self.live.write() {
            v.updated_at = ts;
            v.last_activity_at = ts;
        }
        let _ = self.event_tx.send(SessionEvent {
            session_id: self.session_id.clone(),
            seq,
            ts,
            payload: SessionEventPayload::EntriesReplaced { entries },
        });
    }

    async fn append_and_emit(
        &self,
        rt: &NodeRuntime,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> DoorResult<Option<Entry>> {
        let maybe_entry = rt
            .store()
            .append_entry_async(self.session_id.clone(), None, msg_id, payload)
            .await?;
        if let Some(ref entry) = maybe_entry {
            self.emit_entry(entry.clone());
        }
        Ok(maybe_entry)
    }

    fn emit_meta_updated(&self) {
        if let Ok(v) = self.live.read().map(|v| v.clone()) {
            self.emit(SessionEventPayload::SessionMetaUpdated {
                meta: v.meta,
                model: v.model,
                thinking_level: v.thinking_level,
                thinking_levels: v.thinking_levels,
                status: v.status,
                paused_for_restart: v.paused_for_restart,
            });
        }
    }

    fn sync_queue(&self, pending_queue: &Mutex<VecDeque<QueuedEntry>>) {
        let items: Vec<QueuedPromptItem> = pending_queue
            .lock()
            .map(|q| q.iter().filter_map(QueuedEntry::to_item).collect())
            .unwrap_or_default();
        if let Ok(mut v) = self.live.write() {
            v.queue = items.clone();
        }
        self.emit(SessionEventPayload::QueueUpdated { items });
    }

    fn refresh_mcp_statuses(&self, rt: &NodeRuntime, cwd: &str) {
        let statuses = rt.mcp().list_statuses(Some(cwd));
        if let Ok(mut v) = self.live.write() {
            v.mcp_servers = statuses.clone();
        }
        self.emit(SessionEventPayload::McpServersUpdated { servers: statuses });
    }

    fn refresh_mcp_statuses_if_changed(&self, rt: &NodeRuntime, cwd: &str) {
        let statuses = rt.mcp().list_statuses(Some(cwd));
        let changed = match self.live.write() {
            Ok(mut v) => {
                if v.mcp_servers == statuses {
                    false
                } else {
                    v.mcp_servers = statuses.clone();
                    true
                }
            }
            Err(_) => true,
        };
        if changed {
            self.emit(SessionEventPayload::McpServersUpdated { servers: statuses });
        }
    }

    async fn recompute_stats(
        &self,
        rt: &NodeRuntime,
        last_context_tokens: Option<u64>,
        context_window_override: Option<usize>,
        branch_override: Option<&[Entry]>,
    ) {
        let owned_branch;
        let branch = match branch_override {
            Some(b) => b,
            None => match rt
                .store()
                .get_active_branch_async(self.session_id.clone())
                .await
            {
                Ok(b) => {
                    owned_branch = b;
                    &owned_branch
                }
                Err(_) => return,
            },
        };
        let Ok(Some(stored)) = rt
            .store()
            .get_session_async(self.session_id.clone())
            .await
        else {
            return;
        };
        let context_window = match context_window_override {
            Some(cw) => cw,
            None => {
                let catalog = rt.catalog_snapshot();
                resolve_model_display(&catalog, &stored.model_provider, &stored.model_id).2
            }
        };
        let stats = compute_session_stats(
            branch,
            &stored.usage,
            stored.cost_usd,
            last_context_tokens,
            context_window,
        );
        if let Ok(mut v) = self.live.write() {
            v.stats = stats.clone();
        }
        self.emit(SessionEventPayload::StatsUpdated { stats });
    }
}

struct ActiveTurn {
    cancel: CancellationToken,
    _handle: JoinHandle<()>,
}

pub(crate) fn skills_with_builtins(skills: &SkillRegistry) -> Vec<SkillSummary> {
    let mut out = skills.summaries();
    let builtins = [
        (
            "reload",
            "Reload configs, Lua hooks, skills, project context, and MCP",
        ),
        ("compact", "Compact conversation history"),
        ("archive", "Archive this session"),
    ];
    for (name, description) in builtins {
        if !out.iter().any(|s| s.path.is_none() && s.name == name) {
            out.push(SkillSummary {
                name: name.to_string(),
                description: description.to_string(),
                path: None,
            });
        }
    }
    out
}

/// Live in-process actor owning one session's mailbox, turn execution, Lua VM,
/// background process supervisor, and prompt-cache prefix.
pub struct SessionActor {
    session_id: SessionId,
    runtime: Weak<NodeRuntime>,
    cmd_rx: mpsc::UnboundedReceiver<SessionCommand>,
    action_rx: mpsc::UnboundedReceiver<ActionEnvelope>,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    internal_rx: mpsc::UnboundedReceiver<InternalEvent>,
    emitter: SessionEmitter,
    pending_queue: Arc<Mutex<VecDeque<QueuedEntry>>>,
    buffered_bg_events: Vec<HarnessEvent>,
    loaded_deferred: Arc<RwLock<HashSet<String>>>,
    fixed_system_prefix: String,
    project_context: Option<String>,
    subagent_template_body: Option<String>,
    mcp_ready_tx: Option<watch::Sender<bool>>,
    mcp_ready_rx: watch::Receiver<bool>,
    mcp_changes_rx: watch::Receiver<u64>,
    lua: Arc<SessionLuaRuntime>,
    skills: Arc<SkillRegistry>,
    supervisor: Arc<ProcessSupervisor>,
    pending_archive: PendingArchiveSlot,
    active_turn: Option<ActiveTurn>,
    active_compaction: Option<ActiveTurn>,
    pending_dialog_tx: Option<(String, oneshot::Sender<DialogResponse>)>,
    auto_title_triggered: bool,
    suppress_parent_notify_on_abort: bool,
    drain_after_abort: bool,
    /// The user stopped the session: nothing queued may start a turn until the user sends again.
    stopped: bool,
    paused_for_restart: bool,
    should_exit: bool,
    shutdown_tx: watch::Sender<bool>,
    last_context_tokens: Option<u64>,
    turn_index: u64,
}

impl SessionActor {
    /// Spawns a new `SessionActor` Tokio task and returns its `SessionHandle`.
    pub fn spawn(
        runtime: Arc<NodeRuntime>,
        stored: StoredSession,
        subagent_template_body: Option<String>,
    ) -> BoxFuture<'static, DoorResult<Arc<SessionHandle>>> {
        Box::pin(async move {
        let session_id = stored.id.clone();
        let cfg = runtime.config_snapshot();
        let scopes = runtime.scopes_snapshot();
        let catalog = runtime.catalog_snapshot();
        let store = runtime.store().clone();

        let scope = resolve_scope(&scopes, &stored.cwd);
        let scope_label = scope.map(|s| s.label.clone());
        let scope_root = scope.and_then(|s| s.roots.first().cloned());

        let (model_ref, thinking_levels, context_window) =
            resolve_model_display(&catalog, &stored.model_provider, &stored.model_id);
        let thinking_level = clamp_thinking_level(&thinking_levels, &stored.thinking_level);

        let entries = store
            .get_active_branch_async(session_id.clone())
            .await
            .unwrap_or_default();
        let last_context_tokens = last_turn_context_tokens(&entries);
        let stats = compute_session_stats(
            &entries,
            &stored.usage,
            stored.cost_usd,
            last_context_tokens,
            context_window,
        );

        let skills = Arc::new(runtime.scan_skills(&stored.cwd, scope).await);

        let mcp_servers = runtime.mcp().list_statuses(Some(&stored.cwd));
        let subagents = runtime
            .list_subagent_summaries(&session_id)
            .await
            .unwrap_or_default();
        let bg_tasks = store
            .list_bg_tasks_async(session_id.clone())
            .await
            .unwrap_or_default();

        let project_context = build_project_context(runtime.paths(), &stored.cwd, scope);
        let fixed_system_prefix = match stored
            .system_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(saved) => saved.to_string(),
            None => {
                let prefix_inputs = prefix_inputs_for_session(
                    stored.subagent_ref.as_deref(),
                    subagent_template_body.clone(),
                );
                let built = build_fixed_prefix(runtime.paths(), &prefix_inputs);
                if let Err(err) = store
                    .update_session_system_prompt_async(session_id.clone(), built.clone())
                    .await
                {
                    warn!(session_id = %session_id, error = %err, "failed to persist initial system_prompt");
                }
                built
            }
        };

        runtime.ensure_project_hooks(&stored.cwd);
        let lua = match SessionLuaRuntime::new(&runtime.ext_catalog(), cfg.hooks.clone()).await {
            Ok(vm) => Arc::new(vm),
            Err(err) => {
                warn!(session_id = %session_id, error = %err, "failed to initialize session Lua runtime; falling back to empty");
                Arc::new(SessionLuaRuntime::empty(cfg.hooks.clone()).await?)
            }
        };

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (action_tx, action_rx) = mpsc::unbounded_channel();
        let (internal_tx, internal_rx) = mpsc::unbounded_channel();
        let (event_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (mcp_ready_tx, mcp_ready_rx) = watch::channel(false);

        let seq = Arc::new(AtomicU64::new(stored.last_seq));
        let now = Utc::now().timestamp_millis();

        let live_view = SessionLiveView {
            meta: SessionMeta {
                id: stored.id.clone(),
                node_id: stored.node_id.clone(),
                cwd: stored.cwd.clone(),
                title: stored.title.clone(),
                lifecycle: stored.lifecycle,
                archive_reason: stored.archive_reason.clone(),
                scope_label,
                scope_root,
                parent_session_id: stored.parent_session_id.clone(),
            },
            status: SessionStatus::Idle,
            model: model_ref,
            thinking_level,
            thinking_levels,
            is_streaming: false,
            is_compacting: false,
            last_seen_seq: stored.last_seen_seq,
            attention: stored.attention,
            attention_at: stored.attention_at,
            queue: Vec::new(),
            statuses: Vec::new(),
            widgets: Vec::new(),
            subagents,
            background_tasks: bg_tasks,
            skills: skills_with_builtins(&skills),
            mcp_servers,
            stats,
            active_dialog: None,
            current_tool: None,
            turns: entries
                .iter()
                .filter(|e| matches!(e.payload, EntryPayload::Assistant { .. }))
                .count() as u32,
            active_ms: 0,
            run_started_at: None,
            created_at: stored.created_at,
            updated_at: stored.updated_at,
            last_activity_at: now,
            parent_node_id: stored.parent_node_id.clone(),
            subagent_ref: stored.subagent_ref.clone(),
            subagent_name: stored.subagent_name.clone(),
            subagent_type: stored.subagent_type.clone(),
            paused_for_restart: false,
            pending_notices: Vec::new(),
        };

        let live = Arc::new(RwLock::new(live_view));
        let bg_tx = internal_tx.clone();
        let blob_sink = Arc::new(StoreBlobSink::new(
            store.clone(),
            runtime.node_id().clone(),
        ));
        let supervisor = ProcessSupervisor::new(
            session_id.clone(),
            store,
            blob_sink,
            cfg.background.clone(),
            cmd_tx.clone(),
            Some(Arc::new(move |tasks| {
                let _ = bg_tx.send(InternalEvent::BackgroundTasksChanged(tasks));
            })),
        );

        let handle = Arc::new(SessionHandle {
            session_id: session_id.clone(),
            cmd_tx: cmd_tx.clone(),
            action_tx,
            internal_tx: internal_tx.clone(),
            event_tx: event_tx.clone(),
            seq: Arc::clone(&seq),
            live: Arc::clone(&live),
            shutdown_rx,
            runtime: Arc::downgrade(&runtime),
        });

        let auto_title_triggered =
            !stored.title.trim().is_empty() || stored.parent_session_id.is_some();

        let emitter = SessionEmitter {
            session_id: session_id.clone(),
            event_tx,
            seq,
            live,
        };

        let actor = SessionActor {
            session_id: session_id.clone(),
            runtime: Arc::downgrade(&runtime),
            cmd_rx,
            action_rx,
            internal_tx,
            internal_rx,
            emitter,
            pending_queue: Arc::new(Mutex::new(VecDeque::new())),
            buffered_bg_events: Vec::new(),
            loaded_deferred: Arc::new(RwLock::new(
                stored.loaded_deferred.into_iter().collect(),
            )),
            fixed_system_prefix,
            project_context,
            subagent_template_body,
            mcp_ready_tx: Some(mcp_ready_tx),
            mcp_ready_rx,
            mcp_changes_rx: runtime.mcp().subscribe_changes(),
            lua,
            skills,
            supervisor,
            pending_archive: PendingArchiveSlot::new(),
            active_turn: None,
            active_compaction: None,
            pending_dialog_tx: None,
            auto_title_triggered,
            suppress_parent_notify_on_abort: false,
            drain_after_abort: false,
            stopped: false,
            paused_for_restart: false,
            should_exit: false,
            shutdown_tx,
            last_context_tokens,
            turn_index: entries
                .iter()
                .filter(|e| matches!(e.payload, EntryPayload::Assistant { .. }))
                .count() as u64,
        };

        tokio::spawn(async move {
            actor.run().await;
        });

        Ok(handle)
        })
    }

    async fn run(mut self) {
        // Fire Lua session_start hooks (errors isolated inside door-ext).
        let start_view = self.emitter.live.read().ok().map(|v| v.clone());
        if let Some(view) = start_view {
            let start_ctx = SessionStartContext {
                session_id: self.session_id.0.clone(),
                cwd: view.meta.cwd.clone(),
                model: Some(view.model.id.clone()),
                provider: Some(view.model.provider.clone()),
            };
            if let Ok(notices) = self.lua.fire_session_start(&start_ctx).await {
                for n in notices {
                    if let Some(msg) = n.notice {
                        self.emitter.emit_notice("info", msg);
                    }
                }
            }
        }

        // Kick off scope MCP files and project MCP server discovery (non-blocking for
        // actor creation, awaited before the first LLM round starts).
        let mcp_ready_tx = self.mcp_ready_tx.take();
        let init_cwd = self.emitter.live.read().ok().map(|v| v.meta.cwd.clone());
        if let Some(rt) = self.runtime.upgrade()
            && let Some(cwd) = init_cwd
        {
            let rt_clone = Arc::clone(&rt);
            let emitter = self.emitter.clone();
            tokio::spawn(async move {
                rt_clone.ensure_scope_mcp_files(&cwd).await;
                if let Err(err) = rt_clone.mcp().ensure_project_servers(&cwd).await {
                    warn!(session_id = %emitter.session_id, cwd = %cwd, error = %err, "failed to load project MCP servers");
                }
                emitter.refresh_mcp_statuses(&rt_clone, &cwd);
                if let Some(tx) = mcp_ready_tx {
                    let _ = tx.send(true);
                }
            });
        } else if let Some(tx) = mcp_ready_tx {
            let _ = tx.send(true);
        }

        loop {
            tokio::select! {
                Some((action, ack_tx)) = self.action_rx.recv() => {
                    self.emitter.touch_activity();
                    let res = self.handle_action(action).await;
                    let _ = ack_tx.send(res);
                    if self.should_exit {
                        break;
                    }
                }
                Some(cmd) = self.cmd_rx.recv() => {
                    self.emitter.touch_activity();
                    if self.handle_command(cmd).await || self.should_exit {
                        break;
                    }
                }
                Some(ev) = self.internal_rx.recv() => {
                    if self.handle_internal(ev).await || self.should_exit {
                        break;
                    }
                }
                Ok(()) = self.mcp_changes_rx.changed() => {
                    if let Some(rt) = self.runtime.upgrade() {
                        let cwd = self.emitter.current_cwd();
                        self.emitter.refresh_mcp_statuses_if_changed(&rt, &cwd);
                    }
                }
                else => break,
            }
        }

        // Clean shutdown: cancel in-flight turn/compaction and stop background processes.
        self.cancel_active_work();
        let _ = self.supervisor.stop_all().await;
        if let Ok(mut v) = self.emitter.live.write() {
            v.is_streaming = false;
            v.is_compacting = false;
            v.status = SessionStatus::Stopped;
            v.run_started_at = None;
        }
        if let Some(rt) = self.runtime.upgrade() {
            rt.remove_live_actor(&self.session_id);
        }
        let _ = self.shutdown_tx.send(true);
    }

    fn cancel_active_work(&mut self) {
        if let Some(turn) = self.active_turn.take() {
            turn.cancel.cancel();
        }
        if let Some(comp) = self.active_compaction.take() {
            comp.cancel.cancel();
        }
    }

    fn enqueue_prompt(&self, item: QueuedEntry) {
        if let Ok(mut q) = self.pending_queue.lock() {
            q.push_back(item);
        }
        self.emitter.sync_queue(&self.pending_queue);
    }

    async fn clear_dialog(&self, expected_id: &str) -> Option<SessionDialog> {
        let matched = self.emitter.live.read().ok().and_then(|v| {
            v.active_dialog
                .as_ref()
                .filter(|d| dialog_id(d) == expected_id)
                .cloned()
        })?;
        if let Ok(mut v) = self.emitter.live.write() {
            v.active_dialog = None;
            if v.attention == SessionAttention::Dialog {
                v.attention = SessionAttention::None;
                v.attention_at = None;
            }
        }
        if let Some(rt) = self.runtime.upgrade() {
            let _ = rt
                .store()
                .update_session_attention_async(
                    self.session_id.clone(),
                    SessionAttention::None,
                )
                .await;
            rt.notify_catalog_changed();
        }
        self.emitter.emit(SessionEventPayload::DialogClosed {
            id: expected_id.to_string(),
        });
        if let Some(rt) = self.runtime.upgrade() {
            rt.notify_barrier();
        }
        Some(matched)
    }

    fn is_draining(&self) -> bool {
        self.runtime
            .upgrade()
            .is_some_and(|rt| rt.is_draining())
    }

    fn has_pending_queue(&self) -> bool {
        self.pending_queue
            .lock()
            .map(|q| !q.is_empty())
            .unwrap_or(false)
    }

    /// Removes the user's own messages from the queue; harness events stay for the next turn.
    fn take_queued_user_items(&self) -> Vec<QueuedPromptItem> {
        let items: Vec<QueuedPromptItem> = self
            .pending_queue
            .lock()
            .map(|mut q| {
                let items = q.iter().filter_map(QueuedEntry::to_item).collect();
                q.retain(|item| !item.is_user());
                items
            })
            .unwrap_or_default();
        if !items.is_empty() {
            self.emitter.sync_queue(&self.pending_queue);
        }
        items
    }

    fn take_queued_batch(&self) -> Vec<QueuedEntry> {
        let Ok(mut q) = self.pending_queue.lock() else {
            return Vec::new();
        };
        if q.iter().any(|e| e.mode == "steer") {
            let mut taken = Vec::new();
            let mut kept = VecDeque::new();
            while let Some(item) = q.pop_front() {
                if item.mode == "steer" {
                    taken.push(item);
                } else {
                    kept.push_back(item);
                }
            }
            *q = kept;
            taken
        } else {
            q.pop_front().into_iter().collect()
        }
    }

    async fn drain_next_queued(&mut self) {
        let batch = self.take_queued_batch();
        if batch.is_empty() {
            return;
        }
        self.emitter.sync_queue(&self.pending_queue);

        if batch.len() == 1 {
            let item = batch.into_iter().next().unwrap();
            match item.payload {
                QueuedPayload::User {
                    text,
                    images,
                    skill,
                    files,
                } => {
                    let _ = self
                        .append_user_and_start_turn(
                            text,
                            images,
                            skill,
                            files,
                            item.msg_id,
                            Some("user".to_string()),
                            true,
                        )
                        .await;
                }
                QueuedPayload::HarnessEvent { event } => {
                    let _ = self
                        .append_harness_event_and_start_turn(event, item.msg_id)
                        .await;
                }
            }
            return;
        }

        let Ok(rt) = self.upgrade_runtime() else {
            return;
        };
        let mut persisted_any = false;
        let mut last_prompt_text: Option<String> = None;
        for item in batch {
            match item.payload {
                QueuedPayload::User {
                    text,
                    images,
                    skill,
                    files,
                } => {
                    if let Ok(Some(_)) = persist_user_entry(
                        &rt,
                        &self.emitter,
                        text.clone(),
                        images,
                        skill,
                        files,
                        item.msg_id,
                        Some("user".to_string()),
                    )
                    .await
                    {
                        persisted_any = true;
                        last_prompt_text = Some(text);
                    }
                }
                QueuedPayload::HarnessEvent { event } => {
                    if let Ok(Some(_)) = self
                        .emitter
                        .append_and_emit(
                            &rt,
                            item.msg_id,
                            EntryPayload::HarnessEvent { event },
                        )
                        .await
                    {
                        persisted_any = true;
                    }
                }
            }
        }
        if persisted_any {
            let _ = self.start_agent_turn(&rt, last_prompt_text).await;
        }
    }

    async fn handle_command(&mut self, cmd: SessionCommand) -> bool {
        match cmd {
            SessionCommand::Action(action) => {
                if let Err(err) = self.handle_action(action).await {
                    self.emitter.emit_notice("error", err.to_string());
                }
                false
            }
            SessionCommand::DeliverAgentMessage {
                msg_id,
                from_session_id,
                from_ref,
                from_name,
                from_role,
                from_cwd,
                content,
                mode,
            } => {
                let mode_str = match mode {
                    AgentSendMode::Steer => "steer",
                    AgentSendMode::FollowUp => "followUp",
                };
                let event = HarnessEvent::AgentMessage {
                    from_session_id,
                    from_ref,
                    from_name,
                    from_role,
                    from_cwd,
                    mode,
                    text: content,
                };
                self.deliver_harness_event(Some(msg_id), event, mode_str.to_string())
                    .await;
                false
            }
            SessionCommand::DeliverSubagentResult {
                msg_id,
                subagent_id,
                subagent_ref,
                subagent_name,
                status,
                output,
                template,
                model,
                turns,
                tokens,
            } => {
                if let Some(rt) = self.runtime.upgrade() {
                    rt.agent_bus()
                        .note_subagent_result_delivered(&self.session_id, &subagent_id);
                }
                self.refresh_subagents_now().await;
                let event = HarnessEvent::SubagentResult {
                    subagent_id,
                    r#ref: subagent_ref,
                    name: subagent_name,
                    status,
                    text: output,
                    template,
                    model,
                    turns,
                    tokens,
                };
                self.deliver_harness_event(Some(msg_id), event, "followUp".to_string())
                    .await;
                false
            }
            SessionCommand::DeliverBgEvent {
                task_id,
                task_kind,
                event: ev_kind,
                command,
                description,
                status,
                exit_code,
                elapsed_seconds,
                output,
                log_capped,
                log_error,
            } => {
                let event = HarnessEvent::BackgroundTask {
                    id: task_id,
                    task_kind,
                    event: ev_kind,
                    command,
                    description,
                    status,
                    exit_code,
                    elapsed_seconds,
                    output,
                    log_capped,
                    log_error,
                };
                if self.active_compaction.is_some() {
                    self.buffered_bg_events.push(event);
                } else {
                    self.deliver_harness_event(None, event, "followUp".to_string())
                        .await;
                }
                false
            }
            SessionCommand::Archive { reason, force } => {
                if let Err(err) = self.perform_archive(reason, force).await {
                    self.emitter.emit_notice("error", err.to_string());
                    false
                } else {
                    true
                }
            }
            SessionCommand::MarkSeen => {
                if let Some(rt) = self.runtime.upgrade() {
                    let _ = rt
                        .store()
                        .mark_session_seen_async(self.session_id.clone())
                        .await;
                    let cur_seq = self.emitter.seq.load(Ordering::SeqCst);
                    if let Ok(mut v) = self.emitter.live.write() {
                        v.last_seen_seq = cur_seq;
                        v.attention = SessionAttention::None;
                        v.attention_at = None;
                    }
                    rt.notify_catalog_changed();
                }
                false
            }
            SessionCommand::Shutdown => {
                self.suppress_parent_notify_on_abort = true;
                true
            }
        }
    }

    async fn handle_action(&mut self, action: SessionAction) -> DoorResult<ActionAck> {
        match action {
            SessionAction::Send {
                message,
                images,
                files,
                client_id,
                mode,
            } => {
                let cid = if client_id.is_empty() {
                    None
                } else {
                    Some(client_id.clone())
                };
                self.handle_send(message, images, files, client_id, mode)
                    .await?;
                Ok(ActionAck::ok(cid))
            }
            SessionAction::Abort { take_queue } => {
                self.drain_after_abort = false;
                // Empty the queue before cancelling, so the ending turn cannot pick anything from it.
                let returned = if take_queue { self.take_queued_user_items() } else { Vec::new() };
                if let Some(turn) = &self.active_turn {
                    turn.cancel.cancel();
                }
                if let Some(comp) = &self.active_compaction {
                    comp.cancel.cancel();
                }
                self.stopped = self.active_turn.is_some()
                    || self.active_compaction.is_some()
                    || self.paused_for_restart
                    || self.has_pending_queue();
                if std::mem::take(&mut self.paused_for_restart) {
                    if let Ok(mut v) = self.emitter.live.write() {
                        v.paused_for_restart = false;
                    }
                    self.emitter.emit_meta_updated();
                    if let Some(rt) = self.runtime.upgrade() {
                        rt.notify_catalog_changed();
                    }
                }
                Ok(ActionAck {
                    returned,
                    ..ActionAck::ok(None)
                })
            }
            SessionAction::SetModel { provider, model_id } => {
                let rt = self.upgrade_runtime()?;
                let catalog = rt.catalog_snapshot();
                let (new_model_ref, new_levels, context_window) =
                    resolve_model_display(&catalog, &provider, &model_id);
                let (prev_provider, prev_model_id, cur_thinking) = {
                    let v = self
                        .emitter
                        .live
                        .read()
                        .map_err(|_| DoorError::Internal("live lock poisoned".into()))?;
                    (
                        v.model.provider.clone(),
                        v.model.id.clone(),
                        v.thinking_level.clone(),
                    )
                };
                let clamped_thinking = clamp_thinking_level(&new_levels, &cur_thinking);

                rt.store()
                    .update_session_model_async(
                        self.session_id.clone(),
                        provider.clone(),
                        model_id.clone(),
                    )
                    .await?;
                rt.store()
                    .update_session_thinking_async(
                        self.session_id.clone(),
                        clamped_thinking.clone(),
                    )
                    .await?;

                self.emitter
                    .append_and_emit(
                        &rt,
                        None,
                        EntryPayload::ModelChange {
                            provider: provider.clone(),
                            model_id: model_id.clone(),
                            model_name: new_model_ref.name.clone(),
                            previous_provider: Some(prev_provider),
                            previous_model_id: Some(prev_model_id),
                        },
                    )
                    .await?;

                if let Ok(mut v) = self.emitter.live.write() {
                    v.model = new_model_ref;
                    v.thinking_level = clamped_thinking;
                    v.thinking_levels = new_levels;
                    if let Some(ref mut cu) = v.stats.context_usage {
                        cu.context_window = context_window;
                        cu.percent = cu.tokens.map(|t| pct(t, context_window));
                    }
                }
                self.emitter.emit_meta_updated();
                rt.notify_catalog_changed();

                Ok(ActionAck::ok(None))
            }
            SessionAction::SetThinkingLevel { level } => {
                let rt = self.upgrade_runtime()?;
                let clamped = {
                    let v = self
                        .emitter
                        .live
                        .read()
                        .map_err(|_| DoorError::Internal("live lock poisoned".into()))?;
                    clamp_thinking_level(&v.thinking_levels, &level)
                };
                rt.store()
                    .update_session_thinking_async(self.session_id.clone(), clamped.clone())
                    .await?;
                if let Ok(mut v) = self.emitter.live.write() {
                    v.thinking_level = clamped;
                }
                self.emitter.emit_meta_updated();
                rt.notify_catalog_changed();

                Ok(ActionAck::ok(None))
            }
            SessionAction::CancelQueued { id } => {
                if let Ok(mut q) = self.pending_queue.lock() {
                    q.retain(|item| !item.is_user() || item.id != id);
                }
                self.emitter.sync_queue(&self.pending_queue);
                Ok(ActionAck::ok(None))
            }
            SessionAction::SendSteerNow => {
                let mut has_user_queued = false;
                if let Ok(mut q) = self.pending_queue.lock() {
                    for item in q.iter_mut() {
                        if item.is_user() {
                            item.mode = "steer".to_string();
                            has_user_queued = true;
                        }
                    }
                }
                self.emitter.sync_queue(&self.pending_queue);
                if has_user_queued {
                    self.stopped = false;
                }
                if has_user_queued && !self.is_draining() {
                    if let Some(ref turn) = self.active_turn {
                        self.drain_after_abort = true;
                        turn.cancel.cancel();
                    } else if self.active_compaction.is_none() {
                        self.drain_next_queued().await;
                    }
                }
                Ok(ActionAck::ok(None))
            }
            SessionAction::Compact => {
                self.start_compaction(None).await?;
                Ok(ActionAck::ok(None))
            }
            SessionAction::Reload => {
                self.perform_reload().await?;
                Ok(ActionAck::ok(None))
            }
            SessionAction::RefreshMcp => {
                let rt = self.upgrade_runtime()?;
                let cwd = self.emitter.current_cwd();
                rt.ensure_scope_mcp_files(&cwd).await;
                rt.mcp().ensure_project_servers(&cwd).await?;
                self.emitter.refresh_mcp_statuses(&rt, &cwd);
                Ok(ActionAck::ok(None))
            }
            SessionAction::McpAction {
                action,
                server_name,
            } => {
                let rt = self.upgrade_runtime()?;
                let cwd = self.emitter.current_cwd();
                if matches!(action, McpAction::Login) {
                    let flow = rt
                        .mcp()
                        .start_oauth_login_for_server(&server_name, Some(&cwd))
                        .await?;
                    let dialog_id = Uuid::new_v4().to_string();
                    let dialog = SessionDialog::OAuth {
                        id: dialog_id.clone(),
                        title: format!("Authorize MCP server '{server_name}'"),
                        url: flow.authorization_url().to_string(),
                        server_name: server_name.clone(),
                    };
                    if let Ok(mut v) = self.emitter.live.write() {
                        v.active_dialog = Some(dialog.clone());
                        v.attention = SessionAttention::Dialog;
                        v.attention_at = Some(Utc::now().timestamp_millis());
                    }
                    let _ = rt
                        .store()
                        .update_session_attention_async(
                            self.session_id.clone(),
                            SessionAttention::Dialog,
                        )
                        .await;
                    self.emitter.emit(SessionEventPayload::DialogRequested { dialog });
                    rt.notify_catalog_changed();

                    let internal_tx = self.internal_tx.clone();
                    let log_server = server_name.clone();
                    tokio::spawn(async move {
                        let error = match flow.wait_for_completion().await {
                            Ok(()) => {
                                info!(server = %log_server, "MCP OAuth login completed");
                                None
                            }
                            Err(DoorError::Aborted) => {
                                info!(server = %log_server, "MCP OAuth login cancelled");
                                None
                            }
                            Err(err) => {
                                warn!(server = %log_server, "MCP OAuth login failed: {err}");
                                Some(err.to_string())
                            }
                        };
                        let _ = internal_tx.send(InternalEvent::OAuthFinished {
                            dialog_id,
                            server_name: log_server,
                            error,
                        });
                    });
                } else {
                    let _ = rt
                        .mcp()
                        .perform_action(&server_name, action, Some(&cwd))
                        .await?;
                }
                self.emitter.refresh_mcp_statuses(&rt, &cwd);
                Ok(ActionAck::ok(None))
            }
            SessionAction::RespondDialog { id, response } => {
                let is_cancelled = matches!(response, DialogResponse::Cancelled);
                if let Some((pending_id, tx)) = self.pending_dialog_tx.take() {
                    if pending_id == id {
                        let _ = tx.send(response);
                    } else {
                        self.pending_dialog_tx = Some((pending_id, tx));
                    }
                }
                if let Some(SessionDialog::OAuth { server_name, .. }) =
                    self.clear_dialog(&id).await
                    && is_cancelled
                    && let Some(rt) = self.runtime.upgrade()
                {
                    let cwd = self.emitter.current_cwd();
                    rt.mcp().cancel_oauth_login(&server_name, Some(&cwd));
                }
                Ok(ActionAck::ok(None))
            }
            SessionAction::RegenerateTitle => {
                let rt = self.upgrade_runtime()?;
                rt.regenerate_session_title(&self.session_id).await?;
                Ok(ActionAck::ok(None))
            }
        }
    }

    async fn handle_send(
        &mut self,
        message: String,
        images: Vec<ContentBlock>,
        files: Vec<AttachedFile>,
        client_id: String,
        mode: Option<String>,
    ) -> DoorResult<()> {
        let trimmed = message.trim().to_string();
        if trimmed.is_empty() && images.is_empty() && files.is_empty() {
            return Err(DoorError::InvalidArgument(
                "message, images, and files cannot all be empty".to_string(),
            ));
        }

        // Intercept slash commands when no images are attached.
        let mut effective_message = message;
        let mut invoked_skill: Option<UserSkill> = None;
        if images.is_empty() && trimmed.starts_with('/') {
            let (cmd_name, rest) = split_slash_command(&trimmed);
            match cmd_name {
                "reload" => {
                    self.perform_reload().await?;
                    return Ok(());
                }
                "compact" => {
                    let custom = (!rest.is_empty()).then(|| rest.to_string());
                    self.start_compaction(custom).await?;
                    return Ok(());
                }
                "archive" => {
                    let force = rest == "force" || rest == "--force";
                    let reason = if force || rest.is_empty() {
                        None
                    } else {
                        Some(rest.to_string())
                    };
                    self.perform_archive(reason, force).await?;
                    return Ok(());
                }
                other => {
                    let cwd = self.emitter.current_cwd();
                    let lua_res = self
                        .lua
                        .run_command(other, rest, &cwd, self.session_id.as_str())
                        .await?;
                    if lua_res.handled {
                        if let Some(out) = lua_res.output {
                            self.emitter.emit_notice("info", out);
                        }
                        if let Some(injected) = lua_res.inject_prompt {
                            effective_message = injected;
                        } else {
                            return Ok(());
                        }
                    } else if let Some(skill) = self
                        .skills
                        .get(other.strip_prefix("skill:").unwrap_or(other))
                        .cloned()
                    {
                        let content = tokio::fs::read_to_string(&skill.file_path)
                            .await
                            .unwrap_or_default();
                        let (_, body) = door_tools::parse_frontmatter(&content);
                        invoked_skill = Some(UserSkill {
                            name: skill.name.clone(),
                            location: skill.base_dir.display().to_string(),
                            content: body.trim().to_string(),
                        });
                        effective_message = rest.to_string();
                    }
                }
            }
        }

        let draining = self.is_draining();
        if self.active_turn.is_some()
            || self.active_compaction.is_some()
            || self.paused_for_restart
            || draining
        {
            let stored_images = if images.is_empty() {
                images
            } else {
                let rt = self.upgrade_runtime()?;
                persist_image_blocks(images, rt.store(), rt.node_id()).await?
            };
            let effective_mode = mode.unwrap_or_else(|| {
                if self.active_turn.is_some() && self.active_compaction.is_none() {
                    "steer".to_string()
                } else {
                    "followUp".to_string()
                }
            });
            self.enqueue_prompt(QueuedEntry {
                id: if client_id.is_empty() {
                    Uuid::new_v4().to_string()
                } else {
                    client_id
                },
                mode: effective_mode,
                payload: QueuedPayload::User {
                    text: effective_message,
                    images: stored_images,
                    skill: invoked_skill,
                    files,
                },
                msg_id: None,
                created_at: Utc::now().timestamp_millis(),
            });
            // Sent after a stop while the old turn is still winding down: run it right after.
            if std::mem::take(&mut self.stopped) && self.active_turn.is_some() {
                self.drain_after_abort = true;
            }
            if draining && self.active_turn.is_none() && self.active_compaction.is_none() {
                self.emitter.emit_notice(
                    "info",
                    "Restart scheduled; message queued to run after restart.",
                );
            }
            return Ok(());
        }

        self.append_user_and_start_turn(
            effective_message,
            images,
            invoked_skill,
            files,
            None,
            Some("user".to_string()),
            true,
        )
        .await
    }

    async fn deliver_harness_event(
        &mut self,
        msg_id: Option<MsgId>,
        event: HarnessEvent,
        mode: String,
    ) {
        if self.active_turn.is_some()
            || self.active_compaction.is_some()
            || self.paused_for_restart
            || self.is_draining()
        {
            if let Some(ref mid) = msg_id {
                let already_queued = self
                    .pending_queue
                    .lock()
                    .map(|q| q.iter().any(|item| item.msg_id.as_ref() == Some(mid)))
                    .unwrap_or(false);
                if already_queued {
                    return;
                }
            }
            self.enqueue_prompt(QueuedEntry {
                id: msg_id
                    .as_ref()
                    .map(|m| m.0.clone())
                    .unwrap_or_else(|| format!("ev-{}", Uuid::new_v4())),
                mode,
                payload: QueuedPayload::HarnessEvent { event },
                msg_id,
                created_at: Utc::now().timestamp_millis(),
            });
            return;
        }

        if let Err(err) = self
            .append_harness_event_and_start_turn(event, msg_id)
            .await
        {
            warn!(session_id = %self.session_id, error = %err, "failed to deliver harness event");
        }
    }

    async fn append_harness_event_and_start_turn(
        &mut self,
        event: HarnessEvent,
        msg_id: Option<MsgId>,
    ) -> DoorResult<()> {
        let rt = self.upgrade_runtime()?;
        let prompt_text = crate::prompt::render_harness_event_for_llm(&event);
        let Some(_entry) = self
            .emitter
            .append_and_emit(&rt, msg_id, EntryPayload::HarnessEvent { event })
            .await?
        else {
            debug!(session_id = %self.session_id, "skipped duplicate harness event msg_id");
            return Ok(());
        };
        self.start_agent_turn(&rt, Some(prompt_text)).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn append_user_and_start_turn(
        &mut self,
        text: String,
        images: Vec<ContentBlock>,
        skill: Option<UserSkill>,
        files: Vec<AttachedFile>,
        msg_id: Option<MsgId>,
        source: Option<String>,
        trigger_auto_title: bool,
    ) -> DoorResult<()> {
        let rt = self.upgrade_runtime()?;
        let provisional_source = fallback_title_from_user(&text, skill.as_ref(), &files);
        let title_prompt = if text.trim().is_empty() {
            provisional_source.clone()
        } else {
            text.clone()
        };
        let Some(_entry) = persist_user_entry(
            &rt,
            &self.emitter,
            text.clone(),
            images,
            skill,
            files,
            msg_id,
            source,
        )
        .await?
        else {
            // Idempotent duplicate msg_id: skip without triggering a turn.
            debug!(session_id = %self.session_id, "skipped duplicate msg_id");
            return Ok(());
        };

        if trigger_auto_title && !self.auto_title_triggered {
            let provisional = provisional_source;
            if !provisional.is_empty() {
                self.auto_title_triggered = true;
                if let Err(err) = rt
                    .store()
                    .update_session_title_async(self.session_id.clone(), provisional.clone())
                    .await
                {
                    warn!(
                        session_id = %self.session_id,
                        error = %err,
                        "failed to persist provisional session title"
                    );
                }
                if let Ok(mut v) = self.emitter.live.write() {
                    v.meta.title = provisional.clone();
                }
                self.emitter.emit_meta_updated();
                rt.notify_catalog_changed();

                let cfg = rt.config_snapshot();
                if cfg.auto_title.enabled {
                    self.spawn_auto_title(&rt, title_prompt, provisional);
                }
            }
        }

        self.start_agent_turn(&rt, Some(text)).await
    }

    fn spawn_auto_title(
        &self,
        rt: &Arc<NodeRuntime>,
        user_text: String,
        expected_provisional: String,
    ) {
        let cfg = rt.config_snapshot();
        let max_chars = cfg.auto_title.max_input_chars.max(64);
        let wrapped_input = clip_auto_title_input(&user_text, max_chars);
        let rt = Arc::clone(rt);
        let session_id = self.session_id.clone();
        let internal_tx = self.internal_tx.clone();

        tokio::spawn(async move {
            let title = match generate_auto_title_text(&rt, &session_id, wrapped_input).await {
                Ok(title) => title,
                Err(message) => {
                    let _ = internal_tx.send(InternalEvent::Notice {
                        level: "warning".to_string(),
                        message,
                    });
                    return;
                }
            };

            match rt
                .store()
                .update_session_title_async(session_id.clone(), title.clone())
                .await
            {
                Ok(()) => {
                    let _ = internal_tx.send(InternalEvent::TitleUpdated {
                        title,
                        expected_provisional: Some(expected_provisional),
                    });
                }
                Err(err) => {
                    warn!(
                        session_id = %session_id,
                        error = %err,
                        "failed to save auto-generated title"
                    );
                    let _ = internal_tx.send(InternalEvent::Notice {
                        level: "warning".to_string(),
                        message: format!("Auto-title failed: failed to save title: {err}"),
                    });
                }
            }
        });
    }

    async fn start_agent_turn(
        &mut self,
        rt: &Arc<NodeRuntime>,
        prompt_text: Option<String>,
    ) -> DoorResult<()> {
        let started_at_ms = Utc::now().timestamp_millis();
        self.suppress_parent_notify_on_abort = false;
        self.paused_for_restart = false;
        self.stopped = false;

        if let Ok(mut v) = self.emitter.live.write() {
            v.is_streaming = true;
            v.paused_for_restart = false;
            v.status = SessionStatus::Running;
            v.run_started_at = Some(started_at_ms);
            v.attention = SessionAttention::None;
            v.attention_at = None;
        }
        let _ = rt
            .store()
            .update_session_attention_async(self.session_id.clone(), SessionAttention::None)
            .await;
        self.emitter.emit_meta_updated();

        if let Some(parent_id) = self.parent_session_id() {
            rt.refresh_parent_subagents(&parent_id).await;
        }
        rt.notify_catalog_changed();

        let cancel = CancellationToken::new();
        let turn_ctx = TurnRunContext {
            session_id: self.session_id.clone(),
            runtime: Arc::clone(rt),
            fixed_system_prefix: self.fixed_system_prefix.clone(),
            project_context: self.project_context.clone(),
            mcp_ready_rx: self.mcp_ready_rx.clone(),
            lua: Arc::clone(&self.lua),
            skills: Arc::clone(&self.skills),
            supervisor: Arc::clone(&self.supervisor),
            pending_archive: self.pending_archive.clone(),
            loaded_deferred: Arc::clone(&self.loaded_deferred),
            pending_queue: Arc::clone(&self.pending_queue),
            emitter: self.emitter.clone(),
            internal_tx: self.internal_tx.clone(),
            cancel: cancel.clone(),
            turn_index: self.turn_index,
            prompt_text,
        };

        let handle = tokio::spawn(async move {
            run_agent_turn_loop(turn_ctx).await;
        });

        self.active_turn = Some(ActiveTurn {
            cancel,
            _handle: handle,
        });
        Ok(())
    }

    async fn handle_internal(&mut self, ev: InternalEvent) -> bool {
        match ev {
            InternalEvent::TurnFinished {
                stop_reason,
                final_text,
                is_error,
                aborted,
                paused_for_restart,
                elapsed_ms,
                last_context_tokens,
                context_window,
            } => {
                self.active_turn = None;
                self.turn_index += 1;
                if let Some(tok) = last_context_tokens {
                    self.last_context_tokens = Some(tok);
                }

                let drain_after_abort = std::mem::take(&mut self.drain_after_abort);
                // A stop that lands on the restart barrier is still a stop.
                let aborted = aborted || (paused_for_restart && self.stopped);

                if paused_for_restart && !self.stopped {
                    self.paused_for_restart = true;
                    if let Ok(mut v) = self.emitter.live.write() {
                        v.is_streaming = false;
                        v.paused_for_restart = true;
                        v.status = SessionStatus::Idle;
                        v.current_tool = None;
                        v.active_ms = v.active_ms.saturating_add(elapsed_ms);
                        v.run_started_at = None;
                        v.last_activity_at = Utc::now().timestamp_millis();
                    }
                    self.emitter.emit_meta_updated();
                    self.emitter.emit_notice(
                        "info",
                        "Paused for scheduled restart; will resume automatically.",
                    );
                    if let Some(rt) = self.runtime.upgrade() {
                        rt.notify_catalog_changed();
                        rt.notify_barrier();
                    }
                    return false;
                }

                let resuming_steered = aborted
                    && drain_after_abort
                    && !self.is_draining()
                    && self.has_pending_queue();

                let rt_opt = self.runtime.upgrade();

                let will_auto_compact = rt_opt.as_ref().is_some_and(|rt| {
                    let cfg = rt.config_snapshot();
                    cfg.compaction.enabled
                        && !aborted
                        && !self.stopped
                        && !is_error
                        && !rt.is_draining()
                        && context_window > 0
                        && self.last_context_tokens.is_some_and(|tokens| {
                            pct(tokens, context_window) >= cfg.compaction.auto_trigger_percent
                        })
                });

                let will_drain_queued = !aborted
                    && !self.stopped
                    && rt_opt.as_ref().is_some_and(|rt| !rt.is_draining())
                    && self.has_pending_queue();

                let has_running_subagents = if !resuming_steered
                    && !is_error
                    && !will_auto_compact
                    && !will_drain_queued
                    && let Some(ref rt) = rt_opt
                {
                    rt.count_running_subagents(&self.session_id).await > 0
                        || rt
                            .agent_bus()
                            .has_running_remote_subagents(&self.session_id)
                            .await
                } else {
                    false
                };

                let pending_archive = if resuming_steered {
                    None
                } else {
                    self.pending_archive.take()
                };

                let attention = if resuming_steered {
                    SessionAttention::None
                } else if is_error {
                    SessionAttention::Error
                } else if will_auto_compact || will_drain_queued || has_running_subagents {
                    SessionAttention::None
                } else {
                    SessionAttention::Done
                };

                if let Ok(mut v) = self.emitter.live.write() {
                    v.is_streaming = false;
                    v.status = SessionStatus::Idle;
                    v.current_tool = None;
                    v.turns += 1;
                    v.active_ms = v.active_ms.saturating_add(elapsed_ms);
                    v.run_started_at = None;
                    if pending_archive.is_some() {
                        v.attention = SessionAttention::None;
                        v.attention_at = None;
                    } else {
                        v.attention = attention;
                        v.attention_at = if matches!(attention, SessionAttention::None) {
                            None
                        } else {
                            Some(Utc::now().timestamp_millis())
                        };
                    }
                    v.last_activity_at = Utc::now().timestamp_millis();
                }

                if let Some(rt) = rt_opt {
                    if resuming_steered {
                        self.drain_next_queued().await;
                        return false;
                    }

                    // Notify parent if this session is a subagent.
                    if let Some(parent_id) = self.parent_session_id() {
                        rt.refresh_parent_subagents(&parent_id).await;
                        if !(aborted && self.suppress_parent_notify_on_abort) {
                            let (sub_ref, sub_name, sub_template, sub_model, sub_turns, sub_tokens) =
                                self.emitter
                                    .live
                                    .read()
                                    .ok()
                                    .map(|v| {
                                        (
                                            v.subagent_ref
                                                .clone()
                                                .unwrap_or_else(|| self.session_id.0.clone()),
                                            v.subagent_name
                                                .clone()
                                                .unwrap_or_else(|| v.meta.title.clone()),
                                            v.subagent_type.clone(),
                                            Some(format!("{}/{}", v.model.provider, v.model.id)),
                                            Some(v.turns),
                                            Some(v.stats.tokens.total()),
                                        )
                                    })
                                    .unwrap_or_else(|| {
                                        (
                                            self.session_id.0.clone(),
                                            String::new(),
                                            None,
                                            None,
                                            None,
                                            None,
                                        )
                                    });
                            let status = if is_error || matches!(stop_reason, StopReason::Error) {
                                "error"
                            } else if aborted {
                                "stopped"
                            } else {
                                "done"
                            };
                            let cfg = rt.config_snapshot();
                            let output = cap_subagent_output(
                                final_text,
                                cfg.subagent.max_result_bytes,
                            );
                            let parent_node = self.parent_node_id();
                            let cmd = SessionCommand::DeliverSubagentResult {
                                msg_id: MsgId::new(),
                                subagent_id: self.session_id.clone(),
                                subagent_ref: sub_ref,
                                subagent_name: sub_name,
                                status: status.to_string(),
                                output,
                                template: sub_template,
                                model: sub_model,
                                turns: sub_turns,
                                tokens: sub_tokens,
                            };
                            if let Err(err) = rt
                                .agent_bus()
                                .deliver_subagent_result(&parent_id, parent_node.as_ref(), cmd)
                                .await
                            {
                                warn!(
                                    session_id = %self.session_id,
                                    parent_id = %parent_id,
                                    error = %err,
                                    "failed to deliver subagent result to parent"
                                );
                            }
                        }
                    }

                    // Check if `session_archive` tool scheduled archival at turn end.
                    // Perform archival before persisting attention and broadcasting the
                    // catalog so self-archiving never flashes `active + done` or triggers
                    // a spurious push notification.
                    if let Some((reason, force)) = pending_archive {
                        match self.perform_archive(reason, force).await {
                            Ok(()) => return true,
                            Err(err) => {
                                warn!(
                                    session_id = %self.session_id,
                                    error = %err,
                                    "scheduled session_archive failed at turn end"
                                );
                                if let Ok(mut v) = self.emitter.live.write() {
                                    v.attention = attention;
                                    v.attention_at = if matches!(attention, SessionAttention::None) {
                                        None
                                    } else {
                                        Some(Utc::now().timestamp_millis())
                                    };
                                }
                            }
                        }
                    }

                    let _ = rt
                        .store()
                        .update_session_attention_async(self.session_id.clone(), attention)
                        .await;
                    self.emitter.emit_meta_updated();
                    rt.notify_catalog_changed();

                    if rt.is_draining() {
                        rt.notify_barrier();
                        return false;
                    }

                    // Check auto-compaction threshold.
                    let cfg = rt.config_snapshot();
                    if cfg.compaction.enabled
                        && !aborted
                        && !self.stopped
                        && !is_error
                        && context_window > 0
                        && let Some(tokens) = self.last_context_tokens
                        && pct(tokens, context_window) >= cfg.compaction.auto_trigger_percent
                    {
                        if let Err(err) = self.start_compaction(None).await {
                            warn!(session_id = %self.session_id, error = %err, "auto-compaction failed to start");
                        }
                        return false;
                    }

                    // Drain next queued follow-up / steer item if not aborted.
                    if !aborted && !self.stopped {
                        self.drain_next_queued().await;
                    }
                }
                false
            }
            InternalEvent::CompactionFinished { error } => {
                self.active_compaction = None;
                if error.is_none() {
                    self.last_context_tokens = None;
                    self.refresh_context_after_compaction().await;
                }
                if let Ok(mut v) = self.emitter.live.write() {
                    v.is_compacting = false;
                    v.last_activity_at = Utc::now().timestamp_millis();
                    if let Some(ref mut cu) = v.stats.context_usage
                        && error.is_none()
                    {
                        cu.tokens = None;
                        cu.percent = None;
                    }
                }
                self.emitter.emit(SessionEventPayload::CompactionState {
                    active: false,
                    error,
                });

                // Flush background events buffered while compacting.
                let buffered = std::mem::take(&mut self.buffered_bg_events);
                for bg in buffered {
                    self.deliver_harness_event(None, bg, "followUp".to_string())
                        .await;
                }

                // If idle and prompts are queued, prioritize steer over followUp (unless draining).
                if self.active_turn.is_none() && !self.stopped && !self.is_draining() {
                    self.drain_next_queued().await;
                }
                if let Some(rt) = self.runtime.upgrade() {
                    rt.notify_barrier();
                }
                false
            }
            InternalEvent::TitleUpdated {
                title,
                expected_provisional,
            } => {
                let mut updated = false;
                if let Ok(mut v) = self.emitter.live.write() {
                    let can_replace = match expected_provisional {
                        None => true,
                        Some(ref prev) => v.meta.title.is_empty() || v.meta.title == *prev,
                    };
                    if can_replace {
                        v.meta.title = title;
                        updated = true;
                    }
                }
                if updated {
                    self.emitter.emit_meta_updated();
                    if let Some(rt) = self.runtime.upgrade() {
                        rt.notify_catalog_changed();
                    }
                }
                false
            }
            InternalEvent::Notice { level, message } => {
                self.emitter.emit_notice(level, message);
                false
            }
            InternalEvent::BackgroundTasksChanged(tasks) => {
                if let Ok(mut v) = self.emitter.live.write() {
                    v.background_tasks = tasks.clone();
                }
                self.emitter
                    .emit(SessionEventPayload::BackgroundTasksUpdated { tasks });
                if let Some(rt) = self.runtime.upgrade() {
                    rt.notify_catalog_changed();
                    rt.notify_barrier();
                }
                false
            }
            InternalEvent::RefreshSubagents => {
                self.refresh_subagents_now().await;
                false
            }
            InternalEvent::OAuthFinished {
                dialog_id: finished_dialog_id,
                server_name,
                error,
            } => {
                let _ = self.clear_dialog(&finished_dialog_id).await;
                if let Some(rt) = self.runtime.upgrade() {
                    let cwd = self.emitter.current_cwd();
                    self.emitter.refresh_mcp_statuses(&rt, &cwd);
                }
                if let Some(err) = error {
                    self.emitter.emit_notice("warning", format!("MCP login failed for '{server_name}': {err}"));
                }
                false
            }
            InternalEvent::CaptureCheckpoint(reply_tx) => {
                let has_dialog = self
                    .emitter
                    .live
                    .read()
                    .ok()
                    .is_some_and(|v| v.active_dialog.is_some());
                let outcome = if self.active_turn.is_some()
                    || self.active_compaction.is_some()
                    || self.supervisor.running_count() > 0
                    || has_dialog
                {
                    CaptureCheckpointOutcome::Busy
                } else {
                    let pending_queue: Vec<QueuedEntry> = self
                        .pending_queue
                        .lock()
                        .map(|q| q.iter().cloned().collect())
                        .unwrap_or_default();
                    if self.paused_for_restart || !pending_queue.is_empty() {
                        CaptureCheckpointOutcome::Checkpoint(SessionCheckpoint {
                            session_id: self.session_id.clone(),
                            resume_turn: self.paused_for_restart,
                            stopped: self.stopped,
                            pending_queue,
                        })
                    } else {
                        CaptureCheckpointOutcome::Idle
                    }
                };
                let _ = reply_tx.send(outcome);
                false
            }
            InternalEvent::ResumeAfterDrainCancel => {
                let was_paused = std::mem::take(&mut self.paused_for_restart);
                if let Ok(mut v) = self.emitter.live.write() {
                    v.paused_for_restart = false;
                }
                if was_paused {
                    self.emitter.emit_meta_updated();
                    self.emitter.emit_notice(
                        "info",
                        "Scheduled restart cancelled; resuming session.",
                    );
                    if self.active_turn.is_none()
                        && self.active_compaction.is_none()
                        && let Some(rt) = self.runtime.upgrade()
                    {
                        rt.notify_catalog_changed();
                        let _ = self.start_agent_turn(&rt, None).await;
                    } else if let Some(rt) = self.runtime.upgrade() {
                        rt.notify_catalog_changed();
                    }
                } else if !self.stopped
                    && self.active_turn.is_none()
                    && self.active_compaction.is_none()
                    && self
                        .pending_queue
                        .lock()
                        .map(|q| !q.is_empty())
                        .unwrap_or(false)
                {
                    self.emitter.emit_notice(
                        "info",
                        "Scheduled restart cancelled; resuming queued work.",
                    );
                    self.drain_next_queued().await;
                }
                false
            }
            InternalEvent::ResumeFromCheckpoint {
                resume_turn,
                stopped,
                pending_queue,
            } => {
                if !pending_queue.is_empty() {
                    if let Ok(mut q) = self.pending_queue.lock() {
                        for item in pending_queue {
                            q.push_back(item);
                        }
                    }
                    self.emitter.sync_queue(&self.pending_queue);
                }
                if stopped {
                    self.stopped = true;
                    return false;
                }
                self.emitter.emit_notice("info", "Resumed after restart.");
                if resume_turn {
                    if self.active_turn.is_none()
                        && self.active_compaction.is_none()
                        && let Some(rt) = self.runtime.upgrade()
                    {
                        let _ = self.start_agent_turn(&rt, None).await;
                    }
                } else if self.active_turn.is_none() && self.active_compaction.is_none() {
                    self.drain_next_queued().await;
                }
                false
            }
            InternalEvent::StopAllBg(reply_tx) => {
                let stopped = self.supervisor.stop_all().await;
                if let Some(rt) = self.runtime.upgrade() {
                    rt.notify_barrier();
                }
                let _ = reply_tx.send(stopped);
                false
            }
        }
    }

    async fn refresh_subagents_now(&mut self) {
        if let Some(rt) = self.runtime.upgrade()
            && let Ok(subs) = rt.list_subagent_summaries(&self.session_id).await
        {
            if let Ok(mut v) = self.emitter.live.write() {
                v.subagents = subs.clone();
            }
            self.emitter
                .emit(SessionEventPayload::SubagentsUpdated { agents: subs });
        }
    }

    async fn start_compaction(&mut self, custom_instructions: Option<String>) -> DoorResult<()> {
        if self.active_turn.is_some() {
            return Err(DoorError::Conflict(
                "cannot compact while a turn is actively streaming".to_string(),
            ));
        }
        if self.active_compaction.is_some() {
            return Err(DoorError::Conflict(
                "compaction is already in progress".to_string(),
            ));
        }
        if self.is_draining() {
            return Err(DoorError::Conflict(
                "cannot compact while restart is scheduled".to_string(),
            ));
        }

        let rt = self.upgrade_runtime()?;
        if let Ok(mut v) = self.emitter.live.write() {
            v.is_compacting = true;
        }
        self.emitter.emit(SessionEventPayload::CompactionState {
            active: true,
            error: None,
        });

        let (provider, model_id, thinking_level, cwd) = self
            .emitter
            .live
            .read()
            .map(|v| {
                (
                    v.model.provider.clone(),
                    v.model.id.clone(),
                    v.thinking_level.clone(),
                    v.meta.cwd.clone(),
                )
            })
            .map_err(|_| DoorError::Internal("live lock poisoned".into()))?;
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        let session_id = self.session_id.clone();
        let emitter = self.emitter.clone();
        let internal_tx = self.internal_tx.clone();
        let tokens_before_hint = self.last_context_tokens;
        let fixed_system_prefix = self.fixed_system_prefix.clone();
        let cfg = rt.config_snapshot();
        let blob_sink = Arc::new(StoreBlobSink::new(
            rt.store().clone(),
            rt.node_id().clone(),
        ));
        let loaded_set: HashSet<String> = self
            .loaded_deferred
            .read()
            .map(|s| s.clone())
            .unwrap_or_default();
        let (_, active_tools, _) = build_round_tools(
            &rt,
            &cfg,
            &cwd,
            &blob_sink,
            &self.supervisor,
            &self.skills,
            &self.lua,
            &self.pending_archive,
            &self.loaded_deferred,
            &loaded_set,
        );

        let handle = tokio::spawn(async move {
            let res = run_compaction_task(CompactionParams {
                rt,
                emitter,
                session_id,
                provider,
                model_id,
                thinking_level,
                fixed_system_prefix,
                active_tools,
                custom_instructions,
                tokens_before_hint,
                overflow_recovery: false,
                cancel: cancel_clone,
            })
            .await;

            let error = res.err().map(|e| e.to_string());
            let _ = internal_tx.send(InternalEvent::CompactionFinished { error });
        });

        self.active_compaction = Some(ActiveTurn {
            cancel,
            _handle: handle,
        });
        Ok(())
    }

    async fn perform_reload(&mut self) -> DoorResult<()> {
        let rt = self.upgrade_runtime()?;
        let cwd = self.emitter.current_cwd();
        rt.reload_shared_configs().await;
        rt.ensure_project_hooks(&cwd);
        rt.reload_mcp(&cwd).await;
        let _ = rt.ext_catalog().reload();
        let _ = self.lua.reload(&rt.ext_catalog()).await;
        self.refresh_skills().await?;

        let scopes = rt.scopes_snapshot();
        let scope = resolve_scope(&scopes, &cwd);
        self.project_context = build_project_context(rt.paths(), &cwd, scope);
        let catalog = rt.catalog_snapshot();

        if let Ok(mut v) = self.emitter.live.write() {
            v.meta.scope_label = scope.map(|s| s.label.clone());
            v.meta.scope_root = scope.and_then(|s| s.roots.first().cloned());
            let (model_ref, levels, _) =
                resolve_model_display(&catalog, &v.model.provider, &v.model.id);
            v.model = model_ref;
            v.thinking_levels = levels;
            v.thinking_level = clamp_thinking_level(&v.thinking_levels, &v.thinking_level);
        }
        self.emitter.refresh_mcp_statuses(&rt, &cwd);
        self.emitter.emit_meta_updated();
        self.emitter.emit_notice(
            "info",
            "Reloaded configs, Lua hooks, skills, project context, and MCP.",
        );
        Ok(())
    }

    async fn refresh_skills(&mut self) -> DoorResult<()> {
        let rt = self.upgrade_runtime()?;
        let cwd = self.emitter.current_cwd();
        let scopes = rt.scopes_snapshot();
        let scope = resolve_scope(&scopes, &cwd);
        self.skills = Arc::new(rt.scan_skills(&cwd, scope).await);
        let updated_skills = skills_with_builtins(&self.skills);
        if let Ok(mut v) = self.emitter.live.write() {
            v.skills = updated_skills.clone();
        }
        self.emitter.emit(SessionEventPayload::SkillsUpdated {
            skills: updated_skills,
        });
        Ok(())
    }

    async fn refresh_context_after_compaction(&mut self) {
        let Some(rt) = self.runtime.upgrade() else {
            return;
        };
        let cwd = self.emitter.current_cwd();
        let scopes = rt.scopes_snapshot();
        let scope = resolve_scope(&scopes, &cwd);
        let subagent_ref = self
            .emitter
            .live
            .read()
            .ok()
            .and_then(|v| v.subagent_ref.clone());
        let prefix_inputs = prefix_inputs_for_session(
            subagent_ref.as_deref(),
            self.subagent_template_body.clone(),
        );
        let new_prefix = build_fixed_prefix(rt.paths(), &prefix_inputs);
        if new_prefix != self.fixed_system_prefix {
            self.fixed_system_prefix = new_prefix.clone();
            if let Err(err) = rt
                .store()
                .update_session_system_prompt_async(self.session_id.clone(), new_prefix)
                .await
            {
                warn!(session_id = %self.session_id, error = %err, "failed to persist refreshed system_prompt after compaction");
            }
        }
        self.project_context = build_project_context(rt.paths(), &cwd, scope);
        let _ = self.refresh_skills().await;
    }

    async fn perform_archive(&mut self, reason: Option<String>, force: bool) -> DoorResult<()> {
        let rt = self.upgrade_runtime()?;
        let running_bg = self.supervisor.running_count();
        let running_subs = rt.count_running_subagents(&self.session_id).await;
        let is_streaming = self.active_turn.is_some();
        let is_compacting = self.active_compaction.is_some();

        if !force && (is_streaming || is_compacting || running_bg > 0 || running_subs > 0) {
            return Err(DoorError::ActiveWork(format!(
                "cannot archive session: streaming={is_streaming}, compacting={is_compacting}, running_subagents={running_subs}, running_bg={running_bg}; pass force=true"
            )));
        }

        if force {
            self.suppress_parent_notify_on_abort = true;
            self.cancel_active_work();
            let _ = self.supervisor.stop_all().await;
            let _ = rt.agent_bus().stop(&self.session_id, None).await;
        }

        rt.store()
            .update_session_lifecycle_async(
                self.session_id.clone(),
                SessionLifecycle::Archived,
                reason.clone(),
            )
            .await?;

        if let Ok(mut v) = self.emitter.live.write() {
            v.meta.lifecycle = SessionLifecycle::Archived;
            v.meta.archive_reason = reason;
            v.status = SessionStatus::Stopped;
            v.is_streaming = false;
            v.is_compacting = false;
            v.attention = SessionAttention::None;
            v.attention_at = None;
        }
        self.should_exit = true;
        self.emitter.emit_meta_updated();
        rt.notify_catalog_changed();
        Ok(())
    }

    fn parent_session_id(&self) -> Option<SessionId> {
        self.emitter.live
            .read()
            .ok()
            .and_then(|v| v.meta.parent_session_id.clone())
    }

    fn parent_node_id(&self) -> Option<NodeId> {
        self.emitter.live
            .read()
            .ok()
            .and_then(|v| v.parent_node_id.clone())
    }

    fn upgrade_runtime(&self) -> DoorResult<Arc<NodeRuntime>> {
        self.runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))
    }
}

struct TurnRunContext {
    session_id: SessionId,
    runtime: Arc<NodeRuntime>,
    fixed_system_prefix: String,
    project_context: Option<String>,
    mcp_ready_rx: watch::Receiver<bool>,
    lua: Arc<SessionLuaRuntime>,
    skills: Arc<SkillRegistry>,
    supervisor: Arc<ProcessSupervisor>,
    pending_archive: PendingArchiveSlot,
    loaded_deferred: Arc<RwLock<HashSet<String>>>,
    pending_queue: Arc<Mutex<VecDeque<QueuedEntry>>>,
    emitter: SessionEmitter,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    cancel: CancellationToken,
    turn_index: u64,
    prompt_text: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn persist_user_entry(
    rt: &NodeRuntime,
    emitter: &SessionEmitter,
    text: String,
    images: Vec<ContentBlock>,
    skill: Option<UserSkill>,
    files: Vec<AttachedFile>,
    msg_id: Option<MsgId>,
    source: Option<String>,
) -> DoorResult<Option<Entry>> {
    let stored_images = persist_image_blocks(images, rt.store(), rt.node_id()).await?;
    let mut content = Vec::with_capacity(stored_images.len() + 1);
    if !text.is_empty() {
        content.push(ContentBlock::Text { text });
    }
    content.extend(stored_images);
    emitter
        .append_and_emit(
            rt,
            msg_id,
            EntryPayload::User {
                content,
                source,
                skill,
                files,
            },
        )
        .await
}

pub(crate) async fn wait_for_mcp_ready(rx: &mut watch::Receiver<bool>, cancel: &CancellationToken) {
    if *rx.borrow() {
        return;
    }
    let _ = tokio::time::timeout(MCP_INIT_WAIT_TIMEOUT, async {
        loop {
            if *rx.borrow() {
                break;
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                changed = rx.changed() => {
                    if changed.is_err() || *rx.borrow() {
                        break;
                    }
                }
            }
        }
    })
    .await;
}

const MAX_EMPTY_STREAM_RETRIES: usize = 2;
const MAX_OVERFLOW_RECOVERIES_PER_TURN: usize = 2;

struct CompactionParams {
    rt: Arc<NodeRuntime>,
    emitter: SessionEmitter,
    session_id: SessionId,
    provider: String,
    model_id: String,
    thinking_level: String,
    fixed_system_prefix: String,
    active_tools: Vec<ToolDefinition>,
    custom_instructions: Option<String>,
    tokens_before_hint: Option<u64>,
    overflow_recovery: bool,
    cancel: CancellationToken,
}

fn retry_sleep_duration(attempt: usize) -> Duration {
    #[cfg(test)]
    {
        let _ = attempt;
        Duration::from_millis(10)
    }
    #[cfg(not(test))]
    {
        Duration::from_secs((attempt as u64).clamp(1, 5))
    }
}

async fn sleep_or_cancel(delay: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => true,
        _ = tokio::time::sleep(delay) => false,
    }
}

async fn call_compaction_llm(
    rt: &NodeRuntime,
    req: door_proto::LlmRequest,
    cancel: &CancellationToken,
) -> DoorResult<String> {
    let mut attempt = 0usize;
    loop {
        if cancel.is_cancelled() {
            return Err(DoorError::Aborted);
        }
        let res = match rt.llm().stream(req.clone(), cancel.clone()).await {
            Ok(stream) => collect_text_stream(stream).await,
            Err(err) => Err(err),
        };
        match res {
            Ok(text) => return Ok(text),
            Err(DoorError::Aborted) => return Err(DoorError::Aborted),
            Err(err) if err.is_retryable_llm() && attempt < MAX_EMPTY_STREAM_RETRIES => {
                attempt += 1;
                warn!(
                    attempt = attempt,
                    error = %err,
                    "transient compaction LLM error, retrying"
                );
                if sleep_or_cancel(retry_sleep_duration(attempt), cancel).await {
                    return Err(DoorError::Aborted);
                }
            }
            Err(err) => return Err(err),
        }
    }
}

async fn run_compaction_task(params: CompactionParams) -> DoorResult<()> {
    let CompactionParams {
        rt,
        emitter,
        session_id,
        provider,
        model_id,
        thinking_level,
        fixed_system_prefix,
        active_tools,
        custom_instructions,
        tokens_before_hint,
        overflow_recovery,
        cancel,
    } = params;

    let cfg = rt.config_snapshot();
    let branch = rt
        .store()
        .get_active_branch_async(session_id.clone())
        .await?;
    let start_idx = latest_compaction_index(&branch).unwrap_or(0);
    let slice = &branch[start_idx..];

    let catalog = rt.catalog_snapshot();
    let resolved = catalog.resolve(&provider, &model_id)?;

    let mut kept_from_entry_id = if overflow_recovery {
        None
    } else {
        let kept = find_compaction_keep_from(&branch, cfg.compaction.keep_recent_tokens);
        // Ensure keeping the recent suffix actually frees at least half the window.
        if let Some(ref kept_id) = kept
            && resolved.context_window > 0
            && let Some(kept_idx) = branch.iter().position(|e| &e.id == kept_id)
        {
            let kept_tokens: usize = branch[kept_idx..].iter().map(estimate_entry_tokens).sum();
            if kept_tokens > resolved.context_window / 2 {
                None
            } else {
                kept
            }
        } else {
            kept
        }
    };

    let base_messages = compile_messages(&branch, Some(rt.store()));
    let mut prompt = load_compaction_prompt(&rt.paths().config_dir);
    if let Some(extra) = custom_instructions
        && !extra.trim().is_empty()
    {
        prompt.push_str("\n\nAdditional user instructions:\n");
        prompt.push_str(extra.trim());
    }

    let mut raw_summary: Option<String> = None;

    if !overflow_recovery {
        let mut messages = base_messages.clone();
        messages.push(LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::Text {
                text: prompt.clone(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        });
        // Preserve fixed_system_prefix, active tools, and session cache_key so
        // prompt cache and stateful bridges (agy-cli) stay warm without drop_live.
        let req = resolved.into_request(
            fixed_system_prefix.clone(),
            messages,
            active_tools,
            &thinking_level,
            Some(session_id.0.clone()),
        );
        match call_compaction_llm(&rt, req, &cancel).await {
            Ok(text) => raw_summary = Some(text),
            Err(err) if err.is_context_overflow() => {
                warn!(
                    session_id = %session_id,
                    error = %err,
                    "in-session compaction overflowed context window; falling back to trimmed compaction"
                );
                kept_from_entry_id = None;
            }
            Err(err) => return Err(err),
        }
    }

    let raw_summary = match raw_summary {
        Some(text) => text,
        None => {
            // Conservative byte budgets (~50% then ~18% of available context window at ~2 bytes/token)
            // so both English and Cyrillic/code transcripts fit below the hard limit.
            let avail_tokens = resolved
                .context_window
                .saturating_sub(cfg.compaction.reserve_tokens)
                .max(4096);
            let budgets = [avail_tokens.max(8192), (avail_tokens / 3).max(4096)];
            let mut last_err: Option<DoorError> = None;
            let mut result: Option<String> = None;

            for (idx, budget_bytes) in budgets.into_iter().enumerate() {
                let transcript = build_trimmed_compaction_transcript(&base_messages, budget_bytes);
                let content = format!("<conversation>\n{transcript}\n</conversation>\n\n{prompt}");
                let req = resolved.into_request(
                    fixed_system_prefix.clone(),
                    vec![LlmMessage {
                        role: LlmRole::User,
                        content: vec![ContentBlock::Text { text: content }],
                        tool_call_id: None,
                        tool_name: None,
                        is_error: false,
                    }],
                    Vec::new(),
                    &thinking_level,
                    None,
                );
                match call_compaction_llm(&rt, req, &cancel).await {
                    Ok(text) => {
                        result = Some(text);
                        break;
                    }
                    Err(err) if err.is_context_overflow() && idx + 1 < budgets.len() => {
                        warn!(
                            session_id = %session_id,
                            budget_bytes = budget_bytes,
                            error = %err,
                            "trimmed compaction still overflowed, shrinking budget"
                        );
                        last_err = Some(err);
                    }
                    Err(err) => return Err(err),
                }
            }
            match result {
                Some(text) => text,
                None => {
                    return Err(last_err.unwrap_or_else(|| {
                        DoorError::Internal("overflow compaction exhausted budgets".to_string())
                    }));
                }
            }
        }
    };

    let summary = extract_compaction_summary(&raw_summary);
    if summary.is_empty() {
        return Err(DoorError::Internal(
            "compaction LLM returned an empty summary".to_string(),
        ));
    }

    let tokens_before = tokens_before_hint.unwrap_or_else(|| {
        let chars: usize = slice
            .iter()
            .map(|e| e.payload.searchable_text().len())
            .sum();
        (chars / 4) as u64
    });

    let maybe_entry = rt
        .store()
        .append_entry_async(
            session_id.clone(),
            None,
            None,
            EntryPayload::Compaction {
                summary,
                tokens_before,
                kept_from_entry_id,
            },
        )
        .await?;
    if let Some(entry) = maybe_entry {
        let full_entries = rt.store().get_active_branch_async(session_id).await?;
        let visible = visible_branch_entries(&full_entries).to_vec();
        emitter.emit_entries_replaced(entry.seq, entry.created_at, visible);
    }
    Ok(())
}

async fn run_inline_compaction(
    ctx: &TurnRunContext,
    provider: &str,
    model_id: &str,
    thinking_level: &str,
    active_tools: Vec<ToolDefinition>,
    tokens_before_hint: Option<u64>,
    overflow_recovery: bool,
) -> DoorResult<()> {
    if let Ok(mut v) = ctx.emitter.live.write() {
        v.is_compacting = true;
    }
    ctx.emitter.emit(SessionEventPayload::CompactionState {
        active: true,
        error: None,
    });

    let res = run_compaction_task(CompactionParams {
        rt: Arc::clone(&ctx.runtime),
        emitter: ctx.emitter.clone(),
        session_id: ctx.session_id.clone(),
        provider: provider.to_string(),
        model_id: model_id.to_string(),
        thinking_level: thinking_level.to_string(),
        fixed_system_prefix: ctx.fixed_system_prefix.clone(),
        active_tools,
        custom_instructions: None,
        tokens_before_hint,
        overflow_recovery,
        cancel: ctx.cancel.clone(),
    })
    .await;

    if let Ok(mut v) = ctx.emitter.live.write() {
        v.is_compacting = false;
        v.last_activity_at = Utc::now().timestamp_millis();
        if res.is_ok()
            && let Some(ref mut cu) = v.stats.context_usage
        {
            cu.tokens = None;
            cu.percent = None;
        }
    }
    ctx.emitter.emit(SessionEventPayload::CompactionState {
        active: false,
        error: None,
    });
    res
}

async fn run_agent_turn_loop(mut ctx: TurnRunContext) {
    let started = Instant::now();
    let cfg = ctx.runtime.config_snapshot();
    let cwd = ctx.emitter.current_cwd();

    // Wait for initial scope/project MCP discovery before building round 0 tools and prompt tail.
    wait_for_mcp_ready(&mut ctx.mcp_ready_rx, &ctx.cancel).await;

    let blob_sink = Arc::new(StoreBlobSink::new(
        ctx.runtime.store().clone(),
        ctx.runtime.node_id().clone(),
    ));
    let output_guard = OutputGuard::new(cfg.output_guard.clone());

    let mut final_text = String::new();
    let mut final_stop_reason;
    let mut is_error = false;
    let mut aborted = false;
    let mut paused_for_restart = false;
    let mut last_context_tokens = None;
    let mut last_context_window = 200_000usize;
    let mut round = 0u64;
    let mut overflow_recoveries = 0usize;
    let mut compacted_this_round = false;

    'round: loop {
        if ctx.cancel.is_cancelled() {
            aborted = true;
            final_stop_reason = StopReason::Aborted;
            break;
        }
        if ctx.runtime.is_draining() {
            paused_for_restart = true;
            final_stop_reason = StopReason::EndTurn;
            break;
        }
        if round == 0 {
            drain_queued_steer_into_entries(&ctx).await;
        }

        // Build current tool registry for this round (reflecting newly loaded deferred tools).
        let loaded_set: HashSet<String> = ctx
            .loaded_deferred
            .read()
            .map(|s| s.clone())
            .unwrap_or_default();

        let (tool_map, active_tool_defs, unloaded_deferred_names) = build_round_tools(
            &ctx.runtime,
            &cfg,
            &cwd,
            &blob_sink,
            &ctx.supervisor,
            &ctx.skills,
            &ctx.lua,
            &ctx.pending_archive,
            &ctx.loaded_deferred,
            &loaded_set,
        );

        // Fire Lua before_turn hooks.
        let before_ctx = BeforeTurnContext {
            session_id: ctx.session_id.0.clone(),
            cwd: cwd.clone(),
            turn_index: ctx.turn_index + round,
            prompt: if round == 0 {
                ctx.prompt_text.clone()
            } else {
                None
            },
        };
        let lua_patches = ctx
            .lua
            .fire_before_turn(&before_ctx)
            .await
            .unwrap_or_default();

        // Compute dynamic tail sections and persist ONLY changed SystemUpdate entries.
        let scopes = ctx.runtime.scopes_snapshot();
        let scope = resolve_scope(&scopes, &cwd);
        let scope_agents_dirs = scope_agents_dirs(scope);
        let agent_templates =
            discover_agent_templates(&ctx.runtime.paths().config_dir, &scope_agents_dirs);

        let mcp_section = ctx.runtime.mcp().render_mcp_prompt_section(Some(&cwd));
        let available_nodes = ctx.runtime.agent_bus().available_nodes().await;
        let dynamic = DynamicSections {
            project_context: ctx.project_context.clone(),
            environment: collect_environment_section(&cwd),
            skills: ctx.skills.render_system_section(),
            mcp_servers: (!mcp_section.is_empty()).then_some(mcp_section),
            deferred_tools: render_deferred_tools_section(&unloaded_deferred_names),
            agents: render_agents_section(&agent_templates),
            nodes: render_nodes_section(&available_nodes, ctx.runtime.node_id()),
            lua_patches,
        };

        let mut branch = match ctx
            .runtime
            .store()
            .get_active_branch_async(ctx.session_id.clone())
            .await
        {
            Ok(b) => b,
            Err(err) => {
                is_error = true;
                final_stop_reason = StopReason::Error;
                final_text = err.to_string();
                break;
            }
        };

        let diffs = diff_tail_sections(&branch, &dynamic);
        for (section, content) in diffs {
            if let Ok(Some(entry)) = ctx
                .emitter
                .append_and_emit(
                    &ctx.runtime,
                    None,
                    EntryPayload::SystemUpdate { section, content },
                )
                .await
            {
                branch.push(entry);
            }
        }

        // Resolve model & compile wire messages (prefix is NEVER mutated!).
        let (provider, model_id, thinking_level) = ctx
            .emitter
            .live
            .read()
            .map(|v| {
                (
                    v.model.provider.clone(),
                    v.model.id.clone(),
                    v.thinking_level.clone(),
                )
            })
            .unwrap_or_else(|_| {
                (
                    cfg.default_provider.clone(),
                    cfg.default_model.clone(),
                    cfg.default_thinking_level.clone(),
                )
            });

        let provisional_entry_id = EntryId::new();

        let catalog = ctx.runtime.catalog_snapshot();
        let resolved = match catalog.resolve(&provider, &model_id) {
            Ok(r) => r,
            Err(err) => {
                let err_msg = err.to_string();
                is_error = true;
                final_stop_reason = StopReason::Error;
                final_text = err_msg.clone();
                persist_error_assistant(
                    &ctx,
                    provisional_entry_id,
                    &provider,
                    &model_id,
                    &err_msg,
                )
                .await;
                break;
            }
        };
        last_context_window = resolved.context_window;

        let messages = compile_messages(&branch, Some(ctx.runtime.store()));
        let llm_request = resolved.into_request(
            ctx.fixed_system_prefix.clone(),
            messages,
            active_tool_defs.clone(),
            &thinking_level,
            Some(ctx.session_id.0.clone()),
        );

        ctx.emitter.emit(
            SessionEventPayload::TurnStarted {
                entry_id: provisional_entry_id.clone(),
            },
        );

        let mut stream_retry = 0usize;

        let (
            mut blocks,
            active_thinking_idx,
            thinking_started,
            tool_calls_acc,
            usage,
            mut stop_reason,
            stream_error,
            stream_aborted,
        ) = loop {
            let mut blocks: Vec<ContentBlock> = Vec::new();
            let mut active_text_idx: Option<usize> = None;
            let mut active_thinking_idx: Option<usize> = None;
            let mut thinking_started: Option<Instant> = None;
            // Map tool call stream index -> (block_index, id, name, partial_json)
            let mut tool_calls_acc: BTreeMap<usize, (usize, String, String, String)> = BTreeMap::new();
            let mut usage = TokenUsage::default();
            let mut stop_reason = StopReason::EndTurn;
            let mut stream_error: Option<String> = None;
            let mut stream_aborted = false;

            let mut round_err: Option<DoorError> = None;
            let mut stream_opened = false;

            match ctx
                .runtime
                .llm()
                .stream(llm_request.clone(), ctx.cancel.clone())
                .await
            {
                Ok(mut stream) => {
                    stream_opened = true;
                    while let Some(item) = stream.next().await {
                        if ctx.cancel.is_cancelled() {
                            stream_aborted = true;
                            break;
                        }
                        match item {
                            Ok(LlmStreamEvent::TextDelta(delta)) => {
                                active_thinking_idx = None;
                                let idx = push_stream_delta(
                                    &mut blocks,
                                    &mut active_text_idx,
                                    false,
                                    &delta,
                                    &mut thinking_started,
                                );
                                ctx.emitter.emit(SessionEventPayload::ContentDelta {
                                    entry_id: provisional_entry_id.clone(),
                                    block_index: idx,
                                    delta: StreamDelta::Text { text: delta },
                                });
                            }
                            Ok(LlmStreamEvent::ThinkingDelta(delta)) => {
                                active_text_idx = None;
                                let idx = push_stream_delta(
                                    &mut blocks,
                                    &mut active_thinking_idx,
                                    true,
                                    &delta,
                                    &mut thinking_started,
                                );
                                ctx.emitter.emit(SessionEventPayload::ContentDelta {
                                    entry_id: provisional_entry_id.clone(),
                                    block_index: idx,
                                    delta: StreamDelta::Thinking { thinking: delta },
                                });
                            }
                            Ok(LlmStreamEvent::ThinkingSignature(sig)) => {
                                if let Some(idx) = active_thinking_idx {
                                    if let ContentBlock::Thinking {
                                        signature,
                                        duration_ms,
                                        ..
                                    } = &mut blocks[idx]
                                    {
                                        signature.get_or_insert_with(String::new).push_str(&sig);
                                        if let Some(st) = thinking_started {
                                            *duration_ms = Some(st.elapsed().as_millis() as u64);
                                        }
                                    }
                                } else if let Some(ContentBlock::Thinking { signature, .. }) =
                                    blocks.iter_mut().rev().find(|b| {
                                        matches!(b, ContentBlock::Thinking { redacted: false, .. })
                                    })
                                {
                                    signature.get_or_insert_with(String::new).push_str(&sig);
                                } else {
                                    blocks.push(ContentBlock::Thinking {
                                        thinking: String::new(),
                                        signature: Some(sig),
                                        redacted: false,
                                        duration_ms: None,
                                    });
                                }
                            }
                            Ok(LlmStreamEvent::RedactedThinking(data)) => {
                                active_text_idx = None;
                                active_thinking_idx = None;
                                blocks.push(ContentBlock::Thinking {
                                    thinking: data,
                                    signature: None,
                                    redacted: true,
                                    duration_ms: None,
                                });
                            }
                            Ok(LlmStreamEvent::ToolCallStart { index, id, name }) => {
                                active_text_idx = None;
                                active_thinking_idx = None;
                                let block_idx = blocks.len();
                                blocks.push(ContentBlock::ToolCall {
                                    id: id.clone(),
                                    name: name.clone(),
                                    arguments: json!({}),
                                });
                                tool_calls_acc
                                    .insert(index, (block_idx, id.clone(), name.clone(), String::new()));
                                ctx.emitter.emit(SessionEventPayload::ContentDelta {
                                    entry_id: provisional_entry_id.clone(),
                                    block_index: block_idx,
                                    delta: StreamDelta::ToolCallStart { id, name },
                                });
                            }
                            Ok(LlmStreamEvent::ToolCallArgsDelta {
                                index,
                                partial_json,
                            }) => {
                                if let Some((block_idx, _, _, buf)) = tool_calls_acc.get_mut(&index)
                                {
                                    buf.push_str(&partial_json);
                                    ctx.emitter.emit(SessionEventPayload::ContentDelta {
                                        entry_id: provisional_entry_id.clone(),
                                        block_index: *block_idx,
                                        delta: StreamDelta::ToolCallArgs { partial_json },
                                    });
                                }
                            }
                            Ok(LlmStreamEvent::Usage(u)) => {
                                usage = u;
                            }
                            Ok(LlmStreamEvent::Done {
                                stop_reason: sr,
                                usage: done_usage,
                            }) => {
                                stop_reason = sr;
                                if done_usage.total() > 0 {
                                    usage = done_usage;
                                }
                                break;
                            }
                            Err(DoorError::Aborted) => {
                                stream_aborted = true;
                                break;
                            }
                            Err(err) => {
                                round_err = Some(err);
                                break;
                            }
                        }
                    }
                }
                Err(DoorError::Aborted) => {
                    stream_aborted = true;
                }
                Err(err) => {
                    round_err = Some(err);
                }
            }

            if let Some(err) = round_err {
                // 1. Retry transient SSE/stream errors before any content was emitted.
                if !stream_aborted
                    && stream_opened
                    && blocks.is_empty()
                    && err.is_retryable_llm()
                    && stream_retry < MAX_EMPTY_STREAM_RETRIES
                {
                    stream_retry += 1;
                    let delay = retry_sleep_duration(stream_retry);
                    warn!(
                        session_id = %ctx.session_id,
                        attempt = stream_retry,
                        delay_ms = delay.as_millis() as u64,
                        error = %err,
                        "transient LLM stream error before first token, retrying"
                    );
                    if sleep_or_cancel(delay, &ctx.cancel).await {
                        stream_aborted = true;
                        break (
                            blocks,
                            active_thinking_idx,
                            thinking_started,
                            tool_calls_acc,
                            usage,
                            stop_reason,
                            stream_error,
                            stream_aborted,
                        );
                    }
                    continue;
                }

                // 2. Reactive auto-compaction on context overflow (before persisting any error).
                if !stream_aborted
                    && blocks.is_empty()
                    && cfg.compaction.enabled
                    && err.is_context_overflow()
                    && !compacted_this_round
                    && overflow_recoveries < MAX_OVERFLOW_RECOVERIES_PER_TURN
                {
                    overflow_recoveries += 1;
                    compacted_this_round = true;
                    warn!(
                        session_id = %ctx.session_id,
                        recovery = overflow_recoveries,
                        error = %err,
                        "context overflow detected; compacting session and retrying round"
                    );
                    match run_inline_compaction(
                        &ctx,
                        &provider,
                        &model_id,
                        &thinking_level,
                        active_tool_defs.clone(),
                        last_context_tokens,
                        true,
                    )
                    .await
                    {
                        Ok(()) => {
                            last_context_tokens = None;
                            continue 'round;
                        }
                        Err(DoorError::Aborted) => {
                            aborted = true;
                            final_stop_reason = StopReason::Aborted;
                            ctx.emitter.emit(SessionEventPayload::TurnEnded {
                                entry_id: provisional_entry_id,
                                stop_reason: StopReason::Aborted,
                                usage: TokenUsage::default(),
                                error_message: None,
                            });
                            break 'round;
                        }
                        Err(comp_err) => {
                            stream_error = Some(format!(
                                "{err} (auto-compaction recovery failed: {comp_err})"
                            ));
                            break (
                                blocks,
                                active_thinking_idx,
                                thinking_started,
                                tool_calls_acc,
                                usage,
                                stop_reason,
                                stream_error,
                                stream_aborted,
                            );
                        }
                    }
                }

                stream_error = Some(err.to_string());
            }
            break (
                blocks,
                active_thinking_idx,
                thinking_started,
                tool_calls_acc,
                usage,
                stop_reason,
                stream_error,
                stream_aborted,
            );
        };

        // Finalize thinking duration if open.
        if let Some(idx) = active_thinking_idx
            && let Some(ContentBlock::Thinking { duration_ms, .. }) = blocks.get_mut(idx)
            && duration_ms.is_none()
            && let Some(st) = thinking_started
        {
            *duration_ms = Some(st.elapsed().as_millis() as u64);
        }

        // Finalize parsed JSON arguments on ToolCall blocks.
        let mut parsed_tool_calls: Vec<(String, String, Value)> = Vec::new();
        for (_idx, (block_idx, id, name, raw_args)) in tool_calls_acc {
            let parsed = if raw_args.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str::<Value>(&raw_args)
                    .unwrap_or_else(|_| json!({ "_raw": raw_args }))
            };
            if let Some(ContentBlock::ToolCall { arguments, .. }) = blocks.get_mut(block_idx) {
                *arguments = parsed.clone();
            }
            parsed_tool_calls.push((id, name, parsed));
        }

        if stream_aborted || ctx.cancel.is_cancelled() {
            aborted = true;
            stop_reason = StopReason::Aborted;
        } else if stream_error.is_some() {
            is_error = true;
            stop_reason = StopReason::Error;
        } else if !parsed_tool_calls.is_empty() && stop_reason == StopReason::EndTurn {
            stop_reason = StopReason::ToolUse;
        }

        final_stop_reason = stop_reason.clone();
        final_text = extract_assistant_text(&blocks);
        if let Some(ref err_msg) = stream_error
            && final_text.is_empty()
        {
            final_text = err_msg.clone();
        }

        // Persist assistant entry and update usage/cost.
        let cost = resolved.pricing.estimate_cost(&usage).unwrap_or(0.0);
        if usage.total() > 0 {
            let _ = ctx
                .runtime
                .store()
                .add_session_usage_async(ctx.session_id.clone(), usage.clone(), cost)
                .await;
            let ctx_toks = usage.input + usage.cache_read + usage.cache_write + usage.output;
            if ctx_toks > 0 {
                last_context_tokens = Some(ctx_toks);
            }
        }

        let assistant_persisted = !blocks.is_empty() || stream_error.is_some() || !aborted;
        let persisted_entry_id = if assistant_persisted {
            match ctx
                .runtime
                .store()
                .append_entry_with_id_async(
                    ctx.session_id.clone(),
                    provisional_entry_id.clone(),
                    None,
                    None,
                    EntryPayload::Assistant {
                        content: blocks,
                        model: Some(model_id.clone()),
                        provider: Some(provider.clone()),
                        stop_reason: Some(stop_reason.clone()),
                        error_message: stream_error.clone(),
                        usage: Some(usage.clone()),
                    },
                )
                .await
            {
                Ok(Some(entry)) => {
                    let eid = entry.id.clone();
                    ctx.emitter.emit_entry(entry);
                    eid
                }
                _ => provisional_entry_id,
            }
        } else {
            provisional_entry_id
        };

        // Never leave orphaned ToolCall blocks persisted on stream abort or stream error.
        if assistant_persisted
            && (aborted || is_error || stop_reason != StopReason::ToolUse)
            && !parsed_tool_calls.is_empty()
        {
            for (call_id, tool_name, _) in &parsed_tool_calls {
                persist_aborted_tool_result(&ctx, call_id.clone(), tool_name.clone()).await;
            }
        }

        ctx.emitter.emit(
            SessionEventPayload::TurnEnded {
                entry_id: persisted_entry_id,
                stop_reason: stop_reason.clone(),
                usage: usage.clone(),
                error_message: stream_error.clone(),
            },
        );
        ctx.emitter
            .recompute_stats(
                &ctx.runtime,
                last_context_tokens,
                Some(resolved.context_window),
                None,
            )
            .await;

        if aborted || is_error || stop_reason != StopReason::ToolUse || parsed_tool_calls.is_empty()
        {
            break;
        }

        // Execute all tool calls concurrently and persist each result as soon as it is there: a reloaded page and a
        // crashed daemon then know what has finished. `compile_messages` restores the call order for the model.
        let mut running: FuturesUnordered<_> = parsed_tool_calls.into_iter().map(|(call_id, tool_name, args)| {
            let tool_impl = tool_map.get(&tool_name).cloned();
            let runtime = Arc::clone(&ctx.runtime);
            let lua = Arc::clone(&ctx.lua);
            let output_guard = output_guard.clone();
            let blob_sink = Arc::clone(&blob_sink);
            let cancel = ctx.cancel.clone();
            let emitter = ctx.emitter.clone();
            let session_id = ctx.session_id.clone();
            let cwd = cwd.clone();

            async move {
                let tool_started = Instant::now();
                if let Ok(mut v) = emitter.live.write() {
                    v.current_tool = Some(tool_name.clone());
                }
                emitter.emit(SessionEventPayload::ToolStarted {
                    tool_call_id: call_id.clone(),
                    tool_name: tool_name.clone(),
                    args: args.clone(),
                });

                // 1. Fire Lua tool_call hook (allow / rewrite / block).
                let effective_args = match lua
                    .fire_tool_call(&ToolCallContext {
                        tool_name: tool_name.clone(),
                        args: args.clone(),
                        cwd: cwd.clone(),
                        session_id: session_id.0.clone(),
                    })
                    .await
                {
                    Ok(ToolCallDecision::Allow) => Ok(args),
                    Ok(ToolCallDecision::Rewrite(rewritten)) => Ok(rewritten),
                    Ok(ToolCallDecision::Block(reason)) => Err(ToolOutput::error(format!(
                        "Tool call blocked by hook: {reason}"
                    ))),
                    Err(err) => {
                        warn!(tool = %tool_name, error = %err, "tool_call hook error; allowing");
                        Ok(args)
                    }
                };

                let is_mcp = parse_mcp_tool_name(&tool_name).is_some();

                let raw_output = match effective_args {
                    Err(blocked_output) => Ok(blocked_output),
                    Ok(final_args) => {
                        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
                        let forward_emitter = emitter.clone();
                        let forward_cid = call_id.clone();
                        let forwarder = tokio::spawn(async move {
                            while let Some(chunk) = out_rx.recv().await {
                                forward_emitter.emit(SessionEventPayload::ToolOutputDelta {
                                    tool_call_id: forward_cid.clone(),
                                    chunk,
                                });
                            }
                        });

                        // Scope `tctx` (which owns `out_tx`) strictly before `forwarder.await`
                        // so Lua, MCP, and unknown tool branches cannot deadlock waiting for EOF.
                        let exec_res = {
                            let tctx = ToolContext {
                                session_id: session_id.clone(),
                                node_id: runtime.node_id().clone(),
                                cwd: cwd.clone(),
                                tool_call_id: call_id.clone(),
                                cancel: cancel.clone(),
                                output_tx: Some(out_tx),
                            };

                            if let Some(tool) = tool_impl {
                                tool.execute(final_args, tctx).await
                            } else if lua.registered_tools().iter().any(|t| t.name == tool_name) {
                                drop(tctx);
                                lua.call_registered_tool(
                                    &tool_name,
                                    final_args,
                                    &cwd,
                                    session_id.as_str(),
                                )
                                .await
                            } else if is_mcp {
                                drop(tctx);
                                runtime
                                    .mcp()
                                    .call_tool(&tool_name, final_args, Some(&cwd), cancel.clone())
                                    .await
                            } else {
                                drop(tctx);
                                Ok(ToolOutput::error(format!("Unknown tool: {tool_name}")))
                            }
                        };

                        let _ = forwarder.await;
                        exec_res
                    }
                };

                let mut output = match raw_output {
                    Ok(o) => o,
                    Err(DoorError::Aborted) => {
                        return (call_id, tool_name, Err(DoorError::Aborted));
                    }
                    Err(err) => ToolOutput::error(err.to_string()),
                };

                // 2. Fire Lua tool_result hook.
                let plain_text = extract_assistant_text(&output.content);
                if let Ok(Some(patch)) = lua
                    .fire_tool_result(&ToolResultContext {
                        tool_name: tool_name.clone(),
                        text: plain_text,
                        is_error: output.is_error,
                        cwd: cwd.clone(),
                    })
                    .await
                {
                    let mut non_text: Vec<ContentBlock> = output
                        .content
                        .into_iter()
                        .filter(|b| !matches!(b, ContentBlock::Text { .. }))
                        .collect();
                    let mut new_content = vec![ContentBlock::Text { text: patch.text }];
                    new_content.append(&mut non_text);
                    output.content = new_content;
                    output.is_error = patch.is_error;
                }

                // 3. Apply OutputGuard (storing oversized full output into DoorStore blobs).
                let (mut guarded, full_blob) = output_guard
                    .apply(&tool_name, output, is_mcp, Some(blob_sink.as_ref()))
                    .await;

                // 4. Strip inline base64 from image blocks and ensure blob_hash + URL are set.
                if let Ok(persisted_blocks) =
                    persist_image_blocks(guarded.content.clone(), runtime.store(), runtime.node_id())
                        .await
                {
                    guarded.content = persisted_blocks;
                }

                let duration_ms = tool_started.elapsed().as_millis() as u64;
                emitter.emit(SessionEventPayload::ToolFinished {
                    tool_call_id: call_id.clone(),
                    tool_name: tool_name.clone(),
                    is_error: guarded.is_error,
                    duration_ms,
                    display: guarded.display.clone(),
                    details: guarded.details.clone(),
                });

                (call_id, tool_name, Ok((guarded, duration_ms, full_blob)))
            }
        }).collect();

        let mut any_aborted = false;
        let mut round_tool_result_tokens = 0u64;
        while let Some((tool_call_id, tool_name, res)) = running.next().await {
            match res {
                Ok((guarded, duration_ms, full_output_blob)) => {
                    if let Ok(Some(entry)) = ctx
                        .emitter
                        .append_and_emit(
                            &ctx.runtime,
                            None,
                            EntryPayload::ToolResult {
                                tool_call_id,
                                tool_name,
                                content: guarded.content,
                                is_error: guarded.is_error,
                                duration_ms: Some(duration_ms),
                                display: guarded.display,
                                details: guarded.details,
                                full_output_blob,
                            },
                        )
                        .await
                    {
                        round_tool_result_tokens = round_tool_result_tokens
                            .saturating_add(estimate_entry_tokens(&entry) as u64);
                    }
                }
                Err(DoorError::Aborted) => {
                    any_aborted = true;
                    persist_aborted_tool_result(&ctx, tool_call_id, tool_name).await;
                }
                Err(_) => {
                    persist_aborted_tool_result(&ctx, tool_call_id, tool_name).await;
                }
            }
        }
        drop(running);
        any_aborted |= ctx.cancel.is_cancelled();
        if let Ok(mut v) = ctx.emitter.live.write() {
            v.current_tool = None;
        }

        // Persist newly loaded deferred tools so session respawn preserves `tools` verbatim.
        let updated_deferred: Option<Vec<String>> = ctx
            .loaded_deferred
            .read()
            .ok()
            .filter(|current| **current != loaded_set)
            .map(|current| {
                let mut list: Vec<String> = current.iter().cloned().collect();
                list.sort();
                list
            });
        if let Some(list) = updated_deferred
            && let Err(err) = ctx
                .runtime
                .store()
                .update_session_loaded_deferred_async(ctx.session_id.clone(), list)
                .await
        {
            warn!(session_id = %ctx.session_id, error = %err, "failed to persist loaded_deferred");
        }

        if any_aborted {
            aborted = true;
            final_stop_reason = StopReason::Aborted;
            break;
        }

        // Drain any `steer` messages queued while tools were executing before next LLM round.
        drain_queued_steer_into_entries(&ctx).await;

        // Round barrier: pause cleanly between rounds when a scheduled restart is draining.
        if ctx.runtime.is_draining() {
            paused_for_restart = true;
            break;
        }

        // Proactive mid-turn auto-compaction before the next LLM round so long tool loops
        // compact while the prompt cache is warm instead of hitting context overflow.
        let projected_tokens =
            last_context_tokens.map(|t| t.saturating_add(round_tool_result_tokens));
        if cfg.compaction.enabled
            && last_context_window > 0
            && let Some(tokens) = projected_tokens
            && pct(tokens, last_context_window) >= cfg.compaction.auto_trigger_percent
        {
            match run_inline_compaction(
                &ctx,
                &provider,
                &model_id,
                &thinking_level,
                active_tool_defs,
                Some(tokens),
                false,
            )
            .await
            {
                Ok(()) => {
                    last_context_tokens = None;
                }
                Err(DoorError::Aborted) => {
                    aborted = true;
                    final_stop_reason = StopReason::Aborted;
                    break;
                }
                Err(err) => {
                    warn!(
                        session_id = %ctx.session_id,
                        error = %err,
                        "mid-turn auto-compaction failed; continuing turn"
                    );
                }
            }
        }

        compacted_this_round = false;
        round += 1;
    }

    let _ = ctx.internal_tx.send(InternalEvent::TurnFinished {
        stop_reason: final_stop_reason,
        final_text,
        is_error,
        aborted,
        paused_for_restart,
        elapsed_ms: started.elapsed().as_millis() as u64,
        last_context_tokens,
        context_window: last_context_window,
    });
}

async fn drain_queued_steer_into_entries(ctx: &TurnRunContext) {
    let steered: Vec<QueuedEntry> = ctx
        .pending_queue
        .lock()
        .map(|mut q| {
            let mut taken = Vec::new();
            let mut kept = VecDeque::new();
            while let Some(item) = q.pop_front() {
                if item.mode == "steer" {
                    taken.push(item);
                } else {
                    kept.push_back(item);
                }
            }
            *q = kept;
            taken
        })
        .unwrap_or_default();

    if steered.is_empty() {
        return;
    }

    ctx.emitter.sync_queue(&ctx.pending_queue);
    for item in steered {
        match item.payload {
            QueuedPayload::User {
                text,
                images,
                skill,
                files,
            } => {
                let _ = persist_user_entry(
                    &ctx.runtime,
                    &ctx.emitter,
                    text,
                    images,
                    skill,
                    files,
                    item.msg_id,
                    Some("user".to_string()),
                )
                .await;
            }
            QueuedPayload::HarnessEvent { event } => {
                let _ = ctx
                    .emitter
                    .append_and_emit(
                        &ctx.runtime,
                        item.msg_id,
                        EntryPayload::HarnessEvent { event },
                    )
                    .await;
            }
        }
    }
}

type RoundTools = (HashMap<String, Arc<dyn Tool>>, Vec<ToolDefinition>, Vec<String>);

#[allow(clippy::too_many_arguments)]
fn build_round_tools(
    runtime: &Arc<NodeRuntime>,
    cfg: &DoorConfig,
    cwd: &str,
    blob_sink: &Arc<StoreBlobSink>,
    supervisor: &Arc<ProcessSupervisor>,
    skills: &Arc<SkillRegistry>,
    lua: &Arc<SessionLuaRuntime>,
    pending_archive: &PendingArchiveSlot,
    loaded_deferred_lock: &Arc<RwLock<HashSet<String>>>,
    loaded_set: &HashSet<String>,
) -> RoundTools {
    let read_tool: Arc<dyn Tool> =
        Arc::new(ReadTool::new().with_blob_sink(Arc::clone(blob_sink) as Arc<dyn door_tools::BlobSink>));
    let bash_tool: Arc<dyn Tool> = Arc::new(
        BashTool::new()
            .with_default_timeout_secs(cfg.background.default_timeout_secs)
            .with_auto_background_secs(cfg.background.auto_background_secs)
            .with_handoff(Arc::clone(supervisor) as Arc<dyn door_tools::BackgroundHandoff>),
    );
    let skill_tool: Arc<dyn Tool> = Arc::new(SkillTool::new(Arc::clone(skills)));

    let bus = runtime.agent_bus();
    let agent_spawn: Arc<dyn Tool> =
        Arc::new(AgentSpawnTool::new(Arc::clone(&bus)).with_node_param(cfg.federation.is_enabled()));
    let agent_send: Arc<dyn Tool> = Arc::new(AgentSendTool::new(Arc::clone(&bus)));
    let agent_list: Arc<dyn Tool> = Arc::new(AgentListTool::new(Arc::clone(&bus)));
    let agent_stop: Arc<dyn Tool> = Arc::new(AgentStopTool::new(bus));

    let monitor_tool: Arc<dyn Tool> = Arc::new(MonitorTool::new(Arc::clone(supervisor)));
    let bg_stop_tool: Arc<dyn Tool> = Arc::new(BgStopTool::new(Arc::clone(supervisor)));
    let archive_tool: Arc<dyn Tool> = Arc::new(SessionArchiveTool::new(
        Arc::downgrade(runtime),
        Arc::clone(supervisor),
        pending_archive.clone(),
    ));
    let mcp = runtime.mcp();

    let mut all_builtins: Vec<Arc<dyn Tool>> = vec![
        read_tool,
        bash_tool,
        skill_tool,
        agent_spawn,
        agent_send,
        agent_list,
        agent_stop,
        monitor_tool,
        bg_stop_tool,
        archive_tool,
    ];
    if cfg.web_search.enabled {
        all_builtins.push(Arc::new(WebSearchTool::new(Arc::downgrade(runtime))));
    }
    if cfg.session_search.enabled {
        all_builtins.push(Arc::new(SessionSearchTool::new(Arc::downgrade(runtime))));
        all_builtins.push(Arc::new(SessionReadTool::new(Arc::downgrade(runtime))));
    }
    if cfg.mcp.expose_resources {
        all_builtins.push(Arc::new(ListMcpResourcesTool::new(mcp.clone())));
        all_builtins.push(Arc::new(ListMcpResourceTemplatesTool::new(mcp.clone())));
        all_builtins.push(Arc::new(ReadMcpResourceTool::new(mcp.clone())));
    }

    let lua_tools = lua.registered_tools();
    let mut extra_deferred_defs: Vec<ToolDefinition> = all_builtins
        .iter()
        .map(|t| t.definition())
        .filter(|d| d.exposure == ToolExposure::Deferred)
        .collect();
    for lt in &lua_tools {
        if lt.exposure == ToolExposure::Deferred {
            extra_deferred_defs.push(lt.clone());
        }
    }

    let tool_search: Arc<dyn Tool> = Arc::new(
        ToolSearchTool::new(mcp.clone(), Arc::clone(loaded_deferred_lock))
            .with_extra_deferred(extra_deferred_defs),
    );
    all_builtins.push(tool_search);

    let mut tool_map: HashMap<String, Arc<dyn Tool>> = HashMap::new();
    let mut active_defs: Vec<ToolDefinition> = Vec::new();
    let mut deferred_names: Vec<String> = Vec::new();

    for tool in all_builtins {
        let def = tool.definition();
        let name = def.name.clone();
        if def.exposure == ToolExposure::Eager || loaded_set.contains(&name) {
            active_defs.push(def);
        } else {
            deferred_names.push(name.clone());
        }
        tool_map.insert(name, tool);
    }

    // Add Lua-registered tools.
    for lt in lua_tools {
        if lt.exposure == ToolExposure::Eager || loaded_set.contains(&lt.name) {
            active_defs.push(lt);
        } else {
            deferred_names.push(lt.name);
        }
    }

    // Add MCP tools.
    let (mcp_active, mcp_deferred) = mcp.get_tools_for_session(Some(cwd), loaded_set);
    active_defs.extend(mcp_active);
    deferred_names.extend(mcp_deferred);

    deferred_names.sort();
    deferred_names.dedup();

    (tool_map, active_defs, deferred_names)
}

async fn persist_aborted_tool_result(
    ctx: &TurnRunContext,
    tool_call_id: String,
    tool_name: String,
) {
    let _ = ctx
        .emitter
        .append_and_emit(
            &ctx.runtime,
            None,
            EntryPayload::ToolResult {
                tool_call_id,
                tool_name,
                content: vec![ContentBlock::Text {
                    text: "Tool execution aborted.".to_string(),
                }],
                is_error: true,
                duration_ms: Some(0),
                display: None,
                details: None,
                full_output_blob: None,
            },
        )
        .await;
}

async fn persist_error_assistant(
    ctx: &TurnRunContext,
    entry_id: EntryId,
    provider: &str,
    model_id: &str,
    err_msg: &str,
) {
    let mut final_id = entry_id.clone();
    if let Ok(Some(entry)) = ctx
        .runtime
        .store()
        .append_entry_with_id_async(
            ctx.session_id.clone(),
            entry_id,
            None,
            None,
            EntryPayload::Assistant {
                content: Vec::new(),
                model: Some(model_id.to_string()),
                provider: Some(provider.to_string()),
                stop_reason: Some(StopReason::Error),
                error_message: Some(err_msg.to_string()),
                usage: None,
            },
        )
        .await
    {
        final_id = entry.id.clone();
        ctx.emitter.emit_entry(entry);
    }
    ctx.emitter.emit(
        SessionEventPayload::TurnEnded {
            entry_id: final_id,
            stop_reason: StopReason::Error,
            usage: TokenUsage::default(),
            error_message: Some(err_msg.to_string()),
        },
    );
}

fn push_stream_delta(
    blocks: &mut Vec<ContentBlock>,
    active_idx: &mut Option<usize>,
    is_thinking: bool,
    delta: &str,
    thinking_started: &mut Option<Instant>,
) -> usize {
    let idx = match *active_idx {
        Some(i) => i,
        None => {
            let i = blocks.len();
            if is_thinking {
                *thinking_started = Some(Instant::now());
                blocks.push(ContentBlock::Thinking {
                    thinking: String::new(),
                    signature: None,
                    redacted: false,
                    duration_ms: None,
                });
            } else {
                blocks.push(ContentBlock::Text {
                    text: String::new(),
                });
            }
            *active_idx = Some(i);
            i
        }
    };
    match &mut blocks[idx] {
        ContentBlock::Thinking { thinking, .. } if is_thinking => thinking.push_str(delta),
        ContentBlock::Text { text } if !is_thinking => text.push_str(delta),
        _ => {}
    }
    idx
}

pub(crate) fn extract_assistant_text(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn cap_subagent_output(text: String, max_bytes: usize) -> String {
    if max_bytes == 0 || text.len() <= max_bytes {
        return text;
    }
    let head = truncate_utf8(&text, max_bytes);
    format!(
        "{head}\n... [subagent output truncated to {} bytes]",
        head.len()
    )
}

fn split_slash_command(trimmed: &str) -> (&str, &str) {
    let without_slash = &trimmed[1..];
    match without_slash.split_once(char::is_whitespace) {
        Some((cmd, rest)) => (cmd.trim(), rest.trim()),
        None => (without_slash.trim(), ""),
    }
}

fn dialog_id(dialog: &SessionDialog) -> &str {
    match dialog {
        SessionDialog::Confirm { id, .. }
        | SessionDialog::Select { id, .. }
        | SessionDialog::Input { id, .. }
        | SessionDialog::OAuth { id, .. } => id,
    }
}

pub(crate) fn resolve_model_display(
    catalog: &ModelCatalog,
    provider: &str,
    model_id: &str,
) -> (ModelRef, Vec<String>, usize) {
    if let Ok(resolved) = catalog.resolve(provider, model_id) {
        (
            resolved.to_model_ref(),
            resolved.thinking_levels,
            resolved.context_window,
        )
    } else {
        (
            ModelRef {
                provider: provider.to_string(),
                id: model_id.to_string(),
                name: None,
                reasoning: None,
                context_window: Some(200_000),
                max_tokens: None,
            },
            vec!["off".to_string()],
            200_000,
        )
    }
}

pub(crate) fn last_turn_context_tokens(entries: &[Entry]) -> Option<u64> {
    let start_idx = latest_compaction_index(entries).unwrap_or(0);
    for entry in entries[start_idx..].iter().rev() {
        if let EntryPayload::Assistant {
            usage: Some(ref u), ..
        } = entry.payload
        {
            let total = u.input + u.cache_read + u.cache_write + u.output;
            if total > 0 {
                return Some(total);
            }
        }
    }
    None
}

pub(crate) fn compute_session_stats(
    entries: &[Entry],
    usage: &TokenUsage,
    cost: f64,
    last_context_tokens: Option<u64>,
    context_window: usize,
) -> SessionStats {
    let mut user_messages = 0usize;
    let mut assistant_messages = 0usize;
    let mut tool_calls = 0usize;
    let mut tool_results = 0usize;
    let mut last_turn_usage: Option<TokenUsage> = None;

    for entry in entries {
        match &entry.payload {
            EntryPayload::User { .. } => user_messages += 1,
            EntryPayload::Assistant { content, usage: entry_usage, .. } => {
                assistant_messages += 1;
                tool_calls += content
                    .iter()
                    .filter(|b| matches!(b, ContentBlock::ToolCall { .. }))
                    .count();
                if let Some(u) = entry_usage
                    && u.input + u.cache_read + u.cache_write > 0
                {
                    last_turn_usage = Some(u.clone());
                }
            }
            EntryPayload::ToolResult { .. } => tool_results += 1,
            _ => {}
        }
    }

    SessionStats {
        user_messages,
        assistant_messages,
        tool_calls,
        tool_results,
        total_messages: user_messages + assistant_messages + tool_results,
        tokens: usage.clone(),
        last_turn_usage,
        cost,
        context_usage: Some(ContextUsage {
            tokens: last_context_tokens,
            context_window,
            percent: last_context_tokens.map(|t| pct(t, context_window)),
        }),
    }
}

fn pct(tokens: u64, context_window: usize) -> f64 {
    if context_window == 0 {
        0.0
    } else {
        (tokens as f64 / context_window as f64) * 100.0
    }
}

const PROVISIONAL_TITLE_MAX_CHARS: usize = 60;
const AUTO_TITLE_MAX_CHARS: usize = 80;

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let prefix: String = text.chars().take(keep).collect();
    format!("{}...", prefix.trim_end())
}

/// Derives an immediate fallback session title from structured user input.
pub(crate) fn fallback_title_from_user(
    raw: &str,
    skill: Option<&UserSkill>,
    files: &[AttachedFile],
) -> String {
    if skill.is_none() && files.is_empty() {
        return fallback_title_from_text(raw);
    }
    let body: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let label = match (skill.map(|s| format!("/{}", s.name)), body.is_empty()) {
        (Some(sk), true) => sk,
        (Some(sk), false) => format!("{sk} {body}"),
        (None, false) => body,
        (None, true) => files
            .iter()
            .map(|f| f.name.as_str())
            .filter(|n| !n.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
    };
    let normalized: String = label.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return String::new();
    }
    truncate_chars(&normalized, PROVISIONAL_TITLE_MAX_CHARS)
}

/// Derives an immediate fallback session title from the first user message.
pub(crate) fn fallback_title_from_text(raw: &str) -> String {
    let mut rest = raw.trim();
    let mut skill_prefix: Option<String> = None;

    if let Some(after_open) = rest.strip_prefix("<skill ")
        && let Some(end_tag_pos) = after_open.find("</skill>")
    {
        let header = &after_open[..after_open.find('>').unwrap_or(end_tag_pos)];
        if let Some(name) = extract_xml_attr(header, "name") {
            skill_prefix = Some(format!("/{name}"));
        }
        rest = after_open[end_tag_pos + "</skill>".len()..].trim();
    }

    let mut cleaned = String::with_capacity(rest.len());
    let mut attached_names: Vec<String> = Vec::new();
    let mut cursor = rest;
    while let Some(start) = cursor.find("<attached_file ") {
        cleaned.push_str(&cursor[..start]);
        let after_start = &cursor[start..];
        if let Some(end) = after_start.find("</attached_file>") {
            let header = &after_start[..after_start.find('>').unwrap_or(end)];
            if let Some(name) = extract_xml_attr(header, "name") {
                attached_names.push(name.to_string());
            }
            cursor = &after_start[end + "</attached_file>".len()..];
        } else {
            cleaned.push_str(after_start);
            cursor = "";
            break;
        }
    }
    cleaned.push_str(cursor);

    let body: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let label = match (skill_prefix, body.is_empty()) {
        (Some(skill), true) => skill,
        (Some(skill), false) => format!("{skill} {body}"),
        (None, false) => body,
        (None, true) => attached_names.join(", "),
    };

    let normalized: String = label.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return String::new();
    }
    truncate_chars(&normalized, PROVISIONAL_TITLE_MAX_CHARS)
}

const TITLE_TRANSCRIPT_PER_MSG_CHARS: usize = 600;

/// Calls the configured `[auto_title]` model with a pre-wrapped input payload and returns
/// the cleaned single-line title, or a user-facing error message.
pub(crate) async fn generate_auto_title_text(
    rt: &NodeRuntime,
    session_id: &SessionId,
    wrapped_input: String,
) -> Result<String, String> {
    let cfg = rt.config_snapshot();
    let catalog = rt.catalog_snapshot();

    // Never fall back to the session model for detached auto-title.
    let Some((provider, model_id)) = resolve_provider_model(
        &catalog,
        &cfg,
        cfg.auto_title.provider.as_deref(),
        cfg.auto_title.model.as_deref(),
    ) else {
        warn!(
            session_id = %session_id,
            "auto-title requested but provider/model is not configured"
        );
        return Err("Auto-title skipped: auto_title.model is not configured.".to_string());
    };

    let resolved = catalog.resolve(&provider, &model_id).map_err(|err| {
        warn!(
            session_id = %session_id,
            provider = %provider,
            model = %model_id,
            error = %err,
            "auto-title model resolution failed"
        );
        format!("Auto-title failed ({provider}/{model_id}): {err}")
    })?;

    let system_prompt = load_auto_title_prompt(&rt.paths().config_dir);
    let mut req = resolved.into_request(
        system_prompt,
        vec![LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::Text {
                text: wrapped_input,
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        }],
        Vec::new(),
        "off",
        None,
    );
    req.max_tokens = cfg.auto_title.max_tokens.max(16);

    let timeout_ms = cfg.auto_title.timeout_ms.clamp(1_000, 120_000);
    let timeout = Duration::from_millis(timeout_ms);
    let llm = rt.llm();
    let cancel = CancellationToken::new();
    let cancel_for_stream = cancel.clone();

    let fetch_result = tokio::time::timeout(timeout, async move {
        let stream = llm
            .stream(req, cancel_for_stream)
            .await
            .map_err(|e| e.to_string())?;
        let raw = collect_text_stream(stream)
            .await
            .map_err(|e| e.to_string())?;
        let title = parse_auto_title(&raw);
        if title.is_empty() {
            return Err("model returned an empty title".to_string());
        }
        Ok(title)
    })
    .await;

    match fetch_result {
        Ok(Ok(title)) => Ok(title),
        Ok(Err(reason)) => {
            warn!(
                session_id = %session_id,
                provider = %provider,
                model = %model_id,
                error = %reason,
                "auto-title generation failed"
            );
            Err(format!("Auto-title failed ({provider}/{model_id}): {reason}"))
        }
        Err(_) => {
            cancel.cancel();
            let secs = (timeout_ms + 500) / 1_000;
            warn!(
                session_id = %session_id,
                provider = %provider,
                model = %model_id,
                timeout_ms,
                "auto-title generation timed out"
            );
            Err(format!(
                "Auto-title failed ({provider}/{model_id}): timed out after {secs}s"
            ))
        }
    }
}

fn extract_plain_text_blocks(content: &[ContentBlock]) -> String {
    content
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => {
                let t = text.trim();
                (!t.is_empty()).then_some(t)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Extracts only User and Assistant text turns (no tool calls/results, thinking,
/// system updates, attached file bodies, or expanded skills), clips to `max_chars`,
/// and wraps inside `<conversation>` tags for `auto-title.md`.
pub(crate) fn build_auto_title_transcript(entries: &[Entry], max_chars: usize) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    for entry in entries {
        match &entry.payload {
            EntryPayload::User { content, skill, .. } => {
                let raw = extract_plain_text_blocks(content);
                let combined = match (skill.as_ref().map(|s| format!("/{}", s.name)), raw.is_empty()) {
                    (Some(s), true) => s,
                    (Some(s), false) => format!("{s} {raw}"),
                    (None, false) => raw,
                    (None, true) => continue,
                };
                let clipped = truncate_chars(combined.trim(), TITLE_TRANSCRIPT_PER_MSG_CHARS);
                if !clipped.is_empty() {
                    lines.push(format!("User: {clipped}"));
                }
            }
            EntryPayload::Assistant { content, .. } => {
                let raw = extract_plain_text_blocks(content);
                let clipped = truncate_chars(raw.trim(), TITLE_TRANSCRIPT_PER_MSG_CHARS);
                if !clipped.is_empty() {
                    lines.push(format!("Assistant: {clipped}"));
                }
            }
            _ => {}
        }
    }
    if lines.is_empty() {
        return None;
    }

    let budget = max_chars.max(256);
    let joined = lines.join("\n\n");
    let body = if joined.chars().count() <= budget {
        joined
    } else if lines.len() == 1 {
        truncate_chars(&joined, budget)
    } else {
        let marker = "\n\n[...]\n\n";
        let first = truncate_chars(&lines[0], budget / 3);
        let remaining = budget.saturating_sub(first.chars().count() + marker.chars().count());
        let mut tail: Vec<&str> = Vec::new();
        let mut tail_chars = 0usize;
        for line in lines[1..].iter().rev() {
            let add = line.chars().count() + if tail.is_empty() { 0 } else { 2 };
            if tail_chars + add > remaining {
                break;
            }
            tail.push(line.as_str());
            tail_chars += add;
        }
        if tail.is_empty() {
            let last = truncate_chars(lines.last().unwrap(), remaining);
            format!("{first}{marker}{last}")
        } else {
            tail.reverse();
            format!("{first}{marker}{}", tail.join("\n\n"))
        }
    };

    let escaped = body
        .replace("</conversation>", "<\\/conversation>")
        .replace("</CONVERSATION>", "<\\/CONVERSATION>");
    Some(format!(
        "Title this conversation.\n\n<conversation>\n{escaped}\n</conversation>"
    ))
}

/// Clips and wraps the user message excerpt inside `<user_message>` tags for `auto-title.md`.
pub(crate) fn clip_auto_title_input(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.trim().chars().collect();
    let marker = "\n[...truncated...]\n";
    let clipped = if chars.len() <= max_chars {
        chars.into_iter().collect::<String>()
    } else if max_chars <= marker.len() + 16 {
        chars.into_iter().take(max_chars).collect::<String>()
    } else {
        let budget = max_chars - marker.len();
        let head_len = (budget * 6) / 10;
        let tail_len = budget - head_len;
        let head: String = chars[..head_len].iter().collect();
        let tail: String = chars[chars.len() - tail_len..].iter().collect();
        format!("{}{marker}{}", head.trim_end(), tail.trim_start())
    };
    let escaped = clipped
        .replace("</user_message>", "<\\/user_message>")
        .replace("</USER_MESSAGE>", "<\\/USER_MESSAGE>");
    format!("Title this user message.\n\n<user_message>\n{escaped}\n</user_message>")
}

fn extract_xml_attr<'a>(header: &'a str, attr: &str) -> Option<&'a str> {
    let needle = format!("{attr}=\"");
    let after = header.get(header.find(&needle)? + needle.len()..)?;
    let val = after.get(..after.find('"')?)?.trim();
    (!val.is_empty()).then_some(val)
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let prefix_chars = prefix.chars().count();
    let mut iter = s.char_indices();
    let mut end_byte = s.len();
    for (i, (byte_idx, _)) in iter.by_ref().enumerate() {
        if i == prefix_chars {
            end_byte = byte_idx;
            break;
        }
    }
    if s.chars().count() < prefix_chars {
        return None;
    }
    let head = &s[..end_byte];
    if head.to_lowercase() == prefix {
        Some(&s[end_byte..])
    } else {
        None
    }
}

/// Cleans raw auto-title model output into a single-line plain-text title.
pub(crate) fn parse_auto_title(raw: &str) -> String {
    let without_think = strip_xml_blocks_ci(raw, "think");
    let trimmed = without_think.trim();
    let without_fences = if let Some(after_open) = trimmed.strip_prefix("```") {
        let after_lang = match after_open.find('\n') {
            Some(idx) => &after_open[idx + 1..],
            None => after_open,
        };
        after_lang.trim_end().trim_end_matches("```").trim()
    } else {
        trimmed
    };

    let Some(first_line) = without_fences
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
    else {
        return String::new();
    };

    let no_heading = first_line.trim_start_matches('#').trim();
    let no_label = strip_prefix_ci(no_heading, "title:")
        .or_else(|| strip_prefix_ci(no_heading, "заголовок:"))
        .map(str::trim)
        .unwrap_or(no_heading);

    let quote_chars: &[char] = &['"', '\'', '`', '«', '»', '“', '”', '„'];
    let no_quotes = no_label.trim_matches(quote_chars).trim();
    let no_ctrl: String = no_quotes
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed: String = no_ctrl.split_whitespace().collect::<Vec<_>>().join(" ");
    let no_period = collapsed.trim_end_matches('.').trim();
    if no_period.is_empty() {
        return String::new();
    }
    if no_period.chars().count() <= AUTO_TITLE_MAX_CHARS {
        no_period.to_string()
    } else {
        no_period
            .chars()
            .take(AUTO_TITLE_MAX_CHARS)
            .collect::<String>()
            .trim()
            .to_string()
    }
}
