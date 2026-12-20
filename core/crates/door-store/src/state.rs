use crate::{DoorStore, now_ms, sql_err};
use door_proto::{
    BackgroundTaskSummary, DoorResult, PushSubscription, PushSubscriptionKeys, SessionId,
};
use rusqlite::{OptionalExtension, params};

impl DoorStore {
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

    pub fn get_bg_task(&self, id: &str) -> DoorResult<Option<(SessionId, BackgroundTaskSummary)>> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT session_id, id, kind, command, started_at, running, exit_code
             FROM bg_tasks WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    SessionId(row.get(0)?),
                    BackgroundTaskSummary {
                        id: row.get(1)?,
                        kind: row.get(2)?,
                        command: row.get(3)?,
                        started_at: row.get(4)?,
                        running: row.get::<_, i32>(5)? != 0,
                        exit_code: row.get(6)?,
                    },
                ))
            },
        )
        .optional()
        .map_err(sql_err)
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

        let rows = stmt
            .query_map(params![session_id.as_str()], |row| {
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
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_err)?;
        Ok(rows)
    }

    pub fn delete_bg_task(&self, id: &str) -> DoorResult<bool> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute("DELETE FROM bg_tasks WHERE id = ?1", params![id])
            .map_err(sql_err)?;
        Ok(changed > 0)
    }

    pub fn mark_all_bg_tasks_stopped(&self) -> DoorResult<usize> {
        let conn = self.lock_conn()?;
        conn.execute("UPDATE bg_tasks SET running = 0 WHERE running != 0", [])
            .map_err(sql_err)
    }

    // --- MCP OAuth tokens ---

    pub fn get_oauth_token(&self, server_name: &str) -> DoorResult<Option<String>> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT token_json FROM mcp_oauth_tokens WHERE server_name = ?1",
            params![server_name],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_err)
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
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "DELETE FROM mcp_oauth_tokens WHERE server_name = ?1",
                params![server_name],
            )
            .map_err(sql_err)?;
        Ok(changed > 0)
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

        let rows = stmt
            .query_map([], |row| {
                Ok(PushSubscription {
                    endpoint: row.get(0)?,
                    keys: PushSubscriptionKeys {
                        p256dh: row.get(1)?,
                        auth: row.get(2)?,
                    },
                })
            })
            .map_err(sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_err)?;
        Ok(rows)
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
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "DELETE FROM push_subscriptions WHERE endpoint = ?1",
                params![endpoint],
            )
            .map_err(sql_err)?;
        Ok(changed > 0)
    }

    // --- KV state ---

    pub fn get_kv(&self, key: &str) -> DoorResult<Option<String>> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT value FROM kv_state WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_err)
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
        let conn = self.lock_conn()?;
        let changed = conn
            .execute("DELETE FROM kv_state WHERE key = ?1", params![key])
            .map_err(sql_err)?;
        Ok(changed > 0)
    }

    // Async wrappers executed on Tokio's blocking pool.

    pub async fn upsert_bg_task_async(
        &self,
        session_id: SessionId,
        task: BackgroundTaskSummary,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.upsert_bg_task(&session_id, &task))
            .await
    }

    pub async fn get_bg_task_async(
        &self,
        id: String,
    ) -> DoorResult<Option<(SessionId, BackgroundTaskSummary)>> {
        self.run_blocking(move |s| s.get_bg_task(&id)).await
    }

    pub async fn list_bg_tasks_async(
        &self,
        session_id: SessionId,
    ) -> DoorResult<Vec<BackgroundTaskSummary>> {
        self.run_blocking(move |s| s.list_bg_tasks(&session_id))
            .await
    }

    pub async fn delete_bg_task_async(&self, id: String) -> DoorResult<bool> {
        self.run_blocking(move |s| s.delete_bg_task(&id)).await
    }

    pub async fn mark_all_bg_tasks_stopped_async(&self) -> DoorResult<usize> {
        self.run_blocking(|s| s.mark_all_bg_tasks_stopped()).await
    }

    pub async fn get_oauth_token_async(&self, server_name: String) -> DoorResult<Option<String>> {
        self.run_blocking(move |s| s.get_oauth_token(&server_name))
            .await
    }

    pub async fn set_oauth_token_async(
        &self,
        server_name: String,
        token_json: String,
    ) -> DoorResult<()> {
        self.run_blocking(move |s| s.set_oauth_token(&server_name, &token_json))
            .await
    }

    pub async fn delete_oauth_token_async(&self, server_name: String) -> DoorResult<bool> {
        self.run_blocking(move |s| s.delete_oauth_token(&server_name))
            .await
    }

    pub async fn is_trusted_async(&self, project_path: String) -> DoorResult<bool> {
        self.run_blocking(move |s| s.is_trusted(&project_path)).await
    }

    pub async fn set_trusted_async(&self, project_path: String, trusted: bool) -> DoorResult<()> {
        self.run_blocking(move |s| s.set_trusted(&project_path, trusted))
            .await
    }

    pub async fn list_push_subscriptions_async(&self) -> DoorResult<Vec<PushSubscription>> {
        self.run_blocking(|s| s.list_push_subscriptions()).await
    }

    pub async fn upsert_push_subscription_async(&self, sub: PushSubscription) -> DoorResult<()> {
        self.run_blocking(move |s| s.upsert_push_subscription(&sub))
            .await
    }

    pub async fn delete_push_subscription_async(&self, endpoint: String) -> DoorResult<bool> {
        self.run_blocking(move |s| s.delete_push_subscription(&endpoint))
            .await
    }

    pub async fn get_kv_async(&self, key: String) -> DoorResult<Option<String>> {
        self.run_blocking(move |s| s.get_kv(&key)).await
    }

    pub async fn set_kv_async(&self, key: String, value: String) -> DoorResult<()> {
        self.run_blocking(move |s| s.set_kv(&key, &value)).await
    }

    pub async fn delete_kv_async(&self, key: String) -> DoorResult<bool> {
        self.run_blocking(move |s| s.delete_kv(&key)).await
    }
}
