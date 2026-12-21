use crate::system_tools::req_str;
use async_trait::async_trait;
use chrono::Utc;
use dashmap::DashMap;
use door_proto::{
    BackgroundConfig, BackgroundTaskEventKind, BackgroundTaskKind, BackgroundTaskSummary,
    ContentBlock, DoorError, DoorResult, SessionCommand, SessionId, Tool, ToolContext,
    ToolDefinition, ToolDisplay, ToolExposure, ToolOutput,
};
use door_store::DoorStore;
use door_tools::{BackgroundHandoff, BlobSink, kill_process_group};
use nix::sys::signal::Signal;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const INLINE_BG_EXCERPT_BYTES: usize = 8 * 1024;
const MAX_BG_CAPTURE_BYTES: usize = 2 * 1024 * 1024;
const KILL_GRACE_MS: u64 = 200;

struct ManagedTask {
    summary: BackgroundTaskSummary,
    pgid: u32,
    cancel: CancellationToken,
}

pub type TasksChangedCb = Arc<dyn Fn(Vec<BackgroundTaskSummary>) + Send + Sync>;

/// Per-session supervisor managing background `bash` processes and `monitor` streams.
#[derive(Clone)]
pub struct ProcessSupervisor {
    session_id: SessionId,
    store: DoorStore,
    blobs: Arc<dyn BlobSink>,
    config: BackgroundConfig,
    cmd_tx: mpsc::UnboundedSender<SessionCommand>,
    on_tasks_changed: Option<TasksChangedCb>,
    tasks: Arc<DashMap<String, ManagedTask>>,
}

impl std::fmt::Debug for ProcessSupervisor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProcessSupervisor")
            .field("session_id", &self.session_id)
            .field("task_count", &self.tasks.len())
            .finish()
    }
}

impl ProcessSupervisor {
    pub fn new(
        session_id: SessionId,
        store: DoorStore,
        blobs: Arc<dyn BlobSink>,
        config: BackgroundConfig,
        cmd_tx: mpsc::UnboundedSender<SessionCommand>,
        on_tasks_changed: Option<TasksChangedCb>,
    ) -> Arc<Self> {
        Arc::new(Self {
            session_id,
            store,
            blobs,
            config,
            cmd_tx,
            on_tasks_changed,
            tasks: Arc::new(DashMap::new()),
        })
    }

    pub fn list_tasks(&self) -> Vec<BackgroundTaskSummary> {
        let mut out: Vec<BackgroundTaskSummary> = self
            .tasks
            .iter()
            .map(|e| e.value().summary.clone())
            .collect();
        out.sort_by_key(|t| t.started_at);
        out
    }

    pub fn running_count(&self) -> usize {
        self.tasks.iter().filter(|e| e.value().summary.running).count()
    }

    fn notify_tasks_changed(&self) {
        if let Some(ref cb) = self.on_tasks_changed {
            cb(self.list_tasks());
        }
    }

    fn next_task_id(prefix: &str) -> String {
        let raw = Uuid::new_v4().simple().to_string();
        format!("{prefix}-{}", &raw[..8])
    }

    async fn register_task(
        &self,
        prefix: &str,
        kind: &str,
        command: String,
        pgid: u32,
    ) -> (String, CancellationToken) {
        let task_id = Self::next_task_id(prefix);
        let summary = BackgroundTaskSummary {
            id: task_id.clone(),
            kind: kind.to_string(),
            command,
            started_at: Utc::now().timestamp_millis(),
            running: true,
            exit_code: None,
        };
        let cancel = CancellationToken::new();
        self.tasks.insert(
            task_id.clone(),
            ManagedTask {
                summary: summary.clone(),
                pgid,
                cancel: cancel.clone(),
            },
        );
        let _ = self
            .store
            .upsert_bg_task_async(self.session_id.clone(), summary)
            .await;
        self.notify_tasks_changed();
        (task_id, cancel)
    }

    async fn finish_task(&self, id: &str, exit_code: Option<i32>) {
        let updated = self.tasks.get_mut(id).map(|mut entry| {
            entry.summary.running = false;
            if let Some(code) = exit_code {
                entry.summary.exit_code = Some(code);
            }
            entry.summary.clone()
        });
        if let Some(summary) = updated {
            let _ = self
                .store
                .upsert_bg_task_async(self.session_id.clone(), summary)
                .await;
        }
        self.notify_tasks_changed();
    }

    /// Stops a single background or monitor task by id, killing its entire process group.
    pub async fn stop_task(&self, id: &str) -> DoorResult<bool> {
        let target = self
            .tasks
            .get(id)
            .map(|entry| (entry.pgid, entry.cancel.clone(), entry.summary.running));

        let Some((pgid, cancel, was_running)) = target else {
            return Ok(false);
        };

        cancel.cancel();
        kill_pg_graceful(pgid, None).await;
        self.finish_task(id, None).await;
        Ok(was_running)
    }

    /// Stops all currently running tasks for this session.
    pub async fn stop_all(&self) -> usize {
        let running_ids: Vec<String> = self
            .tasks
            .iter()
            .filter(|e| e.value().summary.running)
            .map(|e| e.key().clone())
            .collect();

        let mut stopped = 0usize;
        for id in running_ids {
            if let Ok(true) = self.stop_task(&id).await {
                stopped += 1;
            }
        }
        stopped
    }

    /// Spawns a monitored shell command whose stdout/stderr bursts are batched and pushed
    /// to the session mailbox via `SessionCommand::DeliverBgEvent`.
    pub async fn start_monitor(
        &self,
        command: String,
        cwd: String,
        description: Option<String>,
        timeout_secs: Option<u64>,
        persistent: bool,
    ) -> DoorResult<ToolOutput> {
        let mut cmd = Command::new("bash");
        cmd.arg("-c")
            .arg(&command)
            .current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().map_err(|e| DoorError::Tool {
            tool: "monitor".to_string(),
            message: format!("failed to spawn monitor command: {e}"),
        })?;

        let pgid = child.id().unwrap_or(0);
        let (task_id, cancel) = self
            .register_task(
                "mon",
                "monitor",
                description.clone().unwrap_or_else(|| command.clone()),
                pgid,
            )
            .await;

        let sup = self.clone();
        let tid = task_id.clone();
        let cmd_raw = command.clone();
        let desc_raw = description.clone();
        let started_at = Instant::now();
        let batch_ms = self.config.monitor_batch_ms.max(10);
        let max_per_min = self.config.monitor_max_events_per_min;
        let deadline_dur = if persistent {
            None
        } else {
            let secs = timeout_secs.unwrap_or(self.config.default_timeout_secs);
            if secs > 0 {
                Some(Duration::from_secs(secs))
            } else {
                None
            }
        };

        tokio::spawn(async move {
            let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();

            if let Some(stdout) = child.stdout.take() {
                let tx = line_tx.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if tx.send(line).is_err() {
                            break;
                        }
                    }
                });
            }

            if let Some(stderr) = child.stderr.take() {
                let tx = line_tx.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stderr).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if tx.send(format!("[stderr] {line}")).is_err() {
                            break;
                        }
                    }
                });
            }
            drop(line_tx);

            let mut pending_lines: Vec<String> = Vec::new();
            let mut event_times: VecDeque<Instant> = VecDeque::new();
            let mut flush_active = false;
            let flush_sleep = tokio::time::sleep(Duration::MAX);
            tokio::pin!(flush_sleep);

            let timeout_sleep = tokio::time::sleep(deadline_dur.unwrap_or(Duration::MAX));
            tokio::pin!(timeout_sleep);

            let mut exit_code: Option<i32> = None;
            let mut child_done = false;
            let mut stream_done = false;
            let mut rate_limited = false;
            let mut timed_out = false;
            let mut manually_stopped = false;

            loop {
                if child_done && stream_done {
                    break;
                }

                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {
                        manually_stopped = true;
                        terminate_pg(pgid, &mut child).await;
                        break;
                    }
                    _ = &mut timeout_sleep, if deadline_dur.is_some() => {
                        timed_out = true;
                        terminate_pg(pgid, &mut child).await;
                        break;
                    }
                    maybe_line = line_rx.recv(), if !stream_done => {
                        match maybe_line {
                            Some(line) => {
                                pending_lines.push(line);
                                if !flush_active {
                                    flush_active = true;
                                    flush_sleep.as_mut().reset(
                                        tokio::time::Instant::now() + Duration::from_millis(batch_ms),
                                    );
                                }
                            }
                            None => {
                                stream_done = true;
                            }
                        }
                    }
                    _ = &mut flush_sleep, if flush_active => {
                        flush_active = false;
                        flush_sleep
                            .as_mut()
                            .reset(tokio::time::Instant::now() + Duration::from_secs(86400));
                        if !pending_lines.is_empty() {
                            let batch = std::mem::take(&mut pending_lines).join("\n");
                            if exceeds_rate_limit(&mut event_times, max_per_min) {
                                rate_limited = true;
                                terminate_pg(pgid, &mut child).await;
                                let _ = sup.cmd_tx.send(SessionCommand::DeliverBgEvent {
                                    task_id: tid.clone(),
                                    task_kind: BackgroundTaskKind::Monitor,
                                    event: BackgroundTaskEventKind::Ended,
                                    command: Some(cmd_raw.clone()),
                                    description: desc_raw.clone(),
                                    status: "error".to_string(),
                                    exit_code: None,
                                    elapsed_seconds: Some(started_at.elapsed().as_secs_f64()),
                                    output: format!(
                                        "{batch}\n[Monitor {tid} auto-stopped: exceeded rate limit of {max_per_min} events/min]"
                                    ),
                                    log_capped: false,
                                    log_error: None,
                                });
                                break;
                            }
                            let _ = sup.cmd_tx.send(SessionCommand::DeliverBgEvent {
                                task_id: tid.clone(),
                                task_kind: BackgroundTaskKind::Monitor,
                                event: BackgroundTaskEventKind::Stdout,
                                command: Some(cmd_raw.clone()),
                                description: desc_raw.clone(),
                                status: "running".to_string(),
                                exit_code: None,
                                elapsed_seconds: Some(started_at.elapsed().as_secs_f64()),
                                output: batch,
                                log_capped: false,
                                log_error: None,
                            });
                        }
                    }
                    status = child.wait(), if !child_done => {
                        child_done = true;
                        exit_code = status.ok().and_then(|s| s.code());
                    }
                }
            }

            if !manually_stopped && !rate_limited {
                let remaining = if pending_lines.is_empty() {
                    String::new()
                } else {
                    pending_lines.join("\n")
                };

                let code_str = exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_string());

                let final_text = if timed_out {
                    if remaining.is_empty() {
                        format!("[Monitor {tid} timed out and was stopped]")
                    } else {
                        format!("{remaining}\n[Monitor {tid} timed out and was stopped]")
                    }
                } else if !remaining.is_empty() {
                    format!("{remaining}\n[Monitor {tid} exited with code {code_str}]")
                } else {
                    format!("[Monitor {tid} exited with code {code_str}]")
                };

                let status_str = if timed_out {
                    "timed_out"
                } else if exit_code == Some(0) {
                    "done"
                } else {
                    "failed"
                };
                let _ = sup.cmd_tx.send(SessionCommand::DeliverBgEvent {
                    task_id: tid.clone(),
                    task_kind: BackgroundTaskKind::Monitor,
                    event: BackgroundTaskEventKind::Ended,
                    command: Some(cmd_raw),
                    description: desc_raw,
                    status: status_str.to_string(),
                    exit_code,
                    elapsed_seconds: Some(started_at.elapsed().as_secs_f64()),
                    output: final_text,
                    log_capped: false,
                    log_error: None,
                });
            }

            sup.finish_task(&tid, exit_code).await;
        });

        Ok(ToolOutput {
            content: vec![ContentBlock::Text {
                text: format!(
                    "Started monitor {task_id} (pgid {pgid}). Output bursts will be delivered automatically. Use bg_stop with id=\"{task_id}\" to stop it."
                ),
            }],
            is_error: false,
            display: Some(ToolDisplay::BackgroundTask {
                id: task_id.clone(),
                task_kind: BackgroundTaskKind::Monitor,
            }),
            details: Some(json!({
                "id": task_id,
                "taskId": task_id,
                "pgid": pgid,
                "kind": "monitor",
                "backgrounded": true,
            })),
        })
    }
}

fn exceeds_rate_limit(window: &mut VecDeque<Instant>, max_per_min: usize) -> bool {
    if max_per_min == 0 {
        return false;
    }
    let now = Instant::now();
    while let Some(&front) = window.front() {
        if now.duration_since(front) >= Duration::from_secs(60) {
            window.pop_front();
        } else {
            break;
        }
    }
    window.push_back(now);
    window.len() > max_per_min
}

async fn terminate_pg(pgid: u32, child: &mut Child) {
    kill_pg_graceful(pgid, Some(child)).await;
}

async fn kill_pg_graceful(pgid: u32, child: Option<&mut Child>) {
    if pgid != 0 {
        kill_process_group(pgid, Signal::SIGTERM);
    }
    match child {
        Some(c) => {
            let timed_out = tokio::time::timeout(Duration::from_millis(KILL_GRACE_MS), c.wait())
                .await
                .is_err();
            if pgid != 0 {
                kill_process_group(pgid, Signal::SIGKILL);
            }
            if timed_out {
                let _ = tokio::time::timeout(Duration::from_secs(2), c.wait()).await;
            }
        }
        None if pgid != 0 => {
            tokio::time::sleep(Duration::from_millis(KILL_GRACE_MS)).await;
            kill_process_group(pgid, Signal::SIGKILL);
        }
        None => {}
    }
}

fn append_capped(buf: &mut Vec<u8>, chunk: &[u8], cap: usize, dropped: &mut usize) {
    let remaining = cap.saturating_sub(buf.len());
    if remaining == 0 {
        *dropped = dropped.saturating_add(chunk.len());
        return;
    }
    let take = remaining.min(chunk.len());
    buf.extend_from_slice(&chunk[..take]);
    if chunk.len() > take {
        *dropped = dropped.saturating_add(chunk.len() - take);
    }
}

pub(crate) fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    &s[..idx]
}

#[async_trait]
impl BackgroundHandoff for ProcessSupervisor {
    async fn handoff(
        &self,
        command: String,
        _cwd: String,
        description: Option<String>,
        mut child: Child,
        pgid: u32,
        initial_output: Vec<u8>,
        _ctx: &ToolContext,
    ) -> DoorResult<ToolOutput> {
        let (task_id, cancel) = self
            .register_task(
                "bg",
                "bash",
                description.clone().unwrap_or_else(|| command.clone()),
                pgid,
            )
            .await;

        let sup = self.clone();
        let tid = task_id.clone();
        let cmd_raw = command;
        let desc_raw = description;
        let started_at = Instant::now();

        tokio::spawn(async move {
            let mut stdout = child.stdout.take();
            let mut stderr = child.stderr.take();
            let mut out_buf = [0u8; 8192];
            let mut err_buf = [0u8; 8192];
            let mut captured = initial_output;
            let mut dropped_bytes: usize = 0;
            if captured.len() > MAX_BG_CAPTURE_BYTES {
                dropped_bytes = captured.len() - MAX_BG_CAPTURE_BYTES;
                captured.truncate(MAX_BG_CAPTURE_BYTES);
            }
            let mut exit_status = None;
            let mut manually_stopped = false;

            loop {
                let stdout_open = stdout.is_some();
                let stderr_open = stderr.is_some();
                if exit_status.is_some() && !stdout_open && !stderr_open {
                    break;
                }

                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {
                        manually_stopped = true;
                        terminate_pg(pgid, &mut child).await;
                        break;
                    }
                    res = async {
                        match stdout.as_mut() {
                            Some(s) => s.read(&mut out_buf).await,
                            None => std::future::pending().await,
                        }
                    }, if stdout_open => {
                        match res {
                            Ok(0) | Err(_) => stdout = None,
                            Ok(n) => {
                                append_capped(
                                    &mut captured,
                                    &out_buf[..n],
                                    MAX_BG_CAPTURE_BYTES,
                                    &mut dropped_bytes,
                                );
                            }
                        }
                    }
                    res = async {
                        match stderr.as_mut() {
                            Some(s) => s.read(&mut err_buf).await,
                            None => std::future::pending().await,
                        }
                    }, if stderr_open => {
                        match res {
                            Ok(0) | Err(_) => stderr = None,
                            Ok(n) => {
                                append_capped(
                                    &mut captured,
                                    &err_buf[..n],
                                    MAX_BG_CAPTURE_BYTES,
                                    &mut dropped_bytes,
                                );
                            }
                        }
                    }
                    status = child.wait(), if exit_status.is_none() => {
                        exit_status = Some(status.ok());
                    }
                }
            }

            if dropped_bytes > 0 {
                let note = format!(
                    "\n[... {dropped_bytes} additional bytes dropped after 2 MiB capture limit]"
                );
                captured.extend_from_slice(note.as_bytes());
            }

            let exit_code = exit_status.flatten().and_then(|s| s.code());

            sup.finish_task(&tid, exit_code).await;

            if !manually_stopped {
                let blob_note = if !captured.is_empty() {
                    match sup
                        .blobs
                        .put_blob(&captured, "text/plain; charset=utf-8")
                        .await
                    {
                        Ok(hash) => Some(hash.0),
                        Err(_) => None,
                    }
                } else {
                    None
                };

                let full_text = String::from_utf8_lossy(&captured);
                let excerpt = if full_text.len() > INLINE_BG_EXCERPT_BYTES {
                    let head = truncate_utf8(&full_text, INLINE_BG_EXCERPT_BYTES / 2);
                    let tail_start = full_text.len().saturating_sub(INLINE_BG_EXCERPT_BYTES / 2);
                    let mut idx = tail_start;
                    while idx < full_text.len() && !full_text.is_char_boundary(idx) {
                        idx += 1;
                    }
                    let tail = &full_text[idx..];
                    match blob_note {
                        Some(ref hash) => format!(
                            "{head}\n... [truncated; full output ({} bytes) saved in blob {hash}] ...\n{tail}",
                            full_text.len()
                        ),
                        None => format!(
                            "{head}\n... [truncated {} bytes] ...\n{tail}",
                            full_text.len()
                        ),
                    }
                } else {
                    full_text.into_owned()
                };

                let status_str = if exit_code == Some(0) { "done" } else { "failed" };
                let _ = sup.cmd_tx.send(SessionCommand::DeliverBgEvent {
                    task_id: tid,
                    task_kind: BackgroundTaskKind::Bash,
                    event: BackgroundTaskEventKind::Exit,
                    command: Some(cmd_raw),
                    description: desc_raw,
                    status: status_str.to_string(),
                    exit_code,
                    elapsed_seconds: Some(started_at.elapsed().as_secs_f64()),
                    output: excerpt,
                    log_capped: dropped_bytes > 0,
                    log_error: None,
                });
            }
        });

        Ok(ToolOutput {
            content: vec![ContentBlock::Text {
                text: format!(
                    "Command handed off to background task {task_id} (pgid {pgid}). Completion output will be delivered automatically. Use bg_stop with id=\"{task_id}\" to stop it."
                ),
            }],
            is_error: false,
            display: Some(ToolDisplay::BackgroundTask {
                id: task_id.clone(),
                task_kind: BackgroundTaskKind::Bash,
            }),
            details: Some(json!({
                "id": task_id,
                "taskId": task_id,
                "pgid": pgid,
                "kind": "bash",
                "backgrounded": true,
            })),
        })
    }
}

/// Deferred built-in tool for streaming shell stdout/stderr bursts as session events.
pub struct MonitorTool {
    supervisor: Arc<ProcessSupervisor>,
}

impl MonitorTool {
    pub fn new(supervisor: Arc<ProcessSupervisor>) -> Self {
        Self { supervisor }
    }
}

#[async_trait]
impl Tool for MonitorTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "monitor".to_string(),
            description: "Run a shell command in the background and push batched stdout/stderr lines as session notifications. Automatically stops on rate limit or timeout unless persistent is true.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Shell command to run and monitor."
                    },
                    "description": {
                        "type": "string",
                        "description": "Short human-readable label for this monitor."
                    },
                    "timeout_secs": {
                        "type": "number",
                        "description": "Optional timeout in seconds."
                    },
                    "persistent": {
                        "type": "boolean",
                        "description": "If true, disables the default timeout until stopped via bg_stop."
                    }
                },
                "required": ["command"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let command = match req_str(&args, "command") {
            Ok(c) => c,
            Err(err_out) => return Ok(err_out),
        };
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string);
        let timeout_secs = args
            .get("timeout_secs")
            .and_then(Value::as_u64)
            .or_else(|| {
                args.get("timeout_ms")
                    .and_then(Value::as_u64)
                    .map(|ms| ms.div_ceil(1000))
            });
        let persistent = args
            .get("persistent")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        self.supervisor
            .start_monitor(command, ctx.cwd, description, timeout_secs, persistent)
            .await
    }
}

/// Deferred built-in tool for stopping one or all background/monitor tasks.
pub struct BgStopTool {
    supervisor: Arc<ProcessSupervisor>,
}

impl BgStopTool {
    pub fn new(supervisor: Arc<ProcessSupervisor>) -> Self {
        Self { supervisor }
    }
}

#[async_trait]
impl Tool for BgStopTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "bg_stop".to_string(),
            description: "Stop a running background bash process or monitor by task id, or pass all=true to stop every background task in this session.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "Task id to stop (for example bg-1234abcd or mon-1234abcd)."
                    },
                    "all": {
                        "type": "boolean",
                        "description": "If true, stop all running background tasks in this session."
                    }
                },
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, _ctx: ToolContext) -> DoorResult<ToolOutput> {
        let stop_all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
        let id = args.get("id").and_then(Value::as_str).map(str::trim);

        if stop_all || id == Some("all") {
            let count = self.supervisor.stop_all().await;
            return Ok(ToolOutput::text(format!(
                "Stopped {count} running background task(s)."
            )));
        }

        let Some(task_id) = id.filter(|s| !s.is_empty()) else {
            return Ok(ToolOutput::error(
                "Specify either 'id' of a background task or 'all: true'.",
            ));
        };

        match self.supervisor.stop_task(task_id).await? {
            true => Ok(ToolOutput::text(format!(
                "Stopped background task {task_id}."
            ))),
            false => Ok(ToolOutput::error(format!(
                "No running background task found with id '{task_id}'."
            ))),
        }
    }
}
