use crate::models::{
    SessionDialogueEntry, SessionDialogueWindow, SessionSearchHit, SessionSearchQuery,
    SessionSearchSnippet,
};
use crate::{DoorStore, now_ms, sql_err, u64_to_i64};
use door_proto::{
    DoorError, DoorResult, Entry, EntryId, EntryPayload, MsgId, SessionId, SessionLifecycle,
};
use rusqlite::{Connection, OptionalExtension, Params, Row, Statement, TransactionBehavior, params};
use std::collections::{HashMap, HashSet};

const ENTRY_COLUMNS: &str = "id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at";
const ENTRY_COLUMNS_ALIASED: &str =
    "e.id, e.session_id, e.seq, e.parent_entry_id, e.kind, e.msg_id, e.payload, e.created_at";

pub(crate) const INSERT_ENTRY_SQL: &str =
    "INSERT INTO entries (id, session_id, seq, parent_entry_id, kind, msg_id, payload, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)";
pub(crate) const INSERT_ENTRY_FTS_SQL: &str =
    "INSERT INTO entries_fts (entry_id, session_id, content) VALUES (?1, ?2, ?3)";

pub(crate) fn insert_entry_row(
    insert_entry: &mut Statement<'_>,
    insert_fts: &mut Statement<'_>,
    entry: &Entry,
) -> DoorResult<()> {
    let seq_i64 = u64_to_i64(entry.seq, "entry.seq")?;
    let kind = entry.payload.kind();
    let payload_json = serde_json::to_string(&entry.payload)?;
    let fts_text = entry.payload.fts_text();

    insert_entry
        .execute(params![
            entry.id.as_str(),
            entry.session_id.as_str(),
            seq_i64,
            entry.parent_entry_id.as_ref().map(EntryId::as_str),
            kind.as_str(),
            entry.msg_id.as_ref().map(MsgId::as_str),
            payload_json,
            entry.created_at,
        ])
        .map_err(sql_err)?;

    if let Some(fts) = fts_text {
        insert_fts
            .execute(params![entry.id.as_str(), entry.session_id.as_str(), fts])
            .map_err(sql_err)?;
    }
    Ok(())
}

fn row_to_entry(row: &Row<'_>) -> rusqlite::Result<Entry> {
    let id: String = row.get(0)?;
    let session_id: String = row.get(1)?;
    let seq: i64 = row.get(2)?;
    let parent_entry_id: Option<String> = row.get(3)?;
    let _kind: String = row.get(4)?;
    let msg_id: Option<String> = row.get(5)?;
    let payload_json: String = row.get(6)?;
    let created_at: i64 = row.get(7)?;

    let payload: EntryPayload = serde_json::from_str(&payload_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;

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

    let sql = format!("SELECT {ENTRY_COLUMNS} FROM entries WHERE id = ?1 AND session_id = ?2");
    let mut stmt = conn.prepare_cached(&sql).map_err(sql_err)?;

    let mut visited = HashSet::new();
    let mut branch = Vec::new();

    loop {
        if !visited.insert(cursor.0.clone()) {
            return Err(DoorError::Storage(format!(
                "cycle detected in entry DAG for session {session_id} at entry {cursor}"
            )));
        }

        let entry_opt = stmt
            .query_row(params![cursor.as_str(), session_id.as_str()], row_to_entry)
            .optional()
            .map_err(sql_err)?;

        let Some(entry) = entry_opt else {
            return Err(DoorError::Storage(format!(
                "dangling entry reference {cursor} in session {session_id}"
            )));
        };

        let next = entry.parent_entry_id.clone();
        branch.push(entry);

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
    let sql = format!(
        "SELECT {ENTRY_COLUMNS_ALIASED}
         FROM entries_fts f
         JOIN entries e ON e.id = f.entry_id
         WHERE entries_fts MATCH ?1
         ORDER BY bm25(entries_fts), e.created_at DESC
         LIMIT ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    stmt.query_map(params![match_expr, limit], row_to_entry)?
        .collect()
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
        let entry = Entry {
            id,
            session_id: session_id.clone(),
            seq,
            parent_entry_id,
            msg_id,
            payload,
            created_at,
        };

        {
            let mut insert_entry = tx.prepare_cached(INSERT_ENTRY_SQL).map_err(sql_err)?;
            let mut insert_fts = tx.prepare_cached(INSERT_ENTRY_FTS_SQL).map_err(sql_err)?;
            insert_entry_row(&mut insert_entry, &mut insert_fts, &entry)?;
        }

        tx.execute(
            "UPDATE sessions SET head_entry_id = ?1, last_seq = ?2, updated_at = ?3 WHERE id = ?4",
            params![entry.id.as_str(), seq_i64, created_at, session_id.as_str()],
        )
        .map_err(sql_err)?;

        tx.commit().map_err(sql_err)?;
        Ok(Some(entry))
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

        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM entries WHERE session_id = ?1 AND seq > ?2 ORDER BY seq ASC"
        );
        let mut stmt = conn.prepare(&sql).map_err(sql_err)?;
        stmt.query_map(params![session_id.as_str(), after_seq_i64], row_to_entry)
            .map_err(sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_err)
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
        run_fts_with_fallback(trimmed, |expr| execute_fts_query(&conn, expr, limit_i64))
    }

    /// Searches past sessions across Q&A dialogue (`entries_fts`) and session titles
    /// (`sessions_fts`), returning compact session-grouped hits with FTS5 snippets.
    pub fn search_sessions(&self, q: &SessionSearchQuery) -> DoorResult<Vec<SessionSearchHit>> {
        let trimmed = q.query.trim();
        if trimmed.is_empty() || q.limit == 0 {
            return Ok(Vec::new());
        }

        let limit = q.limit.clamp(1, 20);
        let snippets_per_session = q.snippets_per_session.clamp(1, 3);
        let entry_fetch_limit = (limit * 10).clamp(50, 200) as i64;
        let title_fetch_limit = (limit * 4).clamp(20, 80) as i64;

        let exclude_id = q.exclude_session_id.as_ref().map(SessionId::as_str);
        let include_archived: i64 = if q.include_archived { 1 } else { 0 };
        let include_subagents: i64 = if q.include_subagents { 1 } else { 0 };
        let cwd_filter = normalize_cwd_prefix(q.cwd_prefix.as_deref());
        let cwd_exact = cwd_filter.as_ref().map(|(e, _)| e.as_str());
        let cwd_like = cwd_filter.as_ref().map(|(_, p)| p.as_str());

        let conn = self.lock_conn()?;

        let entry_rows = run_fts_with_fallback(trimmed, |expr| {
            let mut stmt = conn.prepare(
                "SELECT
                     e.session_id,
                     e.seq,
                     e.kind,
                     e.created_at,
                     snippet(entries_fts, 2, '<<', '>>', '...', 24) AS snip,
                     bm25(entries_fts) AS rank,
                     s.title,
                     s.cwd,
                     s.lifecycle,
                     s.updated_at,
                     s.created_at
                 FROM entries_fts f
                 JOIN entries e ON e.id = f.entry_id
                 JOIN sessions s ON s.id = e.session_id
                 WHERE entries_fts MATCH ?1
                   AND (?2 IS NULL OR s.id != ?2)
                   AND (?3 = 1 OR s.lifecycle = 'active')
                   AND (?4 = 1 OR s.parent_session_id IS NULL)
                   AND (?5 IS NULL OR s.cwd = ?5 OR s.cwd LIKE ?6 ESCAPE '\\')
                   AND (?7 IS NULL OR e.created_at >= ?7)
                   AND (?8 IS NULL OR e.created_at <= ?8)
                 ORDER BY rank ASC, e.created_at DESC
                 LIMIT ?9",
            )?;
            let rows = stmt.query_map(
                params![
                    expr,
                    exclude_id,
                    include_archived,
                    include_subagents,
                    cwd_exact,
                    cwd_like,
                    q.after_ms,
                    q.before_ms,
                    entry_fetch_limit,
                ],
                |row| {
                    let lifecycle_str: String = row.get(8)?;
                    Ok(EntryFtsRow {
                        session_id: SessionId(row.get(0)?),
                        seq: row.get::<_, i64>(1)?.max(0) as u64,
                        kind: row.get(2)?,
                        entry_created_at: row.get(3)?,
                        snippet: row.get(4)?,
                        rank: row.get(5)?,
                        title: row.get(6)?,
                        cwd: row.get(7)?,
                        lifecycle: SessionLifecycle::from_db(&lifecycle_str),
                        updated_at: row.get(9)?,
                        session_created_at: row.get(10)?,
                    })
                },
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;

        let title_rows = run_fts_with_fallback(trimmed, |expr| {
            let mut stmt = conn.prepare(
                "SELECT
                     s.id,
                     bm25(sessions_fts) AS rank,
                     s.title,
                     s.cwd,
                     s.lifecycle,
                     s.updated_at,
                     s.created_at
                 FROM sessions_fts sf
                 JOIN sessions s ON s.id = sf.session_id
                 WHERE sessions_fts MATCH ?1
                   AND (?2 IS NULL OR s.id != ?2)
                   AND (?3 = 1 OR s.lifecycle = 'active')
                   AND (?4 = 1 OR s.parent_session_id IS NULL)
                   AND (?5 IS NULL OR s.cwd = ?5 OR s.cwd LIKE ?6 ESCAPE '\\')
                   AND (?7 IS NULL OR s.updated_at >= ?7)
                   AND (?8 IS NULL OR s.created_at <= ?8)
                 ORDER BY rank ASC, s.updated_at DESC
                 LIMIT ?9",
            )?;
            let rows = stmt.query_map(
                params![
                    expr,
                    exclude_id,
                    include_archived,
                    include_subagents,
                    cwd_exact,
                    cwd_like,
                    q.after_ms,
                    q.before_ms,
                    title_fetch_limit,
                ],
                |row| {
                    let lifecycle_str: String = row.get(4)?;
                    Ok(TitleFtsRow {
                        session_id: SessionId(row.get(0)?),
                        rank: row.get(1)?,
                        title: row.get(2)?,
                        cwd: row.get(3)?,
                        lifecycle: SessionLifecycle::from_db(&lifecycle_str),
                        updated_at: row.get(5)?,
                        session_created_at: row.get(6)?,
                    })
                },
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;

        struct SessionAcc {
            hit: SessionSearchHit,
            best_rank: f64,
        }

        const TITLE_MATCH_BOOST: f64 = 1.5;
        let mut grouped: HashMap<SessionId, SessionAcc> = HashMap::new();

        for row in entry_rows {
            let acc = grouped
                .entry(row.session_id.clone())
                .or_insert_with(|| SessionAcc {
                    hit: SessionSearchHit {
                        session_id: row.session_id.clone(),
                        title: row.title.clone(),
                        cwd: row.cwd.clone(),
                        lifecycle: row.lifecycle,
                        updated_at: row.updated_at,
                        created_at: row.session_created_at,
                        title_matched: false,
                        snippets: Vec::new(),
                    },
                    best_rank: row.rank,
                });
            if row.rank < acc.best_rank {
                acc.best_rank = row.rank;
            }
            if acc.hit.snippets.len() < snippets_per_session
                && !acc.hit.snippets.iter().any(|s| s.seq == row.seq)
            {
                acc.hit.snippets.push(SessionSearchSnippet {
                    seq: row.seq,
                    kind: row.kind,
                    created_at: row.entry_created_at,
                    snippet: row.snippet,
                });
            }
        }

        for row in title_rows {
            if let Some(acc) = grouped.get_mut(&row.session_id) {
                acc.hit.title_matched = true;
                acc.best_rank = acc.best_rank.min(row.rank) - TITLE_MATCH_BOOST;
            } else {
                grouped.insert(
                    row.session_id.clone(),
                    SessionAcc {
                        hit: SessionSearchHit {
                            session_id: row.session_id,
                            title: row.title,
                            cwd: row.cwd,
                            lifecycle: row.lifecycle,
                            updated_at: row.updated_at,
                            created_at: row.session_created_at,
                            title_matched: true,
                            snippets: Vec::new(),
                        },
                        best_rank: row.rank - TITLE_MATCH_BOOST,
                    },
                );
            }
        }

        let mut ranked: Vec<SessionAcc> = grouped.into_values().collect();
        ranked.sort_by(|a, b| {
            a.best_rank
                .total_cmp(&b.best_rank)
                .then_with(|| b.hit.updated_at.cmp(&a.hit.updated_at))
                .then_with(|| a.hit.session_id.as_str().cmp(b.hit.session_id.as_str()))
        });
        ranked.truncate(limit);

        Ok(ranked.into_iter().map(|a| a.hit).collect())
    }

    /// Reads a bounded window of cleaned Q&A dialogue entries (`user`, `assistant` text,
    /// `compaction`, `branch_summary`) from a session.
    /// - `around_seq`: centers the window around the given entry seq.
    /// - `from_seq`: reads forward starting at or after the given seq.
    /// - neither set: returns the most recent `limit` dialogue entries.
    pub fn get_session_dialogue_window(
        &self,
        session_id: &SessionId,
        around_seq: Option<u64>,
        from_seq: Option<u64>,
        limit: usize,
    ) -> DoorResult<SessionDialogueWindow> {
        let limit = limit.clamp(1, 30);
        let conn = self.lock_conn()?;
        let Some(session) = crate::sessions::get_session_with_conn(&conn, session_id)? else {
            return Err(DoorError::NotFound(format!("session {session_id}")));
        };

        const DIALOGUE_KINDS: &str = "('user', 'assistant', 'compaction', 'branch_summary')";

        if let Some(pivot) = around_seq {
            let pivot_i64 = u64_to_i64(pivot, "around_seq")?;
            let before_target = limit.div_ceil(2);
            let sql_before = format!(
                "SELECT seq, kind, payload, created_at
                 FROM entries
                 WHERE session_id = ?1 AND kind IN {DIALOGUE_KINDS} AND seq <= ?2
                 ORDER BY seq DESC"
            );
            let sql_after = format!(
                "SELECT seq, kind, payload, created_at
                 FROM entries
                 WHERE session_id = ?1 AND kind IN {DIALOGUE_KINDS} AND seq > ?2
                 ORDER BY seq ASC"
            );

            let (mut before, mut has_earlier) = collect_dialogue_rows(
                &conn,
                &sql_before,
                params![session_id.as_str(), pivot_i64],
                before_target,
            )?;
            let after_target = limit.saturating_sub(before.len());
            let (after, has_later) = collect_dialogue_rows(
                &conn,
                &sql_after,
                params![session_id.as_str(), pivot_i64],
                after_target,
            )?;

            // If pivot is near the end and we have room left, pull more earlier entries.
            if after.len() < after_target && has_earlier {
                let expanded_before = limit.saturating_sub(after.len());
                let (refetched, still_earlier) = collect_dialogue_rows(
                    &conn,
                    &sql_before,
                    params![session_id.as_str(), pivot_i64],
                    expanded_before,
                )?;
                before = refetched;
                has_earlier = still_earlier;
            }

            before.reverse();
            before.extend(after);
            return Ok(SessionDialogueWindow {
                session,
                entries: before,
                has_earlier,
                has_later,
            });
        }

        if let Some(start) = from_seq {
            let start_i64 = u64_to_i64(start, "from_seq")?;
            let sql_from = format!(
                "SELECT seq, kind, payload, created_at
                 FROM entries
                 WHERE session_id = ?1 AND kind IN {DIALOGUE_KINDS} AND seq >= ?2
                 ORDER BY seq ASC"
            );
            let (entries, has_later) = collect_dialogue_rows(
                &conn,
                &sql_from,
                params![session_id.as_str(), start_i64],
                limit,
            )?;
            let first_seq = entries.first().map(|e| e.seq).unwrap_or(start);
            let first_seq_i64 = u64_to_i64(first_seq, "first_seq")?;
            let sql_earlier = format!(
                "SELECT seq, kind, payload, created_at
                 FROM entries
                 WHERE session_id = ?1 AND kind IN {DIALOGUE_KINDS} AND seq < ?2
                 ORDER BY seq DESC"
            );
            let (_, has_earlier) = collect_dialogue_rows(
                &conn,
                &sql_earlier,
                params![session_id.as_str(), first_seq_i64],
                0,
            )?;
            return Ok(SessionDialogueWindow {
                session,
                entries,
                has_earlier,
                has_later,
            });
        }

        let sql_tail = format!(
            "SELECT seq, kind, payload, created_at
             FROM entries
             WHERE session_id = ?1 AND kind IN {DIALOGUE_KINDS}
             ORDER BY seq DESC"
        );
        let (mut entries, has_earlier) =
            collect_dialogue_rows(&conn, &sql_tail, params![session_id.as_str()], limit)?;
        entries.reverse();
        Ok(SessionDialogueWindow {
            session,
            entries,
            has_earlier,
            has_later: false,
        })
    }
}

struct EntryFtsRow {
    session_id: SessionId,
    seq: u64,
    kind: String,
    entry_created_at: i64,
    snippet: String,
    rank: f64,
    title: String,
    cwd: String,
    lifecycle: SessionLifecycle,
    updated_at: i64,
    session_created_at: i64,
}

struct TitleFtsRow {
    session_id: SessionId,
    rank: f64,
    title: String,
    cwd: String,
    lifecycle: SessionLifecycle,
    updated_at: i64,
    session_created_at: i64,
}

fn is_fts_syntax_error(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(_, Some(msg))
            if msg.contains("fts5") || msg.contains("no such column") || msg.contains("syntax")
    )
}

fn run_fts_with_fallback<T, F>(raw: &str, mut exec: F) -> DoorResult<Vec<T>>
where
    F: FnMut(&str) -> rusqlite::Result<Vec<T>>,
{
    match exec(raw) {
        Ok(rows) => Ok(rows),
        Err(ref err) if is_fts_syntax_error(err) => {
            let escaped = quote_fts_terms(raw);
            if escaped.is_empty() {
                return Ok(Vec::new());
            }
            exec(&escaped).map_err(sql_err)
        }
        Err(err) => Err(sql_err(err)),
    }
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn normalize_cwd_prefix(raw: Option<&str>) -> Option<(String, String)> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() {
        // Root "/" matches every POSIX path; treat as unfiltered.
        return None;
    }
    let like = format!("{}/%", escape_like(stripped));
    Some((stripped.to_string(), like))
}

fn collect_dialogue_rows<P: Params>(
    conn: &Connection,
    sql: &str,
    params: P,
    max_items: usize,
) -> DoorResult<(Vec<SessionDialogueEntry>, bool)> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let mut rows = stmt.query(params).map_err(sql_err)?;
    let mut out = Vec::with_capacity(max_items);
    let mut has_more = false;

    while let Some(row) = rows.next().map_err(sql_err)? {
        let seq = row.get::<_, i64>(0).map_err(sql_err)?.max(0) as u64;
        let kind: String = row.get(1).map_err(sql_err)?;
        let payload_json: String = row.get(2).map_err(sql_err)?;
        let created_at: i64 = row.get(3).map_err(sql_err)?;

        let Ok(payload) = serde_json::from_str::<EntryPayload>(&payload_json) else {
            continue;
        };
        let Some(text) = payload.fts_text() else {
            continue;
        };

        if out.len() == max_items {
            has_more = true;
            break;
        }
        out.push(SessionDialogueEntry {
            seq,
            kind,
            created_at,
            text,
        });
    }

    Ok((out, has_more))
}

async_store! {
    append_entry_with_id_async(
        session_id: SessionId,
        id: EntryId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> Option<Entry> =>
        |s| s.append_entry_with_id(&session_id, id, parent_entry_id_override, msg_id, payload);
    append_entry_async(
        session_id: SessionId,
        parent_entry_id_override: Option<EntryId>,
        msg_id: Option<MsgId>,
        payload: EntryPayload,
    ) -> Option<Entry> =>
        |s| s.append_entry(&session_id, parent_entry_id_override, msg_id, payload);
    get_active_branch_async(session_id: SessionId) -> Vec<Entry> =>
        |s| s.get_active_branch(&session_id);
    get_entries_since_async(session_id: SessionId, after_seq: u64) -> Vec<Entry> =>
        |s| s.get_entries_since(&session_id, after_seq);
    search_entries_async(query: String, limit: usize) -> Vec<Entry> =>
        |s| s.search_entries(&query, limit);
    search_sessions_async(query: SessionSearchQuery) -> Vec<SessionSearchHit> =>
        |s| s.search_sessions(&query);
    get_session_dialogue_window_async(
        session_id: SessionId,
        around_seq: Option<u64>,
        from_seq: Option<u64>,
        limit: usize,
    ) -> SessionDialogueWindow =>
        |s| s.get_session_dialogue_window(&session_id, around_seq, from_seq, limit);
}
