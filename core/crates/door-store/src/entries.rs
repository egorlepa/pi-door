use crate::{DoorStore, now_ms, sql_err, u64_to_i64};
use door_proto::{DoorError, DoorResult, Entry, EntryId, EntryPayload, MsgId, SessionId};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use std::collections::HashSet;

fn row_to_entry(row: &Row<'_>) -> DoorResult<Entry> {
    let id: String = row.get(0).map_err(sql_err)?;
    let session_id: String = row.get(1).map_err(sql_err)?;
    let seq: i64 = row.get(2).map_err(sql_err)?;
    let parent_entry_id: Option<String> = row.get(3).map_err(sql_err)?;
    let _kind: String = row.get(4).map_err(sql_err)?;
    let msg_id: Option<String> = row.get(5).map_err(sql_err)?;
    let payload_json: String = row.get(6).map_err(sql_err)?;
    let created_at: i64 = row.get(7).map_err(sql_err)?;

    let payload: EntryPayload = serde_json::from_str(&payload_json)?;

    Ok(Entry {
        id: EntryId(id),
        session_id: SessionId(session_id),
        seq: seq.max(0) as u64,
        parent_entry_id: parent_entry_id.map(EntryId),
        msg_id: msg_id.map(MsgId),
        payload,
        created_at,
    })
}

fn collect_branch(
    conn: &Connection,
    session_id: &SessionId,
    head_entry_id: Option<EntryId>,
) -> DoorResult<Vec<Entry>> {
    let Some(mut cursor) = head_entry_id else {
        return Ok(Vec::new());
    };

    let mut stmt = conn
        .prepare_cached(
            "SELECT id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at
             FROM entries
             WHERE id = ?1 AND session_id = ?2",
        )
        .map_err(sql_err)?;

    let mut visited = HashSet::new();
    let mut branch = Vec::new();

    loop {
        if !visited.insert(cursor.0.clone()) {
            return Err(DoorError::Storage(format!(
                "cycle detected in entry DAG for session {session_id} at entry {cursor}"
            )));
        }

        let row_opt = stmt
            .query_row(params![cursor.as_str(), session_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, i64>(7)?,
                ))
            })
            .optional()
            .map_err(sql_err)?;

        let Some((id, sid, seq, parent_id, _kind, msg_id, payload_json, created_at)) = row_opt
        else {
            return Err(DoorError::Storage(format!(
                "dangling entry reference {cursor} in session {session_id}"
            )));
        };

        let payload: EntryPayload = serde_json::from_str(&payload_json)?;
        let next = parent_id.clone().map(EntryId);

        branch.push(Entry {
            id: EntryId(id),
            session_id: SessionId(sid),
            seq: seq.max(0) as u64,
            parent_entry_id: parent_id.map(EntryId),
            msg_id: msg_id.map(MsgId),
            payload,
            created_at,
        });

        match next {
            Some(parent) => cursor = parent,
            None => break,
        }
    }

    branch.reverse();
    Ok(branch)
}

fn quote_fts_terms(raw: &str) -> String {
    raw.split_whitespace()
        .map(|tok| format!("\"{}\"", tok.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn execute_fts_query(conn: &Connection, match_expr: &str, limit: i64) -> rusqlite::Result<Vec<Entry>> {
    let mut stmt = conn.prepare(
        "SELECT e.id, e.session_id, e.seq, e.parent_entry_id, e.kind, e.msg_id, e.payload, e.created_at
         FROM entries_fts f
         JOIN entries e ON e.id = f.entry_id
         WHERE entries_fts MATCH ?1
         ORDER BY bm25(entries_fts), e.created_at DESC
         LIMIT ?2",
    )?;
    let raw_rows = stmt.query_map(params![match_expr, limit], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, i64>(7)?,
        ))
    })?;

    let mut results = Vec::new();
    for item in raw_rows {
        let (id, session_id, seq, parent_entry_id, _kind, msg_id, payload_json, created_at) = item?;
        let payload: EntryPayload = serde_json::from_str(&payload_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                6,
                rusqlite::types::Type::Text,
                Box::new(e),
            )
        })?;
        results.push(Entry {
            id: EntryId(id),
            session_id: SessionId(session_id),
            seq: seq.max(0) as u64,
            parent_entry_id: parent_entry_id.map(EntryId),
            msg_id: msg_id.map(MsgId),
            payload,
            created_at,
        });
    }
    Ok(results)
}

impl DoorStore {
    /// Atomically appends an entry to the session DAG and updates the FTS5 index.
    /// Returns `Ok(None)` without mutating state if `msg_id` already exists for the session.
    pub fn append_entry(
        &self,
        session_id: &SessionId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> DoorResult<Option<Entry>> {
        self.append_entry_with_id(
            session_id,
            EntryId::new(),
            parent_entry_id_override,
            msg_id,
            payload,
        )
    }

    pub fn append_entry_with_id(
        &self,
        session_id: &SessionId,
        id: EntryId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> DoorResult<Option<Entry>> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;

        let session_row: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT head_entry_id, last_seq FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_err)?;

        let Some((current_head, last_seq_i64)) = session_row else {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        };

        if let Some(ref mid) = msg_id {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM entries WHERE session_id = ?1 AND msg_id = ?2",
                    params![session_id.as_str(), mid.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(sql_err)?;
            if existing.is_some() {
                return Ok(None);
            }
        }

        let parent_entry_id = match parent_entry_id_override {
            Some(parent_id) => {
                let valid_parent: Option<String> = tx
                    .query_row(
                        "SELECT id FROM entries WHERE id = ?1 AND session_id = ?2",
                        params![parent_id.as_str(), session_id.as_str()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(sql_err)?;
                if valid_parent.is_none() {
                    return Err(DoorError::NotFound(format!(
                        "parent entry {parent_id} in session {session_id}"
                    )));
                }
                Some(parent_id)
            }
            None => current_head.map(EntryId),
        };

        let seq = last_seq_i64.max(0) as u64 + 1;
        let seq_i64 = u64_to_i64(seq, "seq")?;
        let created_at = now_ms();
        let kind = payload.kind();
        let payload_json = serde_json::to_string(&payload)?;
        let searchable = payload.searchable_text();

        tx.execute(
            "INSERT INTO entries (id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id.as_str(),
                session_id.as_str(),
                seq_i64,
                parent_entry_id.as_ref().map(EntryId::as_str),
                kind.as_str(),
                msg_id.as_ref().map(MsgId::as_str),
                payload_json,
                created_at,
            ],
        )
        .map_err(sql_err)?;

        if !searchable.is_empty() {
            tx.execute(
                "INSERT INTO entries_fts (entry_id, session_id, content) VALUES (?1, ?2, ?3)",
                params![id.as_str(), session_id.as_str(), searchable],
            )
            .map_err(sql_err)?;
        }

        tx.execute(
            "UPDATE sessions SET head_entry_id = ?1, last_seq = ?2, updated_at = ?3 WHERE id = ?4",
            params![id.as_str(), seq_i64, created_at, session_id.as_str()],
        )
        .map_err(sql_err)?;

        tx.commit().map_err(sql_err)?;

        Ok(Some(Entry {
            id,
            session_id: session_id.clone(),
            seq,
            parent_entry_id,
            msg_id,
            payload,
            created_at,
        }))
    }

    /// Walks backwards from `sessions.head_entry_id` via `parent_entry_id` to root
    /// and returns entries in chronological order (root -> head).
    pub fn get_active_branch(&self, session_id: &SessionId) -> DoorResult<Vec<Entry>> {
        let conn = self.lock_conn()?;
        let head_opt: Option<Option<String>> = conn
            .query_row(
                "SELECT head_entry_id FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;

        let Some(head) = head_opt else {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        };

        collect_branch(&conn, session_id, head.map(EntryId))
    }

    /// Returns all entries for a session with `seq > after_seq`, ordered by `seq ASC`.
    pub fn get_entries_since(
        &self,
        session_id: &SessionId,
        after_seq: u64,
    ) -> DoorResult<Vec<Entry>> {
        let after_seq_i64 = u64_to_i64(after_seq, "after_seq")?;
        let conn = self.lock_conn()?;

        let exists: Option<String> = conn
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

        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at
                 FROM entries
                 WHERE session_id = ?1 AND seq > ?2
                 ORDER BY seq ASC",
            )
            .map_err(sql_err)?;

        let mut rows = stmt
            .query(params![session_id.as_str(), after_seq_i64])
            .map_err(sql_err)?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next().map_err(sql_err)? {
            entries.push(row_to_entry(row)?);
        }
        Ok(entries)
    }

    /// Moves `sessions.head_entry_id` to `target_entry_id` after verifying it belongs to the session,
    /// and returns the resulting active branch in chronological order.
    pub fn fork_session_at(
        &self,
        session_id: &SessionId,
        target_entry_id: &EntryId,
    ) -> DoorResult<Vec<Entry>> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;

        let session_exists: Option<String> = tx
            .query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if session_exists.is_none() {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        }

        let entry_exists: Option<String> = tx
            .query_row(
                "SELECT id FROM entries WHERE id = ?1 AND session_id = ?2",
                params![target_entry_id.as_str(), session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if entry_exists.is_none() {
            return Err(DoorError::NotFound(format!(
                "entry {target_entry_id} in session {session_id}"
            )));
        }

        tx.execute(
            "UPDATE sessions SET head_entry_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![target_entry_id.as_str(), now_ms(), session_id.as_str()],
        )
        .map_err(sql_err)?;

        let branch = collect_branch(&tx, session_id, Some(target_entry_id.clone()))?;
        tx.commit().map_err(sql_err)?;
        Ok(branch)
    }

    /// Full-text searches entry contents across all sessions using FTS5.
    /// Falls back to phrase-quoted whitespace terms when raw FTS5 syntax fails.
    pub fn search_entries(&self, query: &str, limit: usize) -> DoorResult<Vec<Entry>> {
        let trimmed = query.trim();
        if trimmed.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        let conn = self.lock_conn()?;
        match execute_fts_query(&conn, trimmed, limit_i64) {
            Ok(results) => Ok(results),
            Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
                if msg.contains("fts5") || msg.contains("no such column") || msg.contains("syntax") =>
            {
                let escaped = quote_fts_terms(trimmed);
                if escaped.is_empty() {
                    return Ok(Vec::new());
                }
                execute_fts_query(&conn, &escaped, limit_i64).map_err(sql_err)
            }
            Err(e) => Err(sql_err(e)),
        }
    }

    // Async wrappers executed on Tokio's blocking pool.

    pub async fn append_entry_with_id_async(
        &self,
        session_id: SessionId,
        id: EntryId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> DoorResult<Option<Entry>> {
        self.run_blocking(move |store| {
            store.append_entry_with_id(
                &session_id,
                id,
                parent_entry_id_override,
                msg_id,
                payload,
            )
        })
        .await
    }

    pub async fn append_entry_async(
        &self,
        session_id: SessionId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> DoorResult<Option<Entry>> {
        self.run_blocking(move |s| {
            s.append_entry(&session_id, parent_entry_id_override, msg_id, payload)
        })
        .await
    }

    pub async fn get_active_branch_async(&self, session_id: SessionId) -> DoorResult<Vec<Entry>> {
        self.run_blocking(move |s| s.get_active_branch(&session_id))
            .await
    }

    pub async fn get_entries_since_async(
        &self,
        session_id: SessionId,
        after_seq: u64,
    ) -> DoorResult<Vec<Entry>> {
        self.run_blocking(move |s| s.get_entries_since(&session_id, after_seq))
            .await
    }

    pub async fn fork_session_at_async(
        &self,
        session_id: SessionId,
        target_entry_id: EntryId,
    ) -> DoorResult<Vec<Entry>> {
        self.run_blocking(move |s| s.fork_session_at(&session_id, &target_entry_id))
            .await
    }

    pub async fn search_entries_async(
        &self,
        query: String,
        limit: usize,
    ) -> DoorResult<Vec<Entry>> {
        self.run_blocking(move |s| s.search_entries(&query, limit))
            .await
    }
}
