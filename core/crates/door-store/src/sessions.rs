use crate::entries::{INSERT_ENTRY_FTS_SQL, INSERT_ENTRY_SQL, insert_entry_row};
use crate::models::{ImportOutcome, ImportSessionData, NewSessionRecord, StoredSession};
use crate::{DoorStore, now_ms, sql_err, u64_to_i64};
use door_proto::{
    DoorError, DoorResult, EntryId, NodeId, SessionAttention, SessionId, SessionLifecycle,
    TokenUsage,
};
use rusqlite::{Connection, OptionalExtension, Params, Row, TransactionBehavior, params};

const SESSION_COLUMNS: &str = "\
    id, node_id, parent_session_id, parent_node_id, subagent_ref, subagent_name, subagent_type, \
    cwd, scope_id, title, lifecycle, archive_reason, model_provider, model_id, thinking_level, \
    head_entry_id, last_seq, last_seen_seq, attention, attention_at, \
    tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, \
    created_at, updated_at, system_prompt, loaded_deferred_json";

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<StoredSession> {
    let lifecycle_str: String = row.get(10)?;
    let attention_str: String = row.get(18)?;
    Ok(StoredSession {
        id: SessionId(row.get(0)?),
        node_id: NodeId(row.get(1)?),
        parent_session_id: row.get::<_, Option<String>>(2)?.map(SessionId),
        parent_node_id: row.get::<_, Option<String>>(3)?.map(NodeId),
        subagent_ref: row.get(4)?,
        subagent_name: row.get(5)?,
        subagent_type: row.get(6)?,
        cwd: row.get(7)?,
        scope_id: row.get(8)?,
        title: row.get(9)?,
        lifecycle: SessionLifecycle::from_db(&lifecycle_str),
        archive_reason: row.get(11)?,
        model_provider: row.get(12)?,
        model_id: row.get(13)?,
        thinking_level: row.get(14)?,
        head_entry_id: row.get::<_, Option<String>>(15)?.map(EntryId),
        last_seq: row.get::<_, i64>(16)?.max(0) as u64,
        last_seen_seq: row.get::<_, i64>(17)?.max(0) as u64,
        attention: SessionAttention::from_db(&attention_str),
        attention_at: row.get(19)?,
        usage: TokenUsage {
            input: row.get::<_, i64>(20)?.max(0) as u64,
            output: row.get::<_, i64>(21)?.max(0) as u64,
            cache_read: row.get::<_, i64>(22)?.max(0) as u64,
            cache_write: row.get::<_, i64>(23)?.max(0) as u64,
        },
        cost_usd: row.get(24)?,
        created_at: row.get(25)?,
        updated_at: row.get(26)?,
        system_prompt: row.get(27)?,
        loaded_deferred: row
            .get::<_, Option<String>>(28)?
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default(),
    })
}

fn session_i64_fields(s: &StoredSession) -> DoorResult<[i64; 6]> {
    Ok([
        u64_to_i64(s.last_seq, "last_seq")?,
        u64_to_i64(s.last_seen_seq, "last_seen_seq")?,
        u64_to_i64(s.usage.input, "tokens_in")?,
        u64_to_i64(s.usage.output, "tokens_out")?,
        u64_to_i64(s.usage.cache_read, "tokens_cache_read")?,
        u64_to_i64(s.usage.cache_write, "tokens_cache_write")?,
    ])
}

fn exec_insert_session(
    conn: &Connection,
    s: &StoredSession,
    ints: [i64; 6],
) -> rusqlite::Result<usize> {
    let loaded_deferred_json =
        serde_json::to_string(&s.loaded_deferred).unwrap_or_else(|_| "[]".to_string());
    let sql = format!(
        "INSERT INTO sessions ({SESSION_COLUMNS}) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
            ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29
        )"
    );
    conn.execute(
        &sql,
        params![
            s.id.as_str(),
            s.node_id.as_str(),
            s.parent_session_id.as_ref().map(SessionId::as_str),
            s.parent_node_id.as_ref().map(NodeId::as_str),
            s.subagent_ref.as_deref(),
            s.subagent_name.as_deref(),
            s.subagent_type.as_deref(),
            s.cwd,
            s.scope_id.as_deref(),
            s.title,
            s.lifecycle.as_str(),
            s.archive_reason.as_deref(),
            s.model_provider,
            s.model_id,
            s.thinking_level,
            s.head_entry_id.as_ref().map(EntryId::as_str),
            ints[0],
            ints[1],
            s.attention.as_str(),
            s.attention_at,
            ints[2],
            ints[3],
            ints[4],
            ints[5],
            s.cost_usd,
            s.created_at,
            s.updated_at,
            s.system_prompt.as_deref(),
            loaded_deferred_json,
        ],
    )
}

fn query_sessions(
    conn: &Connection,
    clause: &str,
    params: impl Params,
) -> DoorResult<Vec<StoredSession>> {
    let sql = format!("SELECT {SESSION_COLUMNS} FROM sessions {clause}");
    let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
    stmt.query_map(params, row_to_session)
        .map_err(sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_err)
}

fn ensure_updated(changed: usize, session_id: &SessionId) -> DoorResult<()> {
    if changed == 0 {
        Err(DoorError::NotFound(format!("session {session_id}")))
    } else {
        Ok(())
    }
}

pub(crate) fn get_session_with_conn(
    conn: &Connection,
    session_id: &SessionId,
) -> DoorResult<Option<StoredSession>> {
    let sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1");
    conn.query_row(&sql, params![session_id.as_str()], row_to_session)
        .optional()
        .map_err(sql_err)
}

fn sync_session_title_fts(conn: &Connection, session_id: &str, title: &str) -> DoorResult<()> {
    conn.execute(
        "DELETE FROM sessions_fts WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(sql_err)?;
    let trimmed = title.trim();
    if !trimmed.is_empty() {
        conn.execute(
            "INSERT INTO sessions_fts (session_id, title) VALUES (?1, ?2)",
            params![session_id, trimmed],
        )
        .map_err(sql_err)?;
    }
    Ok(())
}

impl DoorStore {
    pub fn create_session(&self, rec: NewSessionRecord) -> DoorResult<StoredSession> {
        let now = now_ms();
        let session = StoredSession {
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
            system_prompt: None,
            loaded_deferred: Vec::new(),
        };
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        match exec_insert_session(&tx, &session, [0; 6]) {
            Ok(_) => {
                sync_session_title_fts(&tx, session.id.as_str(), &session.title)?;
                tx.commit().map_err(sql_err)?;
                Ok(session)
            }
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.code == rusqlite::ErrorCode::ConstraintViolation =>
            {
                Err(DoorError::Conflict(format!(
                    "session {} already exists",
                    session.id
                )))
            }
            Err(e) => Err(sql_err(e)),
        }
    }

    pub fn get_session(&self, session_id: &SessionId) -> DoorResult<Option<StoredSession>> {
        let conn = self.lock_conn()?;
        get_session_with_conn(&conn, session_id)
    }

    pub fn list_sessions(&self) -> DoorResult<Vec<StoredSession>> {
        let conn = self.lock_conn()?;
        query_sessions(&conn, "ORDER BY updated_at DESC, created_at DESC, id DESC", [])
    }

    pub fn list_subagents(&self, parent_session_id: &SessionId) -> DoorResult<Vec<StoredSession>> {
        let conn = self.lock_conn()?;
        query_sessions(
            &conn,
            "WHERE parent_session_id = ?1 ORDER BY created_at ASC, id ASC",
            params![parent_session_id.as_str()],
        )
    }

    pub fn update_session_title(&self, session_id: &SessionId, title: &str) -> DoorResult<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let changed = tx
            .execute(
                "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
                params![title, now_ms(), session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)?;
        sync_session_title_fts(&tx, session_id.as_str(), title)?;
        tx.commit().map_err(sql_err)?;
        Ok(())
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

    pub fn update_session_system_prompt(
        &self,
        session_id: &SessionId,
        system_prompt: &str,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET system_prompt = ?1 WHERE id = ?2",
                params![system_prompt, session_id.as_str()],
            )
            .map_err(sql_err)?;
        ensure_updated(changed, session_id)
    }

    pub fn update_session_loaded_deferred(
        &self,
        session_id: &SessionId,
        loaded_deferred: &[String],
    ) -> DoorResult<()> {
        let mut normalized: Vec<String> = loaded_deferred.to_vec();
        normalized.sort();
        normalized.dedup();
        let json = serde_json::to_string(&normalized)
            .map_err(|e| DoorError::Storage(format!("failed to encode loaded_deferred: {e}")))?;
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE sessions SET loaded_deferred_json = ?1 WHERE id = ?2",
                params![json, session_id.as_str()],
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
        let changed = match lifecycle {
            SessionLifecycle::Active => conn.execute(
                "UPDATE sessions SET lifecycle = ?1, archive_reason = NULL, updated_at = ?2 WHERE id = ?3",
                params![lifecycle.as_str(), now_ms(), session_id.as_str()],
            ),
            SessionLifecycle::Archived => conn.execute(
                "UPDATE sessions SET lifecycle = ?1, archive_reason = ?2, attention = 'none', attention_at = NULL, updated_at = ?3 WHERE id = ?4",
                params![lifecycle.as_str(), archive_reason, now_ms(), session_id.as_str()],
            ),
        }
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
                "DELETE FROM sessions_fts WHERE session_id = ?1",
                params![data.id.as_str()],
            )
            .map_err(sql_err)?;
            tx.execute(
                "DELETE FROM sessions WHERE id = ?1",
                params![data.id.as_str()],
            )
            .map_err(sql_err)?;
        }

        let session = StoredSession {
            id: data.id,
            node_id: data.node_id,
            parent_session_id: data.parent_session_id,
            parent_node_id: data.parent_node_id,
            subagent_ref: data.subagent_ref,
            subagent_name: data.subagent_name,
            subagent_type: data.subagent_type,
            cwd: data.cwd,
            scope_id: data.scope_id,
            title: data.title,
            archive_reason: match data.lifecycle {
                SessionLifecycle::Active => None,
                SessionLifecycle::Archived => data.archive_reason,
            },
            lifecycle: data.lifecycle,
            model_provider: data.model_provider,
            model_id: data.model_id,
            thinking_level: data.thinking_level,
            head_entry_id: data.head_entry_id,
            last_seq: data.last_seq,
            last_seen_seq: data.last_seen_seq,
            attention: SessionAttention::None,
            attention_at: None,
            usage: data.usage,
            cost_usd: data.cost_usd,
            created_at: data.created_at,
            updated_at: data.updated_at,
            system_prompt: None,
            loaded_deferred: Vec::new(),
        };
        let ints = session_i64_fields(&session)?;
        exec_insert_session(&tx, &session, ints).map_err(sql_err)?;
        sync_session_title_fts(&tx, session.id.as_str(), &session.title)?;

        {
            let mut insert_entry = tx.prepare_cached(INSERT_ENTRY_SQL).map_err(sql_err)?;
            let mut insert_fts = tx.prepare_cached(INSERT_ENTRY_FTS_SQL).map_err(sql_err)?;
            for entry in &data.entries {
                if entry.session_id != session.id {
                    return Err(DoorError::InvalidArgument(format!(
                        "entry {} belongs to session {}, expected {}",
                        entry.id, entry.session_id, session.id
                    )));
                }
                insert_entry_row(&mut insert_entry, &mut insert_fts, entry)?;
            }
        }

        tx.commit().map_err(sql_err)?;
        Ok(ImportOutcome::Imported)
    }

    pub fn delete_session(&self, session_id: &SessionId) -> DoorResult<bool> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        tx.execute(
            "DELETE FROM entries_fts WHERE session_id = ?1",
            params![session_id.as_str()],
        )
        .map_err(sql_err)?;
        tx.execute(
            "DELETE FROM sessions_fts WHERE session_id = ?1",
            params![session_id.as_str()],
        )
        .map_err(sql_err)?;
        let affected = tx
            .execute(
                "DELETE FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
            )
            .map_err(sql_err)?;
        tx.commit().map_err(sql_err)?;
        Ok(affected > 0)
    }

    /// Removes abandoned top-level active sessions that never received any entries.
    pub fn delete_abandoned_empty_sessions(&self) -> DoorResult<usize> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let abandoned_clause = "parent_session_id IS NULL
               AND head_entry_id IS NULL
               AND last_seq = 0
               AND lifecycle = 'active'";
        tx.execute(
            &format!(
                "DELETE FROM entries_fts WHERE session_id IN (SELECT id FROM sessions WHERE {abandoned_clause})"
            ),
            [],
        )
        .map_err(sql_err)?;
        tx.execute(
            &format!(
                "DELETE FROM sessions_fts WHERE session_id IN (SELECT id FROM sessions WHERE {abandoned_clause})"
            ),
            [],
        )
        .map_err(sql_err)?;
        let affected = tx
            .execute(
                &format!("DELETE FROM sessions WHERE {abandoned_clause}"),
                [],
            )
            .map_err(sql_err)?;
        tx.commit().map_err(sql_err)?;
        Ok(affected)
    }
}

async_store! {
    create_session_async(rec: NewSessionRecord) -> StoredSession =>
        |s| s.create_session(rec);
    get_session_async(session_id: SessionId) -> Option<StoredSession> =>
        |s| s.get_session(&session_id);
    list_sessions_async() -> Vec<StoredSession> =>
        |s| s.list_sessions();
    list_subagents_async(parent_session_id: SessionId) -> Vec<StoredSession> =>
        |s| s.list_subagents(&parent_session_id);
    update_session_title_async(session_id: SessionId, title: String) -> () =>
        |s| s.update_session_title(&session_id, &title);
    update_session_model_async(session_id: SessionId, provider: String, model_id: String) -> () =>
        |s| s.update_session_model(&session_id, &provider, &model_id);
    update_session_thinking_async(session_id: SessionId, thinking_level: String) -> () =>
        |s| s.update_session_thinking(&session_id, &thinking_level);
    update_session_lifecycle_async(
        session_id: SessionId,
        lifecycle: SessionLifecycle,
        archive_reason: Option<String>,
    ) -> () =>
        |s| s.update_session_lifecycle(&session_id, lifecycle, archive_reason.as_deref());
    update_session_attention_async(session_id: SessionId, attention: SessionAttention) -> () =>
        |s| s.update_session_attention(&session_id, attention);
    mark_session_seen_async(session_id: SessionId) -> () =>
        |s| s.mark_session_seen(&session_id);
    add_session_usage_async(session_id: SessionId, usage: TokenUsage, cost_usd: f64) -> () =>
        |s| s.add_session_usage(&session_id, &usage, cost_usd);
    update_session_system_prompt_async(session_id: SessionId, system_prompt: String) -> () =>
        |s| s.update_session_system_prompt(&session_id, &system_prompt);
    update_session_loaded_deferred_async(session_id: SessionId, loaded_deferred: Vec<String>) -> () =>
        |s| s.update_session_loaded_deferred(&session_id, &loaded_deferred);
    delete_session_async(session_id: SessionId) -> bool =>
        |s| s.delete_session(&session_id);
}
