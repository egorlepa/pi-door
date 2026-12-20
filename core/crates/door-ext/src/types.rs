use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

/// Outcome of chaining all `tool_call` Lua hooks for a single tool invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolCallDecision {
    Allow,
    Rewrite(Value),
    Block(String),
}

/// Optional modification returned by chaining `tool_result` Lua hooks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolResultPatch {
    pub text: String,
    pub is_error: bool,
}

/// A tail system update section emitted by a `before_turn` Lua hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemSectionPatch {
    pub section: String,
    pub content: String,
}

/// Result of executing a custom Lua slash command (`/name [args]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommandResult {
    pub handled: bool,
    pub output: Option<String>,
    pub inject_prompt: Option<String>,
}

/// Metadata describing a slash command registered by a Lua extension.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommandInfo {
    pub name: String,
    pub description: String,
    pub source: String,
}

/// Optional notice/metadata returned by a `session_start` Lua hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionStartNotice {
    pub source: String,
    pub notice: Option<String>,
    pub metadata: Option<Value>,
}

/// Context passed to `session_start` Lua hooks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionStartContext {
    pub session_id: String,
    pub cwd: String,
    pub model: Option<String>,
    pub provider: Option<String>,
}

/// Context passed to `before_turn` Lua hooks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BeforeTurnContext {
    pub session_id: String,
    pub cwd: String,
    pub turn_index: u64,
    pub prompt: Option<String>,
}

/// Context passed to `tool_call` Lua hooks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallContext {
    pub tool_name: String,
    pub args: Value,
    pub cwd: String,
    pub session_id: String,
}

/// Context passed to `tool_result` Lua hooks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolResultContext {
    pub tool_name: String,
    pub text: String,
    pub is_error: bool,
    pub cwd: String,
}

/// Recorded non-fatal error isolated from a failing or timed-out hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HookError {
    pub hook: String,
    pub event: String,
    pub message: String,
    pub timed_out: bool,
}

/// Precompiled Lua hook script stored inside `LuaExtCatalog`.
#[derive(Debug, Clone)]
pub struct HookScriptBundle {
    pub name: String,
    pub path: Option<PathBuf>,
    pub source: String,
    pub bytecode: Vec<u8>,
    pub trusted_project: bool,
}
