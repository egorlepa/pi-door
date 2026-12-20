use async_trait::async_trait;
use door_proto::{
    ContentBlock, DoorError, DoorResult, Tool, ToolContext, ToolDefinition, ToolExposure,
    ToolOutput,
};
use nix::sys::signal::{killpg, Signal};
use nix::unistd::Pid;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use uuid::Uuid;

const DEFAULT_TIMEOUT_SECS: u64 = 1800;
const KILL_GRACE_MS: u64 = 200;
const READ_BUF_SIZE: usize = 8192;
pub const MAX_BASH_CAPTURE_BYTES: usize = 2 * 1024 * 1024;
const HEAD_BYTES: usize = MAX_BASH_CAPTURE_BYTES / 2;
const TAIL_BYTES: usize = MAX_BASH_CAPTURE_BYTES - HEAD_BYTES;

/// Bounded in-memory capture buffer that keeps at most `MAX_BASH_CAPTURE_BYTES`
/// (head + rolling tail) in RAM and spills the full stream to a temp file when exceeded.
struct BoundedCapture {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    total_bytes: usize,
    spilled: bool,
    spill_file: Option<std::fs::File>,
    spill_path: Option<PathBuf>,
    stream_capped_notified: bool,
}

impl BoundedCapture {
    fn new() -> Self {
        Self {
            head: Vec::new(),
            tail: VecDeque::new(),
            total_bytes: 0,
            spilled: false,
            spill_file: None,
            spill_path: None,
            stream_capped_notified: false,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());

        if !self.spilled {
            if self.head.len() + chunk.len() <= MAX_BASH_CAPTURE_BYTES {
                self.head.extend_from_slice(chunk);
                return;
            }
            // Transition to bounded head + rolling tail mode and spill full output to disk.
            self.spilled = true;
            let spill_dir = std::env::temp_dir().join("door-bash");
            if std::fs::create_dir_all(&spill_dir).is_ok() {
                let path = spill_dir.join(format!("bash-{}.log", Uuid::now_v7()));
                if let Ok(mut file) = std::fs::File::create(&path) {
                    let _ = file.write_all(&self.head);
                    let _ = file.write_all(chunk);
                    self.spill_file = Some(file);
                    self.spill_path = Some(path);
                }
            }

            if self.head.len() > HEAD_BYTES {
                let overflow = self.head.split_off(HEAD_BYTES);
                self.push_tail(&overflow);
            }
            self.push_tail(chunk);
            return;
        }

        if let Some(file) = self.spill_file.as_mut()
            && let Err(err) = file.write_all(chunk)
        {
            tracing::warn!("bash spill write failed: {err}");
            self.spill_file = None;
        }
        self.push_tail(chunk);
    }

    fn push_tail(&mut self, chunk: &[u8]) {
        if TAIL_BYTES == 0 {
            return;
        }
        if chunk.len() >= TAIL_BYTES {
            self.tail.clear();
            self.tail
                .extend(chunk[chunk.len() - TAIL_BYTES..].iter().copied());
            return;
        }
        let excess = (self.tail.len() + chunk.len()).saturating_sub(TAIL_BYTES);
        for _ in 0..excess {
            self.tail.pop_front();
        }
        self.tail.extend(chunk.iter().copied());
    }

    fn is_truncated(&self) -> bool {
        self.spilled
    }

    fn spill_path(&self) -> Option<&PathBuf> {
        self.spill_path.as_ref()
    }

    fn into_bytes(mut self) -> Vec<u8> {
        if let Some(mut file) = self.spill_file.take() {
            let _ = file.flush();
        }
        if !self.spilled {
            return self.head;
        }
        let marker = match &self.spill_path {
            Some(path) => format!(
                "\n\n[Output truncated in memory: {} bytes total; full log saved to {}]\n\n",
                self.total_bytes,
                path.display()
            ),
            None => format!(
                "\n\n[Output truncated in memory: {} bytes total; middle bytes dropped]\n\n",
                self.total_bytes
            ),
        };
        let tail_slice: Vec<u8> = self.tail.into_iter().collect();
        let mut out = Vec::with_capacity(self.head.len() + marker.len() + tail_slice.len());
        out.extend_from_slice(&self.head);
        out.extend_from_slice(marker.as_bytes());
        out.extend_from_slice(&tail_slice);
        out
    }
}

/// Optional supervisor hook allowing `BashTool` to hand off a running child
/// process group to background execution without killing it.
#[async_trait]
pub trait BackgroundHandoff: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    async fn handoff(
        &self,
        command: String,
        cwd: String,
        description: Option<String>,
        child: Child,
        pgid: u32,
        initial_output: Vec<u8>,
        ctx: &ToolContext,
    ) -> DoorResult<ToolOutput>;
}

/// Sends a Unix signal to the entire process group led by `pgid`.
pub fn kill_process_group(pgid: u32, sig: Signal) {
    if pgid == 0 {
        return;
    }
    let _ = killpg(Pid::from_raw(pgid as i32), sig);
}

/// Gracefully terminates a process group with SIGTERM, falling back to SIGKILL.
async fn terminate_process_group(pgid: u32, child: &mut Child) {
    kill_process_group(pgid, Signal::SIGTERM);
    match tokio::time::timeout(Duration::from_millis(KILL_GRACE_MS), child.wait()).await {
        Ok(_) => {
            // Ensure no straggler descendants remain in the group.
            kill_process_group(pgid, Signal::SIGKILL);
        }
        Err(_) => {
            kill_process_group(pgid, Signal::SIGKILL);
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
    }
}

#[derive(Clone)]
pub struct BashTool {
    default_timeout_secs: u64,
    auto_background_secs: Option<u64>,
    handoff: Option<Arc<dyn BackgroundHandoff>>,
}

impl Default for BashTool {
    fn default() -> Self {
        Self::new()
    }
}

impl BashTool {
    pub fn new() -> Self {
        Self {
            default_timeout_secs: DEFAULT_TIMEOUT_SECS,
            auto_background_secs: None,
            handoff: None,
        }
    }

    pub fn with_default_timeout_secs(mut self, secs: u64) -> Self {
        self.default_timeout_secs = secs;
        self
    }

    pub fn with_auto_background_secs(mut self, secs: u64) -> Self {
        self.auto_background_secs = Some(secs);
        self
    }

    pub fn with_handoff(mut self, handoff: Arc<dyn BackgroundHandoff>) -> Self {
        self.handoff = Some(handoff);
        self
    }
}

fn forward_stream_chunk(capture: &mut BoundedCapture, chunk: &[u8], ctx: &ToolContext) {
    if let Some(tx) = &ctx.output_tx {
        if !capture.spilled {
            let _ = tx.send(String::from_utf8_lossy(chunk).into_owned());
        } else if !capture.stream_capped_notified {
            capture.stream_capped_notified = true;
            let _ = tx.send("\n[Live output streaming paused after 2 MiB]\n".to_string());
        }
    }
}

#[async_trait]
impl Tool for BashTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "bash".to_string(),
            description: "Execute a bash command in the workspace directory. Returns combined stdout and stderr. Runs in an isolated process group for clean timeout/cancel cleanup.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Bash command line to execute."
                    },
                    "timeout": {
                        "type": "number",
                        "description": "Optional hard timeout in seconds."
                    },
                    "run_in_background": {
                        "type": "boolean",
                        "description": "If true and background supervisor is enabled, hand off immediately."
                    },
                    "description": {
                        "type": "string",
                        "description": "Short description of what the command does."
                    }
                },
                "required": ["command"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let command = match args.get("command").and_then(Value::as_str) {
            Some(c) if !c.trim().is_empty() => c.to_string(),
            _ => return Ok(ToolOutput::error("Missing required parameter: command")),
        };

        let explicit_timeout = args
            .get("timeout")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(Duration::from_secs_f64);

        let run_in_background = args
            .get("run_in_background")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string);

        let mut cmd = Command::new("bash");
        cmd.arg("-c")
            .arg(&command)
            .current_dir(&ctx.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                return Ok(ToolOutput::error(format!("Failed to spawn bash: {err}")));
            }
        };

        let pgid = child.id().unwrap_or(0);

        if run_in_background
            && let Some(handoff) = &self.handoff
        {
            return handoff
                .handoff(
                    command,
                    ctx.cwd.clone(),
                    description,
                    child,
                    pgid,
                    Vec::new(),
                    &ctx,
                )
                .await;
        }

        let started = Instant::now();
        let timeout_dur = explicit_timeout.unwrap_or(Duration::from_secs(self.default_timeout_secs));
        let deadline = tokio::time::sleep(timeout_dur);
        tokio::pin!(deadline);

        let auto_bg_dur = if explicit_timeout.is_none() && self.handoff.is_some() {
            self.auto_background_secs.filter(|&s| s > 0).map(Duration::from_secs)
        } else {
            None
        };
        let auto_bg_sleep = tokio::time::sleep(auto_bg_dur.unwrap_or(Duration::MAX));
        tokio::pin!(auto_bg_sleep);

        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let mut out_buf = [0u8; READ_BUF_SIZE];
        let mut err_buf = [0u8; READ_BUF_SIZE];
        let mut captured = BoundedCapture::new();
        let mut exit_status = None;

        loop {
            let stdout_open = stdout.is_some();
            let stderr_open = stderr.is_some();

            if exit_status.is_some() && !stdout_open && !stderr_open {
                break;
            }

            tokio::select! {
                res = async {
                    match stdout.as_mut() {
                        Some(s) => s.read(&mut out_buf).await,
                        None => std::future::pending().await,
                    }
                }, if stdout_open => {
                    match res {
                        Ok(0) | Err(_) => stdout = None,
                        Ok(n) => {
                            let chunk = &out_buf[..n];
                            captured.push(chunk);
                            forward_stream_chunk(&mut captured, chunk, &ctx);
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
                            let chunk = &err_buf[..n];
                            captured.push(chunk);
                            forward_stream_chunk(&mut captured, chunk, &ctx);
                        }
                    }
                }
                status = child.wait(), if exit_status.is_none() => {
                    exit_status = Some(status.ok());
                }
                _ = ctx.cancel.cancelled() => {
                    terminate_process_group(pgid, &mut child).await;
                    return Err(DoorError::Aborted);
                }
                _ = &mut auto_bg_sleep, if auto_bg_dur.is_some() && exit_status.is_none() => {
                    if let Some(handoff) = &self.handoff {
                        child.stdout = stdout;
                        child.stderr = stderr;
                        return handoff
                            .handoff(
                                command,
                                ctx.cwd.clone(),
                                description,
                                child,
                                pgid,
                                captured.into_bytes(),
                                &ctx,
                            )
                            .await;
                    }
                }
                _ = &mut deadline => {
                    terminate_process_group(pgid, &mut child).await;
                    let duration_ms = started.elapsed().as_millis() as u64;
                    let truncated = captured.is_truncated();
                    let spill_path = captured.spill_path().map(|p| p.display().to_string());
                    let bytes = captured.into_bytes();
                    let mut text = String::from_utf8_lossy(&bytes).into_owned();
                    if !text.is_empty() && !text.ends_with('\n') {
                        text.push('\n');
                    }
                    text.push_str(&format!(
                        "[Command timed out after {:.1}s and process group was killed]",
                        timeout_dur.as_secs_f64()
                    ));
                    return Ok(ToolOutput {
                        content: vec![ContentBlock::Text { text }],
                        is_error: true,
                        details: Some(json!({
                            "command": command,
                            "timedOut": true,
                            "exitCode": Value::Null,
                            "durationMs": duration_ms,
                            "truncated": truncated,
                            "spillPath": spill_path,
                        })),
                    });
                }
            }
        }

        let duration_ms = started.elapsed().as_millis() as u64;
        let exit_code = exit_status.flatten().and_then(|s| s.code());
        let is_error = exit_code.map(|c| c != 0).unwrap_or(true);
        let truncated = captured.is_truncated();
        let total_bytes = captured.total_bytes;
        let spill_path = captured.spill_path().map(|p| p.display().to_string());

        let bytes = captured.into_bytes();
        let mut text = String::from_utf8_lossy(&bytes).into_owned();
        if is_error {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            match exit_code {
                Some(code) => text.push_str(&format!("[Exit code: {code}]")),
                None => text.push_str("[Process terminated by signal]"),
            }
        }

        Ok(ToolOutput {
            content: vec![ContentBlock::Text { text }],
            is_error,
            details: Some(json!({
                "command": command,
                "exitCode": exit_code,
                "timedOut": false,
                "durationMs": duration_ms,
                "totalBytes": total_bytes,
                "truncated": truncated,
                "spillPath": spill_path,
            })),
        })
    }
}
