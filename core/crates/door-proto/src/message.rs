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
        }
    }

    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            "user" => Some(EntryKind::User),
            "assistant" => Some(EntryKind::Assistant),
            "tool_result" => Some(EntryKind::ToolResult),
            "system_update" => Some(EntryKind::SystemUpdate),
            "compaction" => Some(EntryKind::Compaction),
            "branch_summary" => Some(EntryKind::BranchSummary),
            "model_change" => Some(EntryKind::ModelChange),
            "custom" => Some(EntryKind::Custom),
            _ => None,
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
        }
    }

    pub fn searchable_text(&self) -> String {
        match self {
            EntryPayload::User { content, .. }
            | EntryPayload::Assistant { content, .. }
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
