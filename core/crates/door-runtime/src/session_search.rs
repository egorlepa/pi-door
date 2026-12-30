use crate::runtime::NodeRuntime;
use crate::system_tools::req_str;
use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use door_proto::{
    DoorError, DoorResult, SessionId, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
    expand_home,
};
use door_store::{SessionDialogueWindow, SessionSearchHit, SessionSearchQuery, parse_rfc3339_ms};
use serde_json::{Value, json};
use std::sync::Weak;

const DEFAULT_SEARCH_LIMIT: usize = 8;
const MAX_SEARCH_LIMIT: usize = 20;
const SNIPPETS_PER_SESSION: usize = 2;

const DEFAULT_READ_LIMIT: usize = 10;
const MAX_READ_LIMIT: usize = 30;
const MAX_ENTRY_CHARS: usize = 4_000;

/// Built-in deferred tool for searching past session Q&A transcripts on the local node via FTS5.
pub struct SessionSearchTool {
    runtime: Weak<NodeRuntime>,
}

impl SessionSearchTool {
    pub fn new(runtime: Weak<NodeRuntime>) -> Self {
        Self { runtime }
    }
}

/// Built-in deferred tool for reading a compact Q&A dialogue window from a past session.
pub struct SessionReadTool {
    runtime: Weak<NodeRuntime>,
}

impl SessionReadTool {
    pub fn new(runtime: Weak<NodeRuntime>) -> Self {
        Self { runtime }
    }
}

#[async_trait]
impl Tool for SessionSearchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "session_search".to_string(),
            description: "Search past session transcripts (titles, user questions, assistant answers, and compaction summaries) on this node via FTS5. Use only when past discussions or decisions are needed and not already in the current repo/docs; verify current code/state directly with bash instead of relying on old sessions. Returns grouped session metadata and short snippets (use session_read to inspect a match).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "FTS5 search query (terms, \"exact phrase\", prefix*, AND/OR). Invalid FTS5 syntax falls back to quoted terms."
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Optional directory prefix to filter sessions (e.g. current project path). Omit to search all directories on this node."
                    },
                    "after": {
                        "type": "string",
                        "description": "Optional lower date bound in YYYY-MM-DD or RFC3339 (UTC)."
                    },
                    "before": {
                        "type": "string",
                        "description": "Optional upper date bound in YYYY-MM-DD or RFC3339 (UTC)."
                    },
                    "include_archived": {
                        "type": "boolean",
                        "description": "Include archived sessions (default: true)."
                    },
                    "include_subagents": {
                        "type": "boolean",
                        "description": "Include subagent sessions (default: false)."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of matching sessions to return (default: 8, max: 20)."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let query = match req_str(&args, "query") {
            Ok(q) => q.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };

        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;

        if !rt.config_snapshot().session_search.enabled {
            return Ok(ToolOutput::error(
                "session_search is disabled. Enable [session_search] enabled = true in ~/.config/door/config.toml.",
            ));
        }

        let cwd_prefix = args
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|raw| expand_home(raw).to_string_lossy().into_owned());

        let after_ms = match opt_date_bound(&args, "after", false) {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };
        let before_ms = match opt_date_bound(&args, "before", true) {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        if let (Some(a), Some(b)) = (after_ms, before_ms)
            && a > b
        {
            return Ok(ToolOutput::error(
                "Invalid date range: 'after' must be earlier than or equal to 'before'.",
            ));
        }

        let include_archived = args
            .get("include_archived")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let include_subagents = args
            .get("include_subagents")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let limit = match opt_usize(&args, "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT) {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        let search_query = SessionSearchQuery {
            query: query.clone(),
            exclude_session_id: Some(ctx.session_id),
            cwd_prefix,
            after_ms,
            before_ms,
            include_archived,
            include_subagents,
            limit,
            snippets_per_session: SNIPPETS_PER_SESSION,
        };

        let hits = rt.store().search_sessions_async(search_query).await?;
        Ok(ToolOutput::text(format_search_results(&query, &hits)))
    }
}

#[async_trait]
impl Tool for SessionReadTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "session_read".to_string(),
            description: "Read a compact Q&A dialogue window (user messages, assistant text answers, compaction summaries; no tool outputs or thinking) from a past session on this node. Use after session_search to inspect context around a matching seq.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by session_search."
                    },
                    "around_seq": {
                        "type": "integer",
                        "description": "Center the dialogue window around this entry seq (mutually exclusive with from_seq)."
                    },
                    "from_seq": {
                        "type": "integer",
                        "description": "Start reading dialogue at or after this entry seq (mutually exclusive with around_seq). If neither is set, returns the most recent dialogue entries."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of dialogue entries to return (default: 10, max: 30)."
                    }
                },
                "required": ["session_id"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, _ctx: ToolContext) -> DoorResult<ToolOutput> {
        let session_id_raw = match req_str(&args, "session_id") {
            Ok(id) => id.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };

        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;

        if !rt.config_snapshot().session_search.enabled {
            return Ok(ToolOutput::error(
                "session_read is disabled. Enable [session_search] enabled = true in ~/.config/door/config.toml.",
            ));
        }

        let around_seq = match opt_u64(&args, "around_seq") {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };
        let from_seq = match opt_u64(&args, "from_seq") {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        if around_seq.is_some() && from_seq.is_some() {
            return Ok(ToolOutput::error(
                "Specify at most one of 'around_seq' or 'from_seq'.",
            ));
        }

        let limit = match opt_usize(&args, "limit", DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT) {
            Ok(v) => v,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        let session_id = SessionId(session_id_raw);
        let window = match rt
            .store()
            .get_session_dialogue_window_async(session_id.clone(), around_seq, from_seq, limit)
            .await
        {
            Ok(w) => w,
            Err(DoorError::NotFound(_)) => {
                return Ok(ToolOutput::error(format!(
                    "Session not found on this node: {session_id}"
                )));
            }
            Err(e) => return Err(e),
        };

        Ok(ToolOutput::text(format_dialogue_window(&window)))
    }
}

fn opt_usize(
    args: &Value,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| format!("Parameter '{key}' must be a positive integer."))?;
            let clamped = usize::try_from(n).unwrap_or(max).clamp(min, max);
            Ok(clamped)
        }
    }
}

fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("Parameter '{key}' must be a non-negative integer.")),
    }
}

fn opt_date_bound(args: &Value, key: &str, end_of_day: bool) -> Result<Option<i64>, String> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val
        .as_str()
        .map(str::trim)
        .ok_or_else(|| format!("Parameter '{key}' must be a date string (YYYY-MM-DD or RFC3339)."))?;
    if raw.is_empty() {
        return Ok(None);
    }
    parse_date_ms(raw, end_of_day).map(Some).ok_or_else(|| {
        format!("Invalid '{key}' date '{raw}'. Use YYYY-MM-DD or RFC3339 (e.g. 2026-12-01).")
    })
}

fn parse_date_ms(raw: &str, end_of_day: bool) -> Option<i64> {
    if let Some(ms) = parse_rfc3339_ms(raw) {
        return Some(ms);
    }
    let date = NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
    let naive_dt = if end_of_day {
        date.and_hms_milli_opt(23, 59, 59, 999)?
    } else {
        date.and_hms_milli_opt(0, 0, 0, 0)?
    };
    Some(Utc.from_utc_datetime(&naive_dt).timestamp_millis())
}

fn format_date_utc(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "-".to_string())
}

fn format_datetime_utc(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.format("%Y-%m-%d %H:%MZ").to_string())
        .unwrap_or_else(|| "-".to_string())
}

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let total = raw.chars().count();
    if total <= max_chars {
        return raw.to_string();
    }
    let head: String = raw.chars().take(max_chars).collect();
    format!("{head}\n[... truncated {} chars ...]", total - max_chars)
}

fn format_search_results(query: &str, hits: &[SessionSearchHit]) -> String {
    if hits.is_empty() {
        return format!("No past sessions matched query: {query}");
    }

    let mut out = format!("Found {} session(s) matching \"{query}\":\n", hits.len());
    for (idx, hit) in hits.iter().enumerate() {
        let title = if hit.title.trim().is_empty() {
            "(untitled)"
        } else {
            hit.title.trim()
        };
        let title_tag = if hit.title_matched {
            " [title match]"
        } else {
            ""
        };
        out.push_str(&format!(
            "\n{}. [{}] {} {} | {} | {}{}\n",
            idx + 1,
            hit.session_id,
            format_date_utc(hit.updated_at),
            hit.lifecycle.as_str(),
            hit.cwd,
            title,
            title_tag,
        ));
        for snip in &hit.snippets {
            let clean = collapse_whitespace(&snip.snippet);
            out.push_str(&format!(
                "   - seq {} ({}, {}): {}\n",
                snip.seq,
                snip.kind,
                format_date_utc(snip.created_at),
                clean,
            ));
        }
    }
    out.push_str("\nUse session_read(session_id, around_seq=...) to inspect dialogue around a match.");
    out
}

fn format_dialogue_window(window: &SessionDialogueWindow) -> String {
    let s = &window.session;
    let title = if s.title.trim().is_empty() {
        "(untitled)"
    } else {
        s.title.trim()
    };

    let mut out = format!(
        "Session {} | {} | {} | {}\nTitle: {}\n",
        s.id,
        format_date_utc(s.updated_at),
        s.lifecycle.as_str(),
        s.cwd,
        title,
    );

    if window.entries.is_empty() {
        out.push_str("No Q&A dialogue entries found in this range.");
        return out;
    }

    let first_seq = window.entries.first().map(|e| e.seq).unwrap_or(0);
    let last_seq = window.entries.last().map(|e| e.seq).unwrap_or(0);
    let mut hints = Vec::new();
    if window.has_earlier {
        hints.push("earlier entries exist");
    }
    if window.has_later {
        hints.push("later entries exist");
    }
    let hint_str = if hints.is_empty() {
        String::new()
    } else {
        format!("; {}", hints.join(", "))
    };
    out.push_str(&format!(
        "Showing {} dialogue entry(ies) (seq {}..{}{}):\n",
        window.entries.len(),
        first_seq,
        last_seq,
        hint_str,
    ));

    for entry in &window.entries {
        out.push_str(&format!(
            "\n[seq {} | {} | {}]\n{}\n",
            entry.seq,
            entry.kind,
            format_datetime_utc(entry.created_at),
            truncate_chars(&entry.text, MAX_ENTRY_CHARS),
        ));
    }

    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_date_bounds_handles_date_and_rfc3339() {
        let start = parse_date_ms("2026-12-20", false).expect("start");
        let end = parse_date_ms("2026-12-20", true).expect("end");
        assert!(end > start);
        assert_eq!(end - start, 86_399_999);
        assert_eq!(
            parse_date_ms("2026-12-20T10:00:00Z", false),
            Some(1_797_760_800_000)
        );
        assert_eq!(parse_date_ms("not-a-date", false), None);
    }

    #[test]
    fn truncate_chars_is_utf8_safe() {
        let cyr = "привет мир";
        assert_eq!(truncate_chars(cyr, 100), cyr);
        let cut = truncate_chars(cyr, 6);
        assert!(cut.starts_with("привет\n[... truncated 4 chars ...]"));
    }
}
