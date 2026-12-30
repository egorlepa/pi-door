use crate::ids::{EntryId, MsgId, NodeId, SessionId};
use crate::message::{AgentSendMode, AttachedFile, BackgroundTaskEventKind, BackgroundTaskKind, ContentBlock, Entry, ModelRef, StopReason, TokenUsage, ToolDisplay, UserSkill};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionLifecycle {
    Active,
    Archived,
}

impl SessionLifecycle {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionLifecycle::Active => "active",
            SessionLifecycle::Archived => "archived",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "archived" => SessionLifecycle::Archived,
            _ => SessionLifecycle::Active,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Saved,
    Idle,
    Running,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionAttention {
    None,
    Done,
    Error,
    Dialog,
}

impl SessionAttention {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionAttention::None => "none",
            SessionAttention::Done => "done",
            SessionAttention::Error => "error",
            SessionAttention::Dialog => "dialog",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "done" => SessionAttention::Done,
            "error" => SessionAttention::Error,
            "dialog" => SessionAttention::Dialog,
            _ => SessionAttention::None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SubagentStatus {
    Starting,
    Running,
    Idle,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub id: SessionId,
    pub node_id: NodeId,
    pub r#ref: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    pub status: SubagentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_tool: Option<String>,
    pub turns: u32,
    pub tokens: u64,
    pub started_at: i64,
    pub active_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_started_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskSummary {
    pub id: String,
    pub kind: String,
    pub command: String,
    pub started_at: i64,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ComposerAction {
    pub label: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UiConfigResponse {
    #[serde(default)]
    pub composer_actions: Vec<ComposerAction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    pub status: String,
    pub transport: String,
    pub tool_count: usize,
    #[serde(default)]
    pub oauth_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub scope: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum McpAction {
    Reconnect,
    Disconnect,
    Login,
    Logout,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub tokens: Option<u64>,
    pub context_window: usize,
    pub percent: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionStats {
    pub user_messages: usize,
    pub assistant_messages: usize,
    pub tool_calls: usize,
    pub tool_results: usize,
    pub total_messages: usize,
    pub tokens: TokenUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_usage: Option<TokenUsage>,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<ContextUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPromptItem {
    pub id: String,
    pub mode: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<UserSkill>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<AttachedFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ContentBlock>,
    pub image_count: usize,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionUiStatus {
    pub key: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionUiWidget {
    pub key: String,
    pub lines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placement: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionDialog {
    Confirm {
        id: String,
        title: String,
        message: String,
    },
    Select {
        id: String,
        title: String,
        options: Vec<String>,
    },
    Input {
        id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
    },
    #[serde(rename = "oauth")]
    OAuth {
        id: String,
        title: String,
        url: String,
        #[serde(rename = "serverName")]
        server_name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DialogResponse {
    Confirm { confirmed: bool },
    Select { value: Option<String> },
    Input { value: Option<String> },
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: SessionId,
    pub node_id: NodeId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<SessionId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_node_id: Option<NodeId>,
    pub cwd: String,
    pub title: String,
    pub status: SessionStatus,
    pub lifecycle: SessionLifecycle,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_reason: Option<String>,
    pub attention: SessionAttention,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attention_at: Option<i64>,
    pub active_work: bool,
    #[serde(default)]
    pub paused_for_restart: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_root: Option<String>,
    pub model: ModelRef,
    pub thinking_level: String,
    pub last_seq: u64,
    pub last_seen_seq: u64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagents: Vec<SubagentSummary>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub node_offline: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: SessionId,
    pub node_id: NodeId,
    pub cwd: String,
    pub title: String,
    pub lifecycle: SessionLifecycle,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<SessionId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub meta: SessionMeta,
    pub status: SessionStatus,
    pub model: ModelRef,
    pub thinking_level: String,
    pub thinking_levels: Vec<String>,
    pub is_streaming: bool,
    pub is_compacting: bool,
    #[serde(default)]
    pub paused_for_restart: bool,
    pub last_seq: u64,
    pub entries: Vec<Entry>,
    pub models: Vec<ModelRef>,
    pub queue: Vec<QueuedPromptItem>,
    pub statuses: Vec<ExtensionUiStatus>,
    pub widgets: Vec<ExtensionUiWidget>,
    pub subagents: Vec<SubagentSummary>,
    pub background_tasks: Vec<BackgroundTaskSummary>,
    pub skills: Vec<SkillSummary>,
    pub mcp_servers: Vec<McpServerStatus>,
    pub stats: SessionStats,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_dialog: Option<SessionDialog>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "deltaType", rename_all = "snake_case")]
pub enum StreamDelta {
    Text { text: String },
    Thinking { thinking: String },
    ToolCallStart { id: String, name: String },
    ToolCallArgs {
        #[serde(rename = "partialJson")]
        partial_json: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEventPayload {
    TurnStarted {
        #[serde(rename = "entryId")]
        entry_id: EntryId,
    },
    ContentDelta {
        #[serde(rename = "entryId")]
        entry_id: EntryId,
        #[serde(rename = "blockIndex")]
        block_index: usize,
        delta: StreamDelta,
    },
    TurnEnded {
        #[serde(rename = "entryId")]
        entry_id: EntryId,
        #[serde(rename = "stopReason")]
        stop_reason: StopReason,
        usage: TokenUsage,
        #[serde(rename = "errorMessage", skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
    },
    EntryAppended {
        entry: Entry,
    },
    EntriesReplaced {
        entries: Vec<Entry>,
    },
    ToolStarted {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[ts(type = "Record<string, unknown>")]
        args: Value,
    },
    ToolOutputDelta {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        chunk: String,
    },
    ToolFinished {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        display: Option<ToolDisplay>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(type = "Record<string, unknown> | undefined")]
        details: Option<Value>,
    },
    QueueUpdated {
        items: Vec<QueuedPromptItem>,
    },
    CompactionState {
        active: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    SubagentsUpdated {
        agents: Vec<SubagentSummary>,
    },
    BackgroundTasksUpdated {
        tasks: Vec<BackgroundTaskSummary>,
    },
    SkillsUpdated {
        skills: Vec<SkillSummary>,
    },
    McpServersUpdated {
        servers: Vec<McpServerStatus>,
    },
    StatusesUpdated {
        statuses: Vec<ExtensionUiStatus>,
    },
    WidgetsUpdated {
        widgets: Vec<ExtensionUiWidget>,
    },
    StatsUpdated {
        stats: SessionStats,
    },
    SessionMetaUpdated {
        meta: SessionMeta,
        model: ModelRef,
        #[serde(rename = "thinkingLevel")]
        thinking_level: String,
        #[serde(rename = "thinkingLevels")]
        thinking_levels: Vec<String>,
        status: SessionStatus,
        #[serde(rename = "pausedForRestart", default)]
        paused_for_restart: bool,
    },
    DialogRequested {
        dialog: SessionDialog,
    },
    DialogClosed {
        id: String,
    },
    Notice {
        level: String,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionEvent {
    pub session_id: SessionId,
    pub seq: u64,
    pub ts: i64,
    pub payload: SessionEventPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionAction {
    Send {
        message: String,
        #[serde(default)]
        images: Vec<ContentBlock>,
        #[serde(default)]
        files: Vec<AttachedFile>,
        #[serde(rename = "clientId")]
        client_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
    },
    /// Stops the current turn or compaction. With `take_queue` the queued user messages leave the
    /// queue and come back in `ActionAck::returned`; without it they stay queued, but do not run.
    Abort {
        #[serde(default, rename = "takeQueue", skip_serializing_if = "std::ops::Not::not")]
        take_queue: bool,
    },
    SetModel {
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
    },
    SetThinkingLevel {
        level: String,
    },
    CancelQueued {
        id: String,
    },
    SendSteerNow,
    Compact,
    Reload,
    RefreshMcp,
    McpAction {
        action: McpAction,
        #[serde(rename = "serverName")]
        server_name: String,
    },
    RespondDialog {
        id: String,
        response: DialogResponse,
    },
    RegenerateTitle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionCommand {
    Action(SessionAction),
    DeliverAgentMessage {
        msg_id: MsgId,
        from_session_id: SessionId,
        from_ref: String,
        from_name: Option<String>,
        from_role: Option<String>,
        from_cwd: Option<String>,
        content: String,
        mode: AgentSendMode,
    },
    DeliverSubagentResult {
        msg_id: MsgId,
        subagent_id: SessionId,
        subagent_ref: String,
        subagent_name: String,
        status: String,
        output: String,
        template: Option<String>,
        model: Option<String>,
        turns: Option<u32>,
        tokens: Option<u64>,
    },
    DeliverBgEvent {
        task_id: String,
        task_kind: BackgroundTaskKind,
        event: BackgroundTaskEventKind,
        command: Option<String>,
        description: Option<String>,
        status: String,
        exit_code: Option<i32>,
        elapsed_seconds: Option<f64>,
        output: String,
        log_capped: bool,
        log_error: Option<String>,
    },
    Archive {
        reason: Option<String>,
        force: bool,
    },
    MarkSeen,
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ActionAck {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Queued user messages handed back to the client that stopped the session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub returned: Vec<QueuedPromptItem>,
}

impl ActionAck {
    pub fn ok(client_id: Option<String>) -> Self {
        Self {
            ok: true,
            client_id,
            error: None,
            returned: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<NodeId>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_message: Option<String>,
    #[serde(default)]
    pub initial_images: Vec<ContentBlock>,
}


#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RestartBlocker {
    pub session_id: SessionId,
    pub title: String,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RestartStatus {
    pub pid: u32,
    pub draining: bool,
    pub ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_at: Option<i64>,
    pub paused_sessions: usize,
    pub blockers: Vec<RestartBlocker>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: NodeId,
    pub label: String,
    pub local: bool,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub can_spawn: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSpawnRequest {
    pub parent_session_id: SessionId,
    pub parent_node_id: NodeId,
    pub target_node_id: NodeId,
    pub name: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDeliverRequest {
    pub target_node_id: NodeId,
    pub target_session_id: SessionId,
    pub command: SessionCommand,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDeliverResponse {
    pub ok: bool,
    #[serde(default)]
    pub queued: bool,
    #[serde(default)]
    pub revived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStopRequest {
    pub parent_session_id: SessionId,
    pub parent_node_id: NodeId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentSendRequest {
    pub msg_id: MsgId,
    pub from_session_id: SessionId,
    pub from_node_id: NodeId,
    pub from_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_cwd: Option<String>,
    pub to: String,
    pub message: String,
    pub mode: AgentSendMode,
}
