use crate::sql_err;
use door_proto::DoorResult;
use rusqlite::{Connection, params};

pub const SCHEMA_VERSION: &str = "3";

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

CREATE TABLE IF NOT EXISTS project_trust (
    project_path TEXT PRIMARY KEY,
    trusted INTEGER NOT NULL,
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
    let now = crate::now_ms();
    conn.execute(
        "INSERT INTO kv_state (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params!["schema_version", SCHEMA_VERSION, now],
    )
    .map_err(sql_err)?;
    Ok(())
}
