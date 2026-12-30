use crate::ids::{BlobHash, EntryId, MsgId, SessionId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl TokenUsage {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.cache_read + self.cache_write
    }

    pub fn add_assign(&mut self, other: &TokenUsage) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    ToolUse,
    MaxTokens,
    StopSequence,
    Aborted,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    Image {
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<String>,
        #[serde(rename = "mimeType")]
        mime_type: String,
        #[serde(rename = "blobHash", skip_serializing_if = "Option::is_none")]
        blob_hash: Option<BlobHash>,
        #[serde(skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    Thinking {
        thinking: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
        #[serde(default, skip_serializing_if = "is_false")]
        redacted: bool,
        #[serde(rename = "durationMs", skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    ToolCall {
        id: String,
        name: String,
        #[ts(type = "Record<string, unknown>")]
        arguments: Value,
    },
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AttachedFile {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UserSkill {
    pub name: String,
    pub location: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AgentSendMode {
    Steer,
    FollowUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    Triggered,
    Queued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskKind {
    Bash,
    Monitor,
}

impl BackgroundTaskKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            BackgroundTaskKind::Bash => "bash",
            BackgroundTaskKind::Monitor => "monitor",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskEventKind {
    Exit,
    Stdout,
    Ended,
}

impl BackgroundTaskEventKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            BackgroundTaskEventKind::Exit => "exit",
            BackgroundTaskEventKind::Stdout => "stdout",
            BackgroundTaskEventKind::Ended => "ended",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "eventKind", rename_all = "snake_case")]
pub enum HarnessEvent {
    BackgroundTask {
        id: String,
        #[serde(rename = "taskKind")]
        task_kind: BackgroundTaskKind,
        event: BackgroundTaskEventKind,
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        status: String,
        #[serde(rename = "exitCode", skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(rename = "elapsedSeconds", skip_serializing_if = "Option::is_none")]
        elapsed_seconds: Option<f64>,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        output: String,
        #[serde(rename = "logCapped", default, skip_serializing_if = "is_false")]
        log_capped: bool,
        #[serde(rename = "logError", skip_serializing_if = "Option::is_none")]
        log_error: Option<String>,
    },
    SubagentResult {
        #[serde(rename = "subagentId")]
        subagent_id: SessionId,
        r#ref: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        name: String,
        status: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        template: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        turns: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
    },
    AgentMessage {
        #[serde(rename = "fromSessionId")]
        from_session_id: SessionId,
        #[serde(rename = "fromRef")]
        from_ref: String,
        #[serde(rename = "fromName", skip_serializing_if = "Option::is_none")]
        from_name: Option<String>,
        #[serde(rename = "fromRole", skip_serializing_if = "Option::is_none")]
        from_role: Option<String>,
        #[serde(rename = "fromCwd", skip_serializing_if = "Option::is_none")]
        from_cwd: Option<String>,
        mode: AgentSendMode,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolDisplayAgentPeer {
    pub r#ref: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub cwd: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolDisplay {
    Markdown,
    BackgroundTask {
        id: String,
        #[serde(rename = "taskKind")]
        task_kind: BackgroundTaskKind,
    },
    SubagentSpawn {
        r#ref: String,
        #[serde(rename = "sessionId")]
        session_id: SessionId,
    },
    AgentList {
        peers: Vec<ToolDisplayAgentPeer>,
        #[serde(rename = "olderDormant", skip_serializing_if = "Option::is_none")]
        older_dormant: Option<usize>,
    },
    AgentSend {
        to: String,
        delivered: DeliveryStatus,
        mode: AgentSendMode,
        #[serde(default, skip_serializing_if = "is_false")]
        revived: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    User,
    Assistant,
    ToolResult,
    SystemUpdate,
    Compaction,
    BranchSummary,
    ModelChange,
    Custom,
    HarnessEvent,
}

impl EntryKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            EntryKind::User => "user",
            EntryKind::Assistant => "assistant",
            EntryKind::ToolResult => "tool_result",
            EntryKind::SystemUpdate => "system_update",
            EntryKind::Compaction => "compaction",
            EntryKind::BranchSummary => "branch_summary",
            EntryKind::ModelChange => "model_change",
            EntryKind::Custom => "custom",
            EntryKind::HarnessEvent => "harness_event",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EntryPayload {
    User {
        content: Vec<ContentBlock>,
        #[serde(skip_serializing_if = "Option::is_none")]
        source: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        skill: Option<UserSkill>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<AttachedFile>,
    },
    Assistant {
        content: Vec<ContentBlock>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(rename = "stopReason", skip_serializing_if = "Option::is_none")]
        stop_reason: Option<StopReason>,
        #[serde(rename = "errorMessage", skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
    },
    ToolResult {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        content: Vec<ContentBlock>,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(rename = "durationMs", skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        display: Option<ToolDisplay>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(type = "Record<string, unknown> | undefined")]
        details: Option<Value>,
        #[serde(rename = "fullOutputBlob", skip_serializing_if = "Option::is_none")]
        full_output_blob: Option<BlobHash>,
    },
    SystemUpdate {
        section: String,
        content: String,
    },
    Compaction {
        summary: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u64,
        #[serde(rename = "keptFromEntryId", skip_serializing_if = "Option::is_none")]
        kept_from_entry_id: Option<EntryId>,
    },
    BranchSummary {
        summary: String,
    },
    ModelChange {
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
        #[serde(rename = "modelName", skip_serializing_if = "Option::is_none")]
        model_name: Option<String>,
        #[serde(rename = "previousProvider", skip_serializing_if = "Option::is_none")]
        previous_provider: Option<String>,
        #[serde(rename = "previousModelId", skip_serializing_if = "Option::is_none")]
        previous_model_id: Option<String>,
    },
    Custom {
        #[serde(rename = "customType")]
        custom_type: String,
        content: Vec<ContentBlock>,
        #[serde(default)]
        display: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(type = "Record<string, unknown> | undefined")]
        details: Option<Value>,
    },
    HarnessEvent {
        event: HarnessEvent,
    },
}

impl EntryPayload {
    pub fn kind(&self) -> EntryKind {
        match self {
            EntryPayload::User { .. } => EntryKind::User,
            EntryPayload::Assistant { .. } => EntryKind::Assistant,
            EntryPayload::ToolResult { .. } => EntryKind::ToolResult,
            EntryPayload::SystemUpdate { .. } => EntryKind::SystemUpdate,
            EntryPayload::Compaction { .. } => EntryKind::Compaction,
            EntryPayload::BranchSummary { .. } => EntryKind::BranchSummary,
            EntryPayload::ModelChange { .. } => EntryKind::ModelChange,
            EntryPayload::Custom { .. } => EntryKind::Custom,
            EntryPayload::HarnessEvent { .. } => EntryKind::HarnessEvent,
        }
    }

    /// Text indexed in FTS5 for past-session search: Q&A dialogue only
    /// (`user` text, `assistant` text without thinking/tool calls, and compaction/branch summaries).
    pub fn fts_text(&self) -> Option<String> {
        let raw = match self {
            EntryPayload::User { content, .. } | EntryPayload::Assistant { content, .. } => {
                content
                    .iter()
                    .filter_map(|b| match b {
                        ContentBlock::Text { text } if !text.trim().is_empty() => {
                            Some(text.as_str())
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
            EntryPayload::Compaction { summary, .. }
            | EntryPayload::BranchSummary { summary } => summary.clone(),
            EntryPayload::ToolResult { .. }
            | EntryPayload::SystemUpdate { .. }
            | EntryPayload::ModelChange { .. }
            | EntryPayload::Custom { .. }
            | EntryPayload::HarnessEvent { .. } => return None,
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    pub fn searchable_text(&self) -> String {
        match self {
            EntryPayload::User {
                content,
                skill,
                files,
                ..
            } => {
                let mut parts: Vec<&str> = Vec::new();
                if let Some(s) = skill {
                    parts.push(s.name.as_str());
                }
                for b in content {
                    if let ContentBlock::Text { text } = b
                        && !text.is_empty()
                    {
                        parts.push(text.as_str());
                    }
                }
                for f in files {
                    if !f.name.is_empty() {
                        parts.push(f.name.as_str());
                    }
                    if !f.content.is_empty() {
                        parts.push(f.content.as_str());
                    }
                }
                parts.join("\n")
            }
            EntryPayload::Assistant { content, .. }
            | EntryPayload::ToolResult { content, .. }
            | EntryPayload::Custom { content, .. } => content
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    ContentBlock::Thinking { thinking, .. } => Some(thinking.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
            EntryPayload::SystemUpdate { content, .. } => content.clone(),
            EntryPayload::Compaction { summary, .. }
            | EntryPayload::BranchSummary { summary } => summary.clone(),
            EntryPayload::ModelChange {
                provider, model_id, ..
            } => format!("{provider}/{model_id}"),
            EntryPayload::HarnessEvent { event } => match event {
                HarnessEvent::BackgroundTask {
                    id,
                    command,
                    description,
                    output,
                    ..
                } => [
                    Some(id.as_str()),
                    description.as_deref(),
                    command.as_deref(),
                    (!output.is_empty()).then_some(output.as_str()),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n"),
                HarnessEvent::SubagentResult {
                    r#ref, name, text, ..
                } => [
                    (!name.is_empty()).then_some(name.as_str()),
                    Some(r#ref.as_str()),
                    (!text.is_empty()).then_some(text.as_str()),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n"),
                HarnessEvent::AgentMessage {
                    from_ref,
                    from_name,
                    text,
                    ..
                } => [
                    from_name.as_deref(),
                    Some(from_ref.as_str()),
                    (!text.is_empty()).then_some(text.as_str()),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n"),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: EntryId,
    pub session_id: SessionId,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_entry_id: Option<EntryId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub msg_id: Option<MsgId>,
    pub payload: EntryPayload,
    pub created_at: i64,
}
