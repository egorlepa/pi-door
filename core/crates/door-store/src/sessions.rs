use crate::models::{ImportOutcome, ImportSessionData, NewSessionRecord, StoredSession};
use crate::{DoorStore, now_ms, sql_err, u64_to_i64};
use door_proto::{
    DoorError, DoorResult, EntryId, MsgId, NodeId, SessionAttention, SessionId, SessionLifecycle,
    TokenUsage,
};
use rusqlite::{OptionalExtension, Row, TransactionBehavior, params};

const SESSION_COLUMNS: &str = "\
    id, node_id, parent_session_id, parent_node_id, subagent_ref, subagent_name, subagent_type, \
    cwd, scope_id, title, lifecycle, archive_reason, model_provider, model_id, thinking_level, \
    head_entry_id, last_seq, last_seen_seq, attention, attention_at, \
    tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, \
    created_at, updated_at";

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<StoredSession> {
    let id: String = row.get(0)?;
    let node_id: String = row.get(1)?;
    let parent_session_id: Option<String> = row.get(2)?;
    let parent_node_id: Option<String> = row.get(3)?;
    let subagent_ref: Option<String> = row.get(4)?;
    let subagent_name: Option<String> = row.get(5)?;
    let subagent_type: Option<String> = row.get(6)?;
    let cwd: String = row.get(7)?;
    let scope_id: Option<String> = row.get(8)?;
    let title: String = row.get(9)?;
    let lifecycle_str: String = row.get(10)?;
    let archive_reason: Option<String> = row.get(11)?;
    let model_provider: String = row.get(12)?;
    let model_id: String = row.get(13)?;
    let thinking_level: String = row.get(14)?;
    let head_entry_id: Option<String> = row.get(15)?;
    let last_seq: i64 = row.get(16)?;
    let last_seen_seq: i64 = row.get(17)?;
    let attention_str: String = row.get(18)?;
    let attention_at: Option<i64> = row.get(19)?;
    let tokens_in: i64 = row.get(20)?;
    let tokens_out: i64 = row.get(21)?;
    let tokens_cache_read: i64 = row.get(22)?;
    let tokens_cache_write: i64 = row.get(23)?;
    let cost_usd: f64 = row.get(24)?;
    let created_at: i64 = row.get(25)?;
    let updated_at: i64 = row.get(26)?;

    Ok(StoredSession {
        id: SessionId(id),
        node_id: NodeId(node_id),
        parent_session_id: parent_session_id.map(SessionId),
        parent_node_id: parent_node_id.map(NodeId),
        subagent_ref,
        subagent_name,
        subagent_type,
        cwd,
        scope_id,
        title,
        lifecycle: SessionLifecycle::from_db(&lifecycle_str),
        archive_reason,
        model_provider,
        model_id,
        thinking_level,
        head_entry_id: head_entry_id.map(EntryId),
        last_seq: last_seq.max(0) as u64,
        last_seen_seq: last_seen_seq.max(0) as u64,
        attention: SessionAttention::from_db(&attention_str),
        attention_at,
        usage: TokenUsage {
            input: tokens_in.max(0) as u64,
            output: tokens_out.max(0) as u64,
            cache_read: tokens_cache_read.max(0) as u64,
            cache_write: tokens_cache_write.max(0) as u64,
        },
        cost_usd,
        created_at,
        updated_at,
    })
}

fn ensure_updated(changed: usize, session_id: &SessionId) -> DoorResult<()> {
    if changed == 0 {
        Err(DoorError::NotFound(format!("session {session_id}")))
    } else {
        Ok(())
    }
}

impl DoorStore {
    pub fn create_session(&self, rec: NewSessionRecord) -> DoorResult<StoredSession> {
        let now = now_ms();
        let conn = self.lock_conn()?;

        let inserted = conn.execute(
            "INSERT INTO sessions (
                id, node_id, parent_session_id, parent_node_id,
                subagent_ref, subagent_name, subagent_type,
                cwd, scope_id, title, lifecycle, archive_reason,
                model_provider, model_id, thinking_level,
                head_entry_id, last_seq, last_seen_seq,
                attention, attention_at,
                tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd,
                created_at, updated_at
            ) VALUES (
                ?1, ?2, ?3, ?4,
                ?5, ?6, ?7,
                ?8, ?9, ?10, 'active', NULL,
                ?11, ?12, ?13,
                NULL, 0, 0,
                'none', NULL,
                0, 0, 0, 0, 0.0,
                ?14, ?14
            )",
            params![
                rec.id.as_str(),
                rec.node_id.as_str(),
                rec.parent_session_id.as_ref().map(SessionId::as_str),
                rec.parent_node_id.as_ref().map(NodeId::as_str),
                rec.subagent_ref.as_deref(),
                rec.subagent_name.as_deref(),
                rec.subagent_type.as_deref(),
                rec.cwd,
                rec.scope_id.as_deref(),
                rec.title,
                rec.model_provider,
                rec.model_id,
                rec.thinking_level,
                now,
            ],
        );

        match inserted {
            Ok(_) => Ok(StoredSession {
                id: rec.id,
                node_id: rec.node_id,
                parent_session_id: rec.parent_session_id,
                parent_node_id: rec.parent_node_id,
                subagent_ref: rec.subagent_ref,
                subagent_name: rec.subagent_name,
                subagent_type: rec.subagent_type,
                cwd: rec.cwd,
                scope_id: rec.scope_id,
                title: rec.title,
                lifecycle: SessionLifecycle::Active,
                archive_reason: None,
                model_provider: rec.model_provider,
                model_id: rec.model_id,
                thinking_level: rec.thinking_level,
                head_entry_id: None,
                last_seq: 0,
                last_seen_seq: 0,
                attention: SessionAttention::None,
                attention_at: None,
                usage: TokenUsage::default(),
                cost_usd: 0.0,
                created_at: now,
                updated_at: now,
            }),
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.code == rusqlite::ErrorCode::ConstraintViolation =>
            {
                Err(DoorError::Conflict(format!("session {} already exists", rec.id)))
            }
            Err(e) => Err(sql_err(e)),
        }
    }

    pub fn get_session(&self, session_id: &SessionId) -> DoorResult<Option<StoredSession>> {
        let conn = self.lock_conn()?;
        let sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1");
        conn.query_row(&sql, params![session_id.as_str()], row_to_session)
            .optional()
            .map_err(sql_err)
    }

    pub fn list_sessions(&self) -> DoorResult<Vec<StoredSession>> {
        let conn = self.lock_conn()?;
        let sql = format!(
            "SELECT {SESSION_COLUMNS} FROM sessions ORDER BY updated_at DESC, created_at DESC, id DESC"
        );
        let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
        let rows = stmt
            .query_map([], row_to_session)
            .map_err(sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_err)?;
        Ok(rows)
    }

    pub fn list_subagents(&self, parent_session_id: &SessionId) -> DoorResult<Vec<StoredSession>> {
        let conn = self.lock_conn()?;
        let sql = format!(
            "SELECT {SESSION_COLUMNS} FROM sessions WHERE parent_session_id = ?1 ORDER BY created_at ASC, id ASC"
        );
        let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
        let rows = stmt
            .query_map(params![parent_session_id.as_str()], row_to_session)
            .map_err(sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_err)?;
        Ok(rows)
    }

    pub fn update_session_title(&self, session_id: &SessionId, title: &str) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
                params![title, now_ms(), session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn update_session_model(
        &self,
        session_id: &SessionId,
        provider: &str,
        model_id: &str,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET model_provider = ?1, model_id = ?2, updated_at = ?3 WHERE id = ?4",
                params![provider, model_id, now_ms(), session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn update_session_thinking(
        &self,
        session_id: &SessionId,
        thinking_level: &str,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET thinking_level = ?1, updated_at = ?2 WHERE id = ?3",
                params![thinking_level, now_ms(), session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn update_session_lifecycle(
        &self,
        session_id: &SessionId,
        lifecycle: SessionLifecycle,
        archive_reason: Option<&str>,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let reason = match lifecycle {
            SessionLifecycle::Active => None,
            SessionLifecycle::Archived => archive_reason,
        };
        let changed = conn
            .execute(
                "UPDATE sessions SET lifecycle = ?1, archive_reason = ?2, updated_at = ?3 WHERE id = ?4",
                params![lifecycle.as_str(), reason, now_ms(), session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn update_session_attention(
        &self,
        session_id: &SessionId,
        attention: SessionAttention,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let attention_at = match attention {
            SessionAttention::None => None,
            _ => Some(now_ms()),
        };
        let changed = conn
            .execute(
                "UPDATE sessions SET attention = ?1, attention_at = ?2 WHERE id = ?3",
                params![attention.as_str(), attention_at, session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn mark_session_seen(&self, session_id: &SessionId) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET last_seen_seq = last_seq, attention = 'none', attention_at = NULL WHERE id = ?1",
                params![session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn add_session_usage(
        &self,
        session_id: &SessionId,
        usage: &TokenUsage,
        cost_usd: f64,
    ) -> DoorResult<()> {
        let tokens_in = u64_to_i64(usage.input, "tokens_in")?;
        let tokens_out = u64_to_i64(usage.output, "tokens_out")?;
        let tokens_cache_read = u64_to_i64(usage.cache_read, "tokens_cache_read")?;
        let tokens_cache_write = u64_to_i64(usage.cache_write, "tokens_cache_write")?;

        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET
                    tokens_in = tokens_in + ?1,
                    tokens_out = tokens_out + ?2,
                    tokens_cache_read = tokens_cache_read + ?3,
                    tokens_cache_write = tokens_cache_write + ?4,
                    cost_usd = cost_usd + ?5,
                    updated_at = ?6
                WHERE id = ?7",
                params![
                    tokens_in,
                    tokens_out,
                    tokens_cache_read,
                    tokens_cache_write,
                    cost_usd,
                    now_ms(),
                    session_id.as_str(),
                ],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn set_head_entry(
        &self,
        session_id: &SessionId,
        head_entry_id: Option<&EntryId>,
    ) -> DoorResult<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)?;

        let exists: Option<String> = tx
            .query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if exists.is_none() {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        }

        if let Some(entry_id) = head_entry_id {
            let entry_exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM entries WHERE id = ?1 AND session_id = ?2",
                    params![entry_id.as_str(), session_id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(sql_err)?;
            if entry_exists.is_none() {
                return Err(DoorError::NotFound(format!(
                    "entry {entry_id} in session {session_id}"
                )));
            }
        }

        tx.execute(
            "UPDATE sessions SET head_entry_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![
                head_entry_id.map(EntryId::as_str),
                now_ms(),
                session_id.as_str()
            ],
        )
        .map_err(sql_err)?;
        tx.commit().map_err(sql_err)?;
        Ok(())
    }

    /// Returns true if a session with `session_id` already exists in the store.
    pub fn session_exists(&self, session_id: &SessionId) -> DoorResult<bool> {
        let conn = self.lock_conn()?;
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        Ok(found.is_some())
    }

    /// Bulk-imports a historical session and all of its entries in a single `BEGIN IMMEDIATE`
    /// transaction, populating both `entries` and the `entries_fts` full-text index.
    pub fn import_session(
        &self,
        data: ImportSessionData,
        overwrite: bool,
    ) -> DoorResult<ImportOutcome> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;

        let exists: bool = tx
            .query_row(
                "SELECT 1 FROM sessions WHERE id = ?1",
                params![data.id.as_str()],
                |_| Ok(true),
            )
            .optional()
            .map_err(sql_err)?
            .unwrap_or(false);

        if exists {
            if !overwrite {
                return Ok(ImportOutcome::SkippedExisting);
            }
            tx.execute(
                "DELETE FROM entries_fts WHERE session_id = ?1",
                params![data.id.as_str()],
            )
            .map_err(sql_err)?;
            tx.execute(
                "DELETE FROM sessions WHERE id = ?1",
                params![data.id.as_str()],
            )
            .map_err(sql_err)?;
        }

        let last_seq_i64 = u64_to_i64(data.last_seq, "last_seq")?;
        let last_seen_seq_i64 = u64_to_i64(data.last_seen_seq, "last_seen_seq")?;
        let tokens_in = u64_to_i64(data.usage.input, "tokens_in")?;
        let tokens_out = u64_to_i64(data.usage.output, "tokens_out")?;
        let tokens_cache_read = u64_to_i64(data.usage.cache_read, "tokens_cache_read")?;
        let tokens_cache_write = u64_to_i64(data.usage.cache_write, "tokens_cache_write")?;
        let archive_reason = match data.lifecycle {
            SessionLifecycle::Active => None,
            SessionLifecycle::Archived => data.archive_reason.as_deref(),
        };

        tx.execute(
            "INSERT INTO sessions (
                id, node_id, parent_session_id, parent_node_id,
                subagent_ref, subagent_name, subagent_type,
                cwd, scope_id, title, lifecycle, archive_reason,
                model_provider, model_id, thinking_level,
                head_entry_id, last_seq, last_seen_seq,
                attention, attention_at,
                tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd,
                created_at, updated_at
            ) VALUES (
                ?1, ?2, ?3, ?4,
                ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12,
                ?13, ?14, ?15,
                ?16, ?17, ?18,
                'none', NULL,
                ?19, ?20, ?21, ?22, ?23,
                ?24, ?25
            )",
            params![
                data.id.as_str(),
                data.node_id.as_str(),
                data.parent_session_id.as_ref().map(SessionId::as_str),
                data.parent_node_id.as_ref().map(NodeId::as_str),
                data.subagent_ref.as_deref(),
                data.subagent_name.as_deref(),
                data.subagent_type.as_deref(),
                data.cwd,
                data.scope_id.as_deref(),
                data.title,
                data.lifecycle.as_str(),
                archive_reason,
                data.model_provider,
                data.model_id,
                data.thinking_level,
                data.head_entry_id.as_ref().map(EntryId::as_str),
                last_seq_i64,
                last_seen_seq_i64,
                tokens_in,
                tokens_out,
                tokens_cache_read,
                tokens_cache_write,
                data.cost_usd,
                data.created_at,
                data.updated_at,
            ],
        )
        .map_err(sql_err)?;

        {
            let mut insert_entry = tx
                .prepare_cached(
                    "INSERT INTO entries (id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(sql_err)?;
            let mut insert_fts = tx
                .prepare_cached(
                    "INSERT INTO entries_fts (entry_id, session_id, content) VALUES (?1, ?2, ?3)",
                )
                .map_err(sql_err)?;

            for entry in &data.entries {
                if entry.session_id != data.id {
                    return Err(DoorError::InvalidArgument(format!(
                        "entry {} belongs to session {}, expected {}",
                        entry.id, entry.session_id, data.id
                    )));
                }
                let seq_i64 = u64_to_i64(entry.seq, "entry.seq")?;
                let kind = entry.payload.kind();
                let payload_json = serde_json::to_string(&entry.payload)?;
                let searchable = entry.payload.searchable_text();

                insert_entry
                    .execute(params![
                        entry.id.as_str(),
                        data.id.as_str(),
                        seq_i64,
                        entry.parent_entry_id.as_ref().map(EntryId::as_str),
                        kind.as_str(),
                        entry.msg_id.as_ref().map(MsgId::as_str),
                        payload_json,
                        entry.created_at,
                    ])
                    .map_err(sql_err)?;

                if !searchable.is_empty() {
                    insert_fts
                        .execute(params![entry.id.as_str(), data.id.as_str(), searchable])
                        .map_err(sql_err)?;
                }
            }
        }

        tx.commit().map_err(sql_err)?;
        Ok(ImportOutcome::Imported)
    }

    // Async wrappers executed on Tokio's blocking pool.

    pub async fn create_session_async(&self, rec: NewSessionRecord) -> DoorResult<StoredSession> {
        self.run_blocking(move |s| s.create_session(rec)).await
    }

    pub async fn get_session_async(
        &self,
        session_id: SessionId,
    ) -> DoorResult<Option<StoredSession>> {
        self.run_blocking(move |s| s.get_session(&session_id)).await
    }

    pub async fn list_sessions_async(&self) -> DoorResult<Vec<StoredSession>> {
        self.run_blocking(|s| s.list_sessions()).await
    }

    pub async fn list_subagents_async(
        &self,
        parent_session_id: SessionId,
    ) -> DoorResult<Vec<StoredSession>> {
        self.run_blocking(move |s| s.list_subagents(&parent_session_id))
            .await
    }

    pub async fn update_session_title_async(
        &self,
        session_id: SessionId,
        title: String,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.update_session_title(&session_id, &title))
            .await
    }

    pub async fn update_session_model_async(
        &self,
        session_id: SessionId,
        provider: String,
        model_id: String,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.update_session_model(&session_id, &provider, &model_id))
            .await
    }

    pub async fn update_session_thinking_async(
        &self,
        session_id: SessionId,
        thinking_level: String,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.update_session_thinking(&session_id, &thinking_level))
            .await
    }

    pub async fn update_session_lifecycle_async(
        &self,
        session_id: SessionId,
        lifecycle: SessionLifecycle,
        archive_reason: Option<String>,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| {
            s.update_session_lifecycle(&session_id, lifecycle, archive_reason.as_deref())
        })
        .await
    }

    pub async fn update_session_attention_async(
        &self,
        session_id: SessionId,
        attention: SessionAttention,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.update_session_attention(&session_id, attention))
            .await
    }

    pub async fn mark_session_seen_async(&self, session_id: SessionId) -> DoorResult<()> {
        self.run_blocking(move |s| s.mark_session_seen(&session_id))
            .await
    }

    pub async fn add_session_usage_async(
        &self,
        session_id: SessionId,
        usage: TokenUsage,
        cost_usd: f64,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.add_session_usage(&session_id, &usage, cost_usd))
            .await
    }

    pub async fn set_head_entry_async(
        &self,
        session_id: SessionId,
        head_entry_id: Option<EntryId>,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.set_head_entry(&session_id, head_entry_id.as_ref()))
            .await
    }

    pub async fn import_session_async(
        &self,
        data: ImportSessionData,
        overwrite: bool,
    ) -> DoorResult<ImportOutcome> {
        self.run_blocking(move |s| s.import_session(data, overwrite))
            .await
    }
}
