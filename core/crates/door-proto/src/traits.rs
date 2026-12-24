use crate::config::WireProtocol;
use crate::error::DoorResult;
use crate::events::{
    ActionAck, CreateSessionRequest, NodeInfo, RemoteSpawnRequest, RestartStatus, SessionAction,
    SessionCommand, SessionEvent, SessionSnapshot, SessionSummary,
};
use crate::ids::{BlobHash, MsgId, NodeId, SessionId};
use crate::message::{AgentSendMode, ContentBlock, DeliveryStatus, StopReason, TokenUsage, ToolDisplay};
use crate::workspace::{
    DraftModelsResponse, FileContentResponse, FileSearchResponse, FileTreeResponse, FileWatchEvent,
    FolderListing, FolderSearchResponse, GitDiffResponse, GitStatusResponse, ScopesResponse,
};
use async_trait::async_trait;
use futures::stream::BoxStream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LlmRole {
    System,
    User,
    Assistant,
    ToolResult,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmMessage {
    pub role: LlmRole,
    pub content: Vec<ContentBlock>,
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    pub is_error: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolExposure {
    Eager,
    Deferred,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub exposure: ToolExposure,
    pub source: String,
}

#[derive(Clone)]
pub struct LlmRequest {
    pub provider: String,
    pub model_id: String,
    pub protocol: WireProtocol,
    pub base_url: String,
    pub api_key: Option<String>,
    pub extra_headers: HashMap<String, String>,
    pub system_prompt: String,
    pub messages: Vec<LlmMessage>,
    pub tools: Vec<ToolDefinition>,
    pub thinking_level: String,
    pub reasoning: bool,
    pub max_tokens: u32,
    pub supports_mid_convo_system_messages: bool,
    pub cache_key: Option<String>,
}

impl std::fmt::Debug for LlmRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LlmRequest")
            .field("provider", &self.provider)
            .field("model_id", &self.model_id)
            .field("protocol", &self.protocol)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("extra_headers_count", &self.extra_headers.len())
            .field("messages_count", &self.messages.len())
            .field("tools_count", &self.tools.len())
            .field("thinking_level", &self.thinking_level)
            .field("reasoning", &self.reasoning)
            .field("max_tokens", &self.max_tokens)
            .field(
                "supports_mid_convo_system_messages",
                &self.supports_mid_convo_system_messages,
            )
            .field("cache_key", &self.cache_key)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum LlmStreamEvent {
    TextDelta(String),
    ThinkingDelta(String),
    ThinkingSignature(String),
    RedactedThinking(String),
    ToolCallStart {
        index: usize,
        id: String,
        name: String,
    },
    ToolCallArgsDelta {
        index: usize,
        partial_json: String,
    },
    Usage(TokenUsage),
    Done {
        stop_reason: StopReason,
        usage: TokenUsage,
    },
}

pub type LlmEventStream = BoxStream<'static, DoorResult<LlmStreamEvent>>;

#[async_trait]
pub trait LlmTransport: Send + Sync {
    async fn stream(
        &self,
        request: LlmRequest,
        cancel: CancellationToken,
    ) -> DoorResult<LlmEventStream>;
}

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub session_id: SessionId,
    pub node_id: NodeId,
    pub cwd: String,
    pub tool_call_id: String,
    pub cancel: CancellationToken,
    pub output_tx: Option<mpsc::UnboundedSender<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolOutput {
    pub content: Vec<ContentBlock>,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<ToolDisplay>,
    pub details: Option<Value>,
}

impl ToolOutput {
    pub fn text(s: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::Text { text: s.into() }],
            is_error: false,
            display: None,
            details: None,
        }
    }

    pub fn error(s: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::Text { text: s.into() }],
            is_error: true,
            display: None,
            details: None,
        }
    }

    pub fn with_display(mut self, display: ToolDisplay) -> Self {
        self.display = Some(display);
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn definition(&self) -> ToolDefinition;
    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSpawnRequest {
    pub parent_session_id: SessionId,
    pub name: String,
    pub prompt: String,
    pub cwd: Option<String>,
    pub template: Option<String>,
    pub provider: Option<String>,
    pub model_id: Option<String>,
    pub thinking_level: Option<String>,
    pub node_id: Option<NodeId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSpawnResult {
    pub session_id: SessionId,
    pub node_id: NodeId,
    pub r#ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSendRequest {
    pub msg_id: MsgId,
    pub from_session_id: SessionId,
    pub to: String,
    pub message: String,
    pub mode: AgentSendMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSendResult {
    pub to: String,
    pub target_session_id: SessionId,
    pub delivered: DeliveryStatus,
    pub mode: AgentSendMode,
    pub revived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentPeer {
    pub session_id: SessionId,
    pub node_id: NodeId,
    pub r#ref: String,
    pub status: String,
    pub title: Option<String>,
    pub cwd: String,
}

#[async_trait]
pub trait AgentBus: Send + Sync {
    async fn spawn(&self, req: AgentSpawnRequest) -> DoorResult<AgentSpawnResult>;
    async fn send(&self, req: AgentSendRequest) -> DoorResult<AgentSendResult>;
    async fn list(&self, caller: &SessionId) -> DoorResult<Vec<AgentPeer>>;
    async fn stop(&self, caller: &SessionId, target: Option<&str>) -> DoorResult<Vec<String>>;

    async fn deliver_subagent_result(
        &self,
        _parent_session_id: &SessionId,
        _parent_node_id: Option<&NodeId>,
        _command: SessionCommand,
    ) -> DoorResult<()> {
        Ok(())
    }

    async fn available_nodes(&self) -> Vec<NodeInfo> {
        Vec::new()
    }

    /// Returns `true` if `parent_session_id` currently has any running remote (cross-node)
    /// subagents. Local-only buses return `false`.
    async fn has_running_remote_subagents(&self, _parent_session_id: &SessionId) -> bool {
        false
    }

    /// Notifies the bus that a subagent result has been delivered to `parent_session_id`,
    /// allowing federated buses to clear optimistic in-flight remote subagent tracking.
    fn note_subagent_result_delivered(
        &self,
        _parent_session_id: &SessionId,
        _subagent_id: &SessionId,
    ) {
    }
}

#[derive(Debug, Clone)]
pub struct RawFileData {
    pub bytes: Vec<u8>,
    pub mime_type: String,
    pub filename: String,
}

/// Primary federation seam between door-server (control plane) and door-runtime (execution node).
#[async_trait]
pub trait NodePort: Send + Sync {
    fn node_id(&self) -> &NodeId;

    async fn list_sessions(&self) -> DoorResult<Vec<SessionSummary>>;
    async fn create_session(&self, req: CreateSessionRequest) -> DoorResult<SessionSummary>;
    async fn get_snapshot(&self, session_id: &SessionId) -> DoorResult<SessionSnapshot>;
    async fn subscribe_session(
        &self,
        session_id: &SessionId,
        from_seq: Option<u64>,
    ) -> DoorResult<(SessionSnapshot, BoxStream<'static, SessionEvent>)>;
    async fn subscribe_catalog(&self) -> DoorResult<BoxStream<'static, Vec<SessionSummary>>>;
    async fn send_action(
        &self,
        session_id: &SessionId,
        action: SessionAction,
    ) -> DoorResult<ActionAck>;
    async fn mark_seen(&self, session_id: &SessionId) -> DoorResult<()>;
    async fn archive_session(
        &self,
        session_id: &SessionId,
        reason: Option<String>,
        force: bool,
    ) -> DoorResult<SessionSummary>;
    async fn reopen_session(&self, session_id: &SessionId) -> DoorResult<SessionSummary>;

    async fn get_scopes(&self) -> DoorResult<ScopesResponse>;
    async fn get_models(&self) -> DoorResult<DraftModelsResponse>;
    async fn list_folders(&self, path: Option<&str>) -> DoorResult<FolderListing>;
    async fn search_folders(&self, query: &str) -> DoorResult<FolderSearchResponse>;

    async fn files_tree(&self, dir: &str, include_hidden: bool) -> DoorResult<FileTreeResponse>;
    async fn files_search(&self, root: &str, query: &str) -> DoorResult<FileSearchResponse>;
    async fn files_content(
        &self,
        path: &str,
        base_dir: Option<&str>,
    ) -> DoorResult<FileContentResponse>;
    async fn files_raw(&self, path: &str, base_dir: Option<&str>) -> DoorResult<RawFileData>;
    async fn files_watch(&self, dir: &str) -> DoorResult<BoxStream<'static, FileWatchEvent>>;

    async fn git_status(&self, dir: &str) -> DoorResult<GitStatusResponse>;
    async fn git_diff(&self, dir: &str, file_path: &str) -> DoorResult<GitDiffResponse>;

    async fn read_blob(&self, hash: &BlobHash) -> DoorResult<(Vec<u8>, String)>;
    async fn search_entries(&self, query: &str, limit: usize) -> DoorResult<Vec<crate::message::Entry>>;

    async fn restart_status(&self) -> DoorResult<RestartStatus>;
    async fn request_restart(&self, kill_bg: bool) -> DoorResult<RestartStatus>;
    async fn cancel_restart(&self) -> DoorResult<RestartStatus>;

    // Federation execution hooks implemented by execution nodes (`NodeRuntime`).
    async fn remote_spawn_subagent(
        &self,
        _req: RemoteSpawnRequest,
    ) -> DoorResult<AgentSpawnResult> {
        Err(crate::error::DoorError::Internal(
            "remote_spawn_subagent not supported by this node".to_string(),
        ))
    }

    async fn remote_deliver_command(
        &self,
        _session_id: &SessionId,
        _command: SessionCommand,
    ) -> DoorResult<bool> {
        Err(crate::error::DoorError::Internal(
            "remote_deliver_command not supported by this node".to_string(),
        ))
    }

    async fn remote_list_subagents(
        &self,
        _caller_session_id: &SessionId,
    ) -> DoorResult<Vec<AgentPeer>> {
        Ok(Vec::new())
    }

    async fn remote_stop_subagents(
        &self,
        _caller_session_id: &SessionId,
        _target: Option<&str>,
    ) -> DoorResult<Vec<String>> {
        Ok(Vec::new())
    }
}
