use crate::cli::RunArgs;
use crate::commands::{resolve_daemon_base_url, wait_for_shutdown_signal};
use crate::config;
use anyhow::{Context, Result, bail};
use door_llm::ModelCatalog;
use door_proto::{
    ActionAck, CreateSessionRequest, DoorConfig, DoorPaths, SessionAction, SessionEvent,
    SessionEventPayload, SessionId, SessionLifecycle, SessionSnapshot, SessionStatus,
    SessionSummary, StopReason, StreamDelta,
};
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::json;
use std::io::{self, IsTerminal, Read, Write};
use std::time::Duration;
use uuid::Uuid;

const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const SYNC_EVENT_DRAIN_TIMEOUT: Duration = Duration::from_millis(75);
const ABORT_SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Deserialize)]
struct SessionsListBody {
    sessions: Vec<SessionSummary>,
}

#[derive(Debug, Deserialize)]
struct CreateSessionBody {
    session: SessionSummary,
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    error: String,
}

pub fn resolve_prompt_text<R: Read>(
    prompt_arg: Option<&str>,
    stdin_is_tty: bool,
    mut stdin_reader: R,
) -> Result<String> {
    let raw = match prompt_arg {
        Some(text) if text != "-" => text.to_string(),
        None if stdin_is_tty => {
            bail!("no prompt provided: pass -p <PROMPT> or pipe prompt text on stdin");
        }
        _ => {
            let mut buf = String::new();
            stdin_reader
                .read_to_string(&mut buf)
                .context("failed to read prompt from stdin")?;
            buf
        }
    };

    if raw.trim().is_empty() {
        bail!("prompt is empty");
    }

    Ok(raw)
}

pub fn resolve_model_selection(
    catalog: &ModelCatalog,
    cfg: &DoorConfig,
    provider_arg: Option<&str>,
    model_arg: Option<&str>,
) -> (String, String) {
    let provider_clean = provider_arg.map(str::trim).filter(|s| !s.is_empty());
    let model_clean = model_arg.map(str::trim).filter(|s| !s.is_empty());

    match (provider_clean, model_clean) {
        (Some(p), Some(m)) => {
            let model = if cfg.model_aliases.contains_key(m) {
                catalog.resolve_alias(cfg, m).1
            } else {
                m.to_string()
            };
            (p.to_string(), model)
        }
        (None, Some(m)) => catalog.resolve_alias(cfg, m),
        (Some(p), None) => (p.to_string(), cfg.default_model.clone()),
        (None, None) => catalog.resolve_alias(cfg, &cfg.default_model),
    }
}

pub fn resolve_session_summary(
    sessions: &[SessionSummary],
    query: &str,
) -> Result<SessionSummary> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        bail!("session ID cannot be empty");
    }

    if let Some(exact) = sessions.iter().find(|s| s.id.as_str() == trimmed) {
        return Ok(exact.clone());
    }

    let matches: Vec<&SessionSummary> = sessions
        .iter()
        .filter(|s| s.id.as_str().starts_with(trimmed))
        .collect();

    match matches.len() {
        0 => bail!("session '{trimmed}' not found"),
        1 => Ok(matches[0].clone()),
        n => {
            let candidates: Vec<&str> = matches.iter().take(5).map(|s| s.id.as_str()).collect();
            bail!(
                "session prefix '{trimmed}' is ambiguous ({n} matches: {})",
                candidates.join(", ")
            );
        }
    }
}

pub async fn run(paths: &DoorPaths, args: RunArgs) -> Result<()> {
    let stdin = io::stdin();
    let prompt = resolve_prompt_text(args.prompt.as_deref(), stdin.is_terminal(), stdin.lock())?;
    let base_url = resolve_daemon_base_url(paths, args.host.as_deref(), args.port);

    // Only resolve local model/alias overrides when explicitly requested on CLI;
    // otherwise let the running daemon apply its live default model.
    let model_override = if args.provider.is_some() || args.model.is_some() {
        let loaded = config::load_all(paths)?;
        Some(resolve_model_selection(
            &loaded.catalog,
            &loaded.config,
            args.provider.as_deref(),
            args.model.as_deref(),
        ))
    } else {
        None
    };

    let mut stdout = io::stdout();
    run_against_daemon(&base_url, &args, prompt, model_override, &mut stdout)
        .await
        .map(|_| ())
}

pub(crate) async fn run_against_daemon<W: Write>(
    base_url: &str,
    args: &RunArgs,
    prompt: String,
    model_override: Option<(String, String)>,
    stdout: &mut W,
) -> Result<SessionId> {
    let client = reqwest::Client::builder()
        .connect_timeout(HEALTH_TIMEOUT)
        .build()
        .context("failed to build HTTP client")?;

    check_daemon_health(&client, base_url).await?;

    let session_id = if let Some(ref raw_session) = args.session {
        let sessions = list_sessions(&client, base_url).await?;
        let existing = resolve_session_summary(&sessions, raw_session)?;
        if existing.lifecycle == SessionLifecycle::Archived {
            bail!(
                "session {} is archived; reopen it before resuming",
                existing.id
            );
        }
        let sid = existing.id;
        if let Some((provider, model_id)) = model_override {
            send_action(
                &client,
                base_url,
                &sid,
                &SessionAction::SetModel { provider, model_id },
            )
            .await?;
        }
        if let Some(ref thinking) = args.thinking {
            send_action(
                &client,
                base_url,
                &sid,
                &SessionAction::SetThinkingLevel {
                    level: thinking.clone(),
                },
            )
            .await?;
        }
        sid
    } else {
        let target_node = args
            .node
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| door_proto::NodeId(s.to_string()));
        let cwd = match (&target_node, &args.cwd) {
            (Some(_), Some(path)) => path.to_string_lossy().into_owned(),
            (Some(_), None) => String::new(),
            (None, Some(path)) => {
                let expanded = door_tools::expand_home(&path.to_string_lossy());
                std::fs::canonicalize(&expanded)
                    .unwrap_or(expanded)
                    .display()
                    .to_string()
            }
            (None, None) => std::env::current_dir()
                .context("failed to determine current working directory")?
                .display()
                .to_string(),
        };

        let (provider, model_id) = match model_override {
            Some((p, m)) => (Some(p), Some(m)),
            None => (None, None),
        };

        create_session(
            &client,
            base_url,
            &CreateSessionRequest {
                node_id: target_node,
                cwd,
                title: None,
                provider,
                model_id,
                thinking_level: args.thinking.clone(),
                initial_message: None,
                initial_images: Vec::new(),
            },
        )
        .await?
        .id
    };

    let send_payload = SessionAction::Send {
        message: prompt,
        images: Vec::new(),
        files: Vec::new(),
        client_id: format!("cli-{}", Uuid::new_v4()),
        mode: None,
    };

    if args.detach {
        send_action(&client, base_url, &session_id, &send_payload).await?;
        if args.json {
            writeln!(stdout, "{}", json!({ "sessionId": session_id.as_str() }))?;
        } else {
            writeln!(stdout, "{session_id}")?;
        }
        stdout.flush()?;
        return Ok(session_id);
    }

    // Subscribe to the session SSE stream BEFORE sending the prompt so no early deltas are missed.
    let sse_url = format!("{base_url}/api/sessions/{session_id}/events");
    let sse_resp = client
        .get(&sse_url)
        .header("accept", "text/event-stream")
        .send()
        .await
        .with_context(|| format!("failed to connect to SSE stream {sse_url}"))?;
    if !sse_resp.status().is_success() {
        return Err(format_api_error(sse_resp).await);
    }
    let mut sse = sse_resp.bytes_stream().eventsource();

    // Wait for the initial snapshot event so the daemon subscription is active before Send.
    let initial_snapshot: SessionSnapshot = loop {
        match sse.next().await {
            Some(Ok(ev)) if ev.event == "snapshot" => {
                break serde_json::from_str(&ev.data)
                    .context("failed to parse initial SSE snapshot")?;
            }
            Some(Ok(_)) => continue,
            Some(Err(err)) => bail!("SSE stream error before initial snapshot: {err}"),
            None => bail!("SSE stream closed before initial snapshot arrived"),
        }
    };

    send_action(&client, base_url, &session_id, &send_payload).await?;

    let post_snap = fetch_snapshot(&client, base_url, &session_id).await?;
    // Track `saw_running` strictly from SSE stream order so pre-turn meta updates
    // (e.g. provisional title emitted with status=idle before start_agent_turn)
    // never terminate the loop before TurnStarted/ContentDelta arrive.
    let expect_async_work = post_snap.is_streaming
        || matches!(post_snap.status, SessionStatus::Running)
        || post_snap.is_compacting
        || post_snap.last_seq > initial_snapshot.last_seq;
    let mut saw_running = false;
    let mut compacting = false;
    let mut printed_any_text = false;
    let mut last_char_was_newline = true;
    let mut last_stop_reason: Option<StopReason> = None;
    let mut last_error_message: Option<String> = None;
    let mut abort_sent = false;

    loop {
        let wait_timeout = if abort_sent {
            Some(ABORT_SHUTDOWN_GRACE)
        } else if !expect_async_work && !saw_running && !compacting {
            Some(SYNC_EVENT_DRAIN_TIMEOUT)
        } else {
            None
        };

        let next_item = tokio::select! {
            _ = wait_for_shutdown_signal() => {
                if abort_sent {
                    break;
                }
                abort_sent = true;
                let _ = send_action(&client, base_url, &session_id, &SessionAction::Abort { take_queue: false }).await;
                if !args.json {
                    eprintln!("\n[door] aborting turn...");
                }
                continue;
            }
            item = async {
                match wait_timeout {
                    Some(d) => tokio::time::timeout(d, sse.next()).await.ok().flatten(),
                    None => sse.next().await,
                }
            } => item,
        };

        let Some(item) = next_item else {
            break;
        };
        let ev = item.map_err(|err| anyhow::anyhow!("SSE stream error: {err}"))?;
        if ev.event != "session" {
            continue;
        }
        let event: SessionEvent = serde_json::from_str(&ev.data)
            .with_context(|| format!("failed to parse SSE session event: {}", ev.data))?;

        if args.json {
            writeln!(stdout, "{}", serde_json::to_string(&event)?)?;
            stdout.flush()?;
        }

        match &event.payload {
            SessionEventPayload::TurnStarted { .. } => {
                saw_running = true;
            }
            SessionEventPayload::ContentDelta {
                delta: StreamDelta::Text { text },
                ..
            } => {
                if !args.json && !text.is_empty() {
                    write!(stdout, "{text}")?;
                    stdout.flush()?;
                    printed_any_text = true;
                    last_char_was_newline = text.ends_with('\n');
                }
            }
            SessionEventPayload::TurnEnded {
                stop_reason,
                error_message,
                ..
            } => {
                last_stop_reason = Some(stop_reason.clone());
                last_error_message = error_message.clone();
                if !args.json
                    && *stop_reason == StopReason::Error
                    && let Some(msg) = error_message.as_deref().filter(|s| !s.is_empty())
                {
                    if printed_any_text && !last_char_was_newline {
                        writeln!(stdout)?;
                        stdout.flush()?;
                        last_char_was_newline = true;
                    }
                    eprintln!("[door] error: {msg}");
                }
            }
            SessionEventPayload::Notice { level, message } => {
                if !args.json {
                    eprintln!("[{level}] {message}");
                }
            }
            SessionEventPayload::CompactionState { active, error } => {
                compacting = *active;
                if !args.json
                    && let Some(err) = error.as_deref().filter(|s| !s.is_empty())
                {
                    eprintln!("[door] compaction error: {err}");
                }
                if !*active && !saw_running {
                    break;
                }
            }
            SessionEventPayload::SessionMetaUpdated {
                status,
                paused_for_restart,
                ..
            } => match status {
                SessionStatus::Running => saw_running = true,
                SessionStatus::Idle | SessionStatus::Stopped
                    if saw_running && !compacting && !*paused_for_restart =>
                {
                    break;
                }
                _ => {}
            },
            _ => {}
        }
    }

    if !args.json && printed_any_text && !last_char_was_newline {
        writeln!(stdout)?;
        stdout.flush()?;
    }

    if last_stop_reason == Some(StopReason::Error) {
        bail!(
            "{}",
            last_error_message.unwrap_or_else(|| "turn ended with error".to_string())
        );
    }

    Ok(session_id)
}

async fn format_api_error(resp: reqwest::Response) -> anyhow::Error {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if let Ok(parsed) = serde_json::from_str::<ErrorBody>(&body)
        && !parsed.error.trim().is_empty()
    {
        return anyhow::anyhow!("{}", parsed.error);
    }
    let detail = body.trim();
    if detail.is_empty() {
        anyhow::anyhow!("door server returned HTTP {status}")
    } else {
        anyhow::anyhow!("door server returned HTTP {status}: {detail}")
    }
}

async fn check_daemon_health(client: &reqwest::Client, base_url: &str) -> Result<()> {
    let url = format!("{base_url}/api/health");
    let resp = client.get(&url).timeout(HEALTH_TIMEOUT).send().await.map_err(|err| {
        if err.is_connect() || err.is_timeout() {
            anyhow::anyhow!(
                "door serve is not running at {base_url} (start door.service or run `door serve`)"
            )
        } else {
            anyhow::anyhow!("failed to reach door serve at {base_url}: {err}")
        }
    })?;
    if !resp.status().is_success() {
        return Err(format_api_error(resp).await);
    }
    Ok(())
}

async fn list_sessions(client: &reqwest::Client, base_url: &str) -> Result<Vec<SessionSummary>> {
    let url = format!("{base_url}/api/sessions");
    let resp = client
        .get(&url)
        .timeout(RPC_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("failed to list sessions from {url}"))?;
    if !resp.status().is_success() {
        return Err(format_api_error(resp).await);
    }
    let parsed: SessionsListBody = resp.json().await.context("invalid /api/sessions JSON")?;
    Ok(parsed.sessions)
}

async fn create_session(
    client: &reqwest::Client,
    base_url: &str,
    req: &CreateSessionRequest,
) -> Result<SessionSummary> {
    let url = format!("{base_url}/api/sessions");
    let resp = client
        .post(&url)
        .timeout(RPC_TIMEOUT)
        .json(req)
        .send()
        .await
        .with_context(|| format!("failed to create session via {url}"))?;
    if !resp.status().is_success() {
        return Err(format_api_error(resp).await);
    }
    let parsed: CreateSessionBody = resp
        .json()
        .await
        .context("invalid POST /api/sessions JSON")?;
    Ok(parsed.session)
}

async fn fetch_snapshot(
    client: &reqwest::Client,
    base_url: &str,
    session_id: &SessionId,
) -> Result<SessionSnapshot> {
    let url = format!("{base_url}/api/sessions/{session_id}/snapshot");
    let resp = client
        .get(&url)
        .timeout(RPC_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("failed to fetch snapshot from {url}"))?;
    if !resp.status().is_success() {
        return Err(format_api_error(resp).await);
    }
    resp.json().await.context("invalid session snapshot JSON")
}

async fn send_action(
    client: &reqwest::Client,
    base_url: &str,
    session_id: &SessionId,
    action: &SessionAction,
) -> Result<ActionAck> {
    let url = format!("{base_url}/api/sessions/{session_id}/action");
    let resp = client
        .post(&url)
        .timeout(RPC_TIMEOUT)
        .json(action)
        .send()
        .await
        .with_context(|| format!("failed to post action to {url}"))?;
    if !resp.status().is_success() {
        return Err(format_api_error(resp).await);
    }
    let ack: ActionAck = resp.json().await.context("invalid action ack JSON")?;
    if !ack.ok {
        bail!(
            "{}",
            ack.error.unwrap_or_else(|| "action rejected by door serve".to_string())
        );
    }
    Ok(ack)
}
