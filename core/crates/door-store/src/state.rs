use crate::{DoorStore, now_ms, sql_err};
use door_proto::{
    BackgroundTaskSummary, DoorError, DoorResult, MsgId, NodeId, PushSubscription,
    PushSubscriptionKeys, SessionCommand, SessionId, SessionSummary,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};


#[derive(Debug, Clone)]
pub struct FedOutboxItem {
    pub msg_id: MsgId,
    pub target_node_id: NodeId,
    pub target_session_id: SessionId,
    pub command: SessionCommand,
    pub attempts: u32,
    pub next_retry_at: i64,
    pub created_at: i64,
}

impl DoorStore {
    fn get_string_by_key(&self, sql: &str, key: &str) -> DoorResult<Option<String>> {
        let conn = self.lock_conn()?;
        conn.query_row(sql, params![key], |row| row.get(0))
            .optional()
            .map_err(sql_err)
    }

    fn delete_by_key(&self, sql: &str, key: &str) -> DoorResult<bool> {
        let conn = self.lock_conn()?;
        Ok(conn.execute(sql, params![key]).map_err(sql_err)? > 0)
    }

    // --- Background tasks ---

    pub fn upsert_bg_task(
        &self,
        session_id: &SessionId,
        task: &BackgroundTaskSummary,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO bg_tasks (id, session_id, kind, command, started_at, running, exit_code)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                 session_id = excluded.session_id,
                 kind = excluded.kind,
                 command = excluded.command,
                 started_at = excluded.started_at,
                 running = excluded.running,
                 exit_code = excluded.exit_code",
            params![
                task.id,
                session_id.as_str(),
                task.kind,
                task.command,
                task.started_at,
                i32::from(task.running),
                task.exit_code,
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn list_bg_tasks(&self, session_id: &SessionId) -> DoorResult<Vec<BackgroundTaskSummary>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, command, started_at, running, exit_code
                 FROM bg_tasks
                 WHERE session_id = ?1
                 ORDER BY started_at ASC, id ASC",
            )
            .map_err(sql_err)?;
        stmt.query_map(params![session_id.as_str()], |row| {
            Ok(BackgroundTaskSummary {
                id: row.get(0)?,
                kind: row.get(1)?,
                command: row.get(2)?,
                started_at: row.get(3)?,
                running: row.get::<_, i32>(4)? != 0,
                exit_code: row.get(5)?,
            })
        })
        .map_err(sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_err)
    }

    pub fn mark_all_bg_tasks_stopped(&self) -> DoorResult<usize> {
        let conn = self.lock_conn()?;
        conn.execute("UPDATE bg_tasks SET running = 0 WHERE running != 0", [])
            .map_err(sql_err)
    }

    // --- MCP OAuth tokens ---

    pub fn get_oauth_token(&self, server_name: &str) -> DoorResult<Option<String>> {
        self.get_string_by_key(
            "SELECT token_json FROM mcp_oauth_tokens WHERE server_name = ?1",
            server_name,
        )
    }

    pub fn set_oauth_token(&self, server_name: &str, token_json: &str) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO mcp_oauth_tokens (server_name, token_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(server_name) DO UPDATE SET
                 token_json = excluded.token_json,
                 updated_at = excluded.updated_at",
            params![server_name, token_json, now_ms()],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn delete_oauth_token(&self, server_name: &str) -> DoorResult<bool> {
        self.delete_by_key(
            "DELETE FROM mcp_oauth_tokens WHERE server_name = ?1",
            server_name,
        )
    }

    // --- Project trust ---

    pub fn is_trusted(&self, project_path: &str) -> DoorResult<bool> {
        let conn = self.lock_conn()?;
        let trusted: Option<i32> = conn
            .query_row(
                "SELECT trusted FROM project_trust WHERE project_path = ?1",
                params![project_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        Ok(trusted.unwrap_or(0) != 0)
    }

    pub fn set_trusted(&self, project_path: &str, trusted: bool) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO project_trust (project_path, trusted, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(project_path) DO UPDATE SET
                 trusted = excluded.trusted,
                 updated_at = excluded.updated_at",
            params![project_path, i32::from(trusted), now_ms()],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    // --- Push subscriptions ---

    pub fn list_push_subscriptions(&self) -> DoorResult<Vec<PushSubscription>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT endpoint, p256dh, auth
                 FROM push_subscriptions
                 ORDER BY created_at ASC, endpoint ASC",
            )
            .map_err(sql_err)?;
        stmt.query_map([], |row| {
            Ok(PushSubscription {
                endpoint: row.get(0)?,
                keys: PushSubscriptionKeys {
                    p256dh: row.get(1)?,
                    auth: row.get(2)?,
                },
            })
        })
        .map_err(sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_err)
    }

    pub fn upsert_push_subscription(&self, sub: &PushSubscription) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(endpoint) DO UPDATE SET
                 p256dh = excluded.p256dh,
                 auth = excluded.auth",
            params![sub.endpoint, sub.keys.p256dh, sub.keys.auth, now_ms()],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn delete_push_subscription(&self, endpoint: &str) -> DoorResult<bool> {
        self.delete_by_key(
            "DELETE FROM push_subscriptions WHERE endpoint = ?1",
            endpoint,
        )
    }

    // --- KV state ---

    pub fn get_kv(&self, key: &str) -> DoorResult<Option<String>> {
        self.get_string_by_key("SELECT value FROM kv_state WHERE key = ?1", key)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO kv_state (key, value, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                 value = excluded.value,
                 updated_at = excluded.updated_at",
            params![key, value, now_ms()],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn delete_kv(&self, key: &str) -> DoorResult<bool> {
        self.delete_by_key("DELETE FROM kv_state WHERE key = ?1", key)
    }

    /// Atomically reads and deletes a `kv_state` entry in a single `BEGIN IMMEDIATE` transaction.
    pub fn take_kv(&self, key: &str) -> DoorResult<Option<String>> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let value: Option<String> = tx
            .query_row(
                "SELECT value FROM kv_state WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if value.is_some() {
            tx.execute("DELETE FROM kv_state WHERE key = ?1", params![key])
                .map_err(sql_err)?;
        }
        tx.commit().map_err(sql_err)?;
        Ok(value)
    }

    // --- Federation peer session cache ---

    pub fn replace_peer_sessions(
        &self,
        node_id: &NodeId,
        sessions: &[SessionSummary],
    ) -> DoorResult<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        tx.execute(
            "DELETE FROM peer_sessions_cache WHERE node_id = ?1",
            params![node_id.as_str()],
        )
        .map_err(sql_err)?;
        let now = now_ms();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO peer_sessions_cache (node_id, session_id, summary_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4)",
                )
                .map_err(sql_err)?;
            for summary in sessions {
                let json = serde_json::to_string(summary)?;
                stmt.execute(params![node_id.as_str(), summary.id.as_str(), json, now])
                    .map_err(sql_err)?;
            }
        }
        tx.commit().map_err(sql_err)?;
        Ok(())
    }

    pub fn list_cached_peer_sessions(&self, node_id: &NodeId) -> DoorResult<Vec<SessionSummary>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT summary_json FROM peer_sessions_cache WHERE node_id = ?1 ORDER BY updated_at DESC",
            )
            .map_err(sql_err)?;
        let rows = stmt
            .query_map(params![node_id.as_str()], |row| row.get::<_, String>(0))
            .map_err(sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_err)?;
        let mut out = Vec::with_capacity(rows.len());
        for raw in rows {
            if let Ok(summary) = serde_json::from_str::<SessionSummary>(&raw) {
                out.push(summary);
            }
        }
        Ok(out)
    }

    // --- Federation durable outbox ---

    pub fn enqueue_outbox(
        &self,
        msg_id: &MsgId,
        target_node_id: &NodeId,
        target_session_id: &SessionId,
        command: &SessionCommand,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        let command_json = serde_json::to_string(command)?;
        let now = now_ms();
        conn.execute(
            "INSERT OR IGNORE INTO fed_outbox
                (msg_id, target_node_id, target_session_id, command_json, attempts, next_retry_at, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?5)",
            params![
                msg_id.as_str(),
                target_node_id.as_str(),
                target_session_id.as_str(),
                command_json,
                now,
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn list_due_outbox(
        &self,
        target_node_id: Option<&NodeId>,
        now_ms_val: i64,
        limit: usize,
    ) -> DoorResult<Vec<FedOutboxItem>> {
        let conn = self.lock_conn()?;
        let limit_i64 = i64::try_from(limit.max(1)).unwrap_or(100);
        let mut out = Vec::new();
        let row_mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(String, String, String, String, i64, i64, i64)> {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        };
        let raw_rows = if let Some(node) = target_node_id {
            let mut stmt = conn
                .prepare(
                    "SELECT msg_id, target_node_id, target_session_id, command_json, attempts, next_retry_at, created_at
                     FROM fed_outbox
                     WHERE target_node_id = ?1 AND next_retry_at <= ?2
                     ORDER BY created_at ASC
                     LIMIT ?3",
                )
                .map_err(sql_err)?;
            stmt.query_map(params![node.as_str(), now_ms_val, limit_i64], row_mapper)
                .map_err(sql_err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql_err)?
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT msg_id, target_node_id, target_session_id, command_json, attempts, next_retry_at, created_at
                     FROM fed_outbox
                     WHERE next_retry_at <= ?1
                     ORDER BY created_at ASC
                     LIMIT ?2",
                )
                .map_err(sql_err)?;
            stmt.query_map(params![now_ms_val, limit_i64], row_mapper)
                .map_err(sql_err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql_err)?
        };

        for (msg_id, node_id, session_id, command_json, attempts, next_retry_at, created_at) in raw_rows {
            let command = serde_json::from_str::<SessionCommand>(&command_json).map_err(|e| {
                DoorError::Storage(format!("corrupt fed_outbox command {msg_id}: {e}"))
            })?;
            out.push(FedOutboxItem {
                msg_id: MsgId(msg_id),
                target_node_id: NodeId(node_id),
                target_session_id: SessionId(session_id),
                command,
                attempts: u32::try_from(attempts.max(0)).unwrap_or(u32::MAX),
                next_retry_at,
                created_at,
            });
        }
        Ok(out)
    }

    pub fn mark_outbox_retry(
        &self,
        msg_id: &MsgId,
        attempts: u32,
        next_retry_at: i64,
    ) -> DoorResult<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE fed_outbox SET attempts = ?2, next_retry_at = ?3 WHERE msg_id = ?1",
            params![msg_id.as_str(), i64::from(attempts), next_retry_at],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn delete_outbox(&self, msg_id: &MsgId) -> DoorResult<bool> {
        self.delete_by_key("DELETE FROM fed_outbox WHERE msg_id = ?1", msg_id.as_str())
    }
}

async_store! {
    upsert_bg_task_async(session_id: SessionId, task: BackgroundTaskSummary) -> () =>
        |s| s.upsert_bg_task(&session_id, &task);
    list_bg_tasks_async(session_id: SessionId) -> Vec<BackgroundTaskSummary> =>
        |s| s.list_bg_tasks(&session_id);
    get_oauth_token_async(server_name: String) -> Option<String> =>
        |s| s.get_oauth_token(&server_name);
    set_oauth_token_async(server_name: String, token_json: String) -> () =>
        |s| s.set_oauth_token(&server_name, &token_json);
    delete_oauth_token_async(server_name: String) -> bool =>
        |s| s.delete_oauth_token(&server_name);
    is_trusted_async(project_path: String) -> bool =>
        |s| s.is_trusted(&project_path);
    set_trusted_async(project_path: String, trusted: bool) -> () =>
        |s| s.set_trusted(&project_path, trusted);
    list_push_subscriptions_async() -> Vec<PushSubscription> =>
        |s| s.list_push_subscriptions();
    upsert_push_subscription_async(sub: PushSubscription) -> () =>
        |s| s.upsert_push_subscription(&sub);
    delete_push_subscription_async(endpoint: String) -> bool =>
        |s| s.delete_push_subscription(&endpoint);
    get_kv_async(key: String) -> Option<String> =>
        |s| s.get_kv(&key);
    set_kv_async(key: String, value: String) -> () =>
        |s| s.set_kv(&key, &value);
    delete_kv_async(key: String) -> bool =>
        |s| s.delete_kv(&key);
    take_kv_async(key: String) -> Option<String> =>
        |s| s.take_kv(&key);
    replace_peer_sessions_async(node_id: NodeId, sessions: Vec<SessionSummary>) -> () =>
        |s| s.replace_peer_sessions(&node_id, &sessions);
    list_cached_peer_sessions_async(node_id: NodeId) -> Vec<SessionSummary> =>
        |s| s.list_cached_peer_sessions(&node_id);
    enqueue_outbox_async(
        msg_id: MsgId,
        target_node_id: NodeId,
        target_session_id: SessionId,
        command: SessionCommand,
    ) -> () =>
        |s| s.enqueue_outbox(&msg_id, &target_node_id, &target_session_id, &command);
    list_due_outbox_async(target_node_id: Option<NodeId>, now_ms_val: i64, limit: usize) -> Vec<FedOutboxItem> =>
        |s| s.list_due_outbox(target_node_id.as_ref(), now_ms_val, limit);
    mark_outbox_retry_async(msg_id: MsgId, attempts: u32, next_retry_at: i64) -> () =>
        |s| s.mark_outbox_retry(&msg_id, attempts, next_retry_at);
    delete_outbox_async(msg_id: MsgId) -> bool =>
        |s| s.delete_outbox(&msg_id);
}
