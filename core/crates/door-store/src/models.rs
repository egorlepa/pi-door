use door_proto::{
    Entry, EntryId, ModelRef, NodeId, SessionAttention, SessionId, SessionLifecycle, TokenUsage,
};
use serde::{Deserialize, Serialize};

/// Input record for creating a new session row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewSessionRecord {
    pub id: SessionId,
    pub node_id: NodeId,
    pub parent_session_id: Option<SessionId>,
    pub parent_node_id: Option<NodeId>,
    pub subagent_ref: Option<String>,
    pub subagent_name: Option<String>,
    pub subagent_type: Option<String>,
    pub cwd: String,
    pub scope_id: Option<String>,
    pub title: String,
    pub model_provider: String,
    pub model_id: String,
    pub thinking_level: String,
}

impl NewSessionRecord {
    pub fn new(cwd: impl Into<String>, model_provider: impl Into<String>, model_id: impl Into<String>) -> Self {
        Self {
            id: SessionId::new(),
            node_id: NodeId::local(),
            parent_session_id: None,
            parent_node_id: None,
            subagent_ref: None,
            subagent_name: None,
            subagent_type: None,
            cwd: cwd.into(),
            scope_id: None,
            title: String::new(),
            model_provider: model_provider.into(),
            model_id: model_id.into(),
            thinking_level: "off".to_string(),
        }
    }
}

/// Persisted session record mapped from the `sessions` table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredSession {
    pub id: SessionId,
    pub node_id: NodeId,
    pub parent_session_id: Option<SessionId>,
    pub parent_node_id: Option<NodeId>,
    pub subagent_ref: Option<String>,
    pub subagent_name: Option<String>,
    pub subagent_type: Option<String>,
    pub cwd: String,
    pub scope_id: Option<String>,
    pub title: String,
    pub lifecycle: SessionLifecycle,
    pub archive_reason: Option<String>,
    pub model_provider: String,
    pub model_id: String,
    pub thinking_level: String,
    pub head_entry_id: Option<EntryId>,
    pub last_seq: u64,
    pub last_seen_seq: u64,
    pub attention: SessionAttention,
    pub attention_at: Option<i64>,
    pub usage: TokenUsage,
    pub cost_usd: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub system_prompt: Option<String>,
    pub loaded_deferred: Vec<String>,
}

impl StoredSession {
    pub fn model_ref(&self) -> ModelRef {
        ModelRef {
            provider: self.model_provider.clone(),
            id: self.model_id.clone(),
            name: None,
            reasoning: None,
            context_window: None,
            max_tokens: None,
        }
    }
}

/// Outcome of `DoorStore::import_session`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportOutcome {
    Imported,
    SkippedExisting,
}

/// Complete historical session payload for bulk transactional import.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportSessionData {
    pub id: SessionId,
    pub node_id: NodeId,
    pub parent_session_id: Option<SessionId>,
    pub parent_node_id: Option<NodeId>,
    pub subagent_ref: Option<String>,
    pub subagent_name: Option<String>,
    pub subagent_type: Option<String>,
    pub cwd: String,
    pub scope_id: Option<String>,
    pub title: String,
    pub lifecycle: SessionLifecycle,
    pub archive_reason: Option<String>,
    pub model_provider: String,
    pub model_id: String,
    pub thinking_level: String,
    pub head_entry_id: Option<EntryId>,
    pub last_seq: u64,
    pub last_seen_seq: u64,
    pub usage: TokenUsage,
    pub cost_usd: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub entries: Vec<Entry>,
}
/// Parameters for searching past session transcripts via FTS5.
#[derive(Debug, Clone)]
pub struct SessionSearchQuery {
    pub query: String,
    pub exclude_session_id: Option<SessionId>,
    pub cwd_prefix: Option<String>,
    pub after_ms: Option<i64>,
    pub before_ms: Option<i64>,
    pub include_archived: bool,
    pub include_subagents: bool,
    pub limit: usize,
    pub snippets_per_session: usize,
}

impl Default for SessionSearchQuery {
    fn default() -> Self {
        Self {
            query: String::new(),
            exclude_session_id: None,
            cwd_prefix: None,
            after_ms: None,
            before_ms: None,
            include_archived: true,
            include_subagents: false,
            limit: 8,
            snippets_per_session: 2,
        }
    }
}

/// One matching FTS5 snippet inside a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSearchSnippet {
    pub seq: u64,
    pub kind: String,
    pub created_at: i64,
    pub snippet: String,
}

/// Session-grouped result returned by `DoorStore::search_sessions`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSearchHit {
    pub session_id: SessionId,
    pub title: String,
    pub cwd: String,
    pub lifecycle: SessionLifecycle,
    pub updated_at: i64,
    pub created_at: i64,
    pub title_matched: bool,
    pub snippets: Vec<SessionSearchSnippet>,
}

/// Cleaned Q&A dialogue entry returned by `DoorStore::get_session_dialogue_window`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionDialogueEntry {
    pub seq: u64,
    pub kind: String,
    pub created_at: i64,
    pub text: String,
}

/// Bounded window of cleaned Q&A dialogue from a single session.
#[derive(Debug, Clone)]
pub struct SessionDialogueWindow {
    pub session: StoredSession,
    pub entries: Vec<SessionDialogueEntry>,
    pub has_earlier: bool,
    pub has_later: bool,
}
