use crate::sql_err;
use door_proto::{DoorResult, EntryPayload};
use rusqlite::{Connection, OptionalExtension, params};

pub const SCHEMA_VERSION: &str = "5";

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL DEFAULT 'local',
    parent_session_id TEXT,
    parent_node_id TEXT,
    subagent_ref TEXT,
    subagent_name TEXT,
    subagent_type TEXT,
    cwd TEXT NOT NULL,
    scope_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    lifecycle TEXT NOT NULL DEFAULT 'active',
    archive_reason TEXT,
    model_provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    thinking_level TEXT NOT NULL DEFAULT 'off',
    head_entry_id TEXT,
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_seen_seq INTEGER NOT NULL DEFAULT 0,
    attention TEXT NOT NULL DEFAULT 'none',
    attention_at INTEGER,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    system_prompt TEXT,
    loaded_deferred_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_sessions_parent
    ON sessions(parent_session_id) WHERE parent_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_updated
    ON sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    parent_entry_id TEXT,
    kind TEXT NOT NULL,
    msg_id TEXT,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(session_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_msg_id
    ON entries(session_id, msg_id) WHERE msg_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_entries_session_parent
    ON entries(session_id, parent_entry_id);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts
    USING fts5(entry_id UNINDEXED, session_id UNINDEXED, content);

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts
    USING fts5(session_id UNINDEXED, title);

CREATE TABLE IF NOT EXISTS blobs (
    sha256 TEXT PRIMARY KEY,
    node_id TEXT NOT NULL DEFAULT 'local',
    mime_type TEXT NOT NULL,
    byte_len INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bg_tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    running INTEGER NOT NULL,
    exit_code INTEGER
);

CREATE INDEX IF NOT EXISTS idx_bg_tasks_session
    ON bg_tasks(session_id);

CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
    server_name TEXT PRIMARY KEY,
    token_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_sessions_cache (
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_peer_sessions_cache_node
    ON peer_sessions_cache(node_id);

CREATE TABLE IF NOT EXISTS fed_outbox (
    msg_id TEXT PRIMARY KEY,
    target_node_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    command_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fed_outbox_retry
    ON fed_outbox(target_node_id, next_retry_at);
"#;

pub fn configure_connection(conn: &Connection, enable_wal: bool) -> DoorResult<()> {
    if enable_wal {
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(sql_err)?;
    }
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(sql_err)?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(sql_err)?;
    conn.pragma_update(None, "busy_timeout", 5000_i64)
        .map_err(sql_err)?;
    Ok(())
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> DoorResult<bool> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
    let mut rows = stmt.query([]).map_err(sql_err)?;
    while let Some(row) = rows.next().map_err(sql_err)? {
        let name: String = row.get(1).map_err(sql_err)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn current_schema_version(conn: &Connection) -> DoorResult<u32> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv_state WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    Ok(raw.and_then(|v| v.parse::<u32>().ok()).unwrap_or(0))
}

/// Rebuilds `entries_fts` (Q&A dialogue only) and `sessions_fts` (session titles)
/// inside a single transaction. Used on migration to schema v5.
fn rebuild_fts_indexes(conn: &Connection) -> DoorResult<()> {
    let tx = conn.unchecked_transaction().map_err(sql_err)?;
    tx.execute("DELETE FROM entries_fts", []).map_err(sql_err)?;
    tx.execute("DELETE FROM sessions_fts", []).map_err(sql_err)?;

    {
        let mut select_stmt = tx
            .prepare(
                "SELECT id, session_id, payload
                 FROM entries
                 WHERE kind IN ('user', 'assistant', 'compaction', 'branch_summary')",
            )
            .map_err(sql_err)?;
        let mut insert_fts = tx
            .prepare(
                "INSERT INTO entries_fts (entry_id, session_id, content) VALUES (?1, ?2, ?3)",
            )
            .map_err(sql_err)?;

        let mut rows = select_stmt.query([]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let entry_id: String = row.get(0).map_err(sql_err)?;
            let session_id: String = row.get(1).map_err(sql_err)?;
            let payload_json: String = row.get(2).map_err(sql_err)?;
            if let Ok(payload) = serde_json::from_str::<EntryPayload>(&payload_json)
                && let Some(text) = payload.fts_text()
            {
                insert_fts
                    .execute(params![entry_id, session_id, text])
                    .map_err(sql_err)?;
            }
        }
    }

    tx.execute(
        "INSERT INTO sessions_fts (session_id, title)
         SELECT id, title FROM sessions WHERE trim(title) != ''",
        [],
    )
    .map_err(sql_err)?;

    tx.commit().map_err(sql_err)?;
    Ok(())
}

pub fn migrate(conn: &Connection) -> DoorResult<()> {
    conn.execute_batch(SCHEMA_SQL).map_err(sql_err)?;
    if !table_has_column(conn, "sessions", "system_prompt")? {
        conn.execute("ALTER TABLE sessions ADD COLUMN system_prompt TEXT", [])
            .map_err(sql_err)?;
    }
    if !table_has_column(conn, "sessions", "loaded_deferred_json")? {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN loaded_deferred_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )
        .map_err(sql_err)?;
    }
    conn.execute("DROP TABLE IF EXISTS project_trust", [])
        .map_err(sql_err)?;

    let prev_version = current_schema_version(conn)?;
    if prev_version < 5 {
        rebuild_fts_indexes(conn)?;
    }

    let now = crate::now_ms();
    conn.execute(
        "INSERT INTO kv_state (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params!["schema_version", SCHEMA_VERSION, now],
    )
    .map_err(sql_err)?;
    Ok(())
}
