use crate::cli::RunArgs;
use crate::commands::{
    bootstrap_runtime, init_transport_and_discover, resolve_session, wait_for_shutdown_signal,
};
use crate::config;
use anyhow::{Context, Result, bail};
use door_llm::ModelCatalog;
use door_proto::{
    CreateSessionRequest, DoorConfig, DoorPaths, NodePort, SessionAction, SessionEventPayload,
    SessionLifecycle, SessionStatus, StopReason, StreamDelta,
};
use door_runtime::NodeRuntime;
use door_store::DoorStore;
use futures::StreamExt;
use std::io::{self, IsTerminal, Read, Write};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

const SYNC_EVENT_DRAIN_TIMEOUT: Duration = Duration::from_millis(75);
const ABORT_SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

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

pub async fn run(paths: &DoorPaths, args: RunArgs) -> Result<()> {
    let stdin = io::stdin();
    let prompt = resolve_prompt_text(args.prompt.as_deref(), stdin.is_terminal(), stdin.lock())?;

    let mut loaded = config::load_all(paths)?;
    let transport = init_transport_and_discover(&mut loaded, args.no_discover).await;
    let (resolved_provider, resolved_model) = resolve_model_selection(
        &loaded.catalog,
        &loaded.config,
        args.provider.as_deref(),
        args.model.as_deref(),
    );
    let bundle = bootstrap_runtime(paths, loaded, transport, args.no_mcp).await?;

    let result = run_turn(
        &bundle.runtime,
        &bundle.store,
        &args,
        prompt,
        resolved_provider,
        resolved_model,
    )
    .await;

    bundle.runtime.shutdown().await;
    bundle.mcp.shutdown_all().await;

    result
}

async fn run_turn(
    runtime: &Arc<NodeRuntime>,
    store: &DoorStore,
    args: &RunArgs,
    prompt: String,
    resolved_provider: String,
    resolved_model: String,
) -> Result<()> {
    let session_id = if let Some(ref raw_session) = args.session {
        let existing = resolve_session(store, raw_session)?;
        if existing.lifecycle == SessionLifecycle::Archived {
            bail!(
                "session {} is archived; reopen it before resuming",
                existing.id
            );
        }
        let sid = existing.id;
        if args.provider.is_some() || args.model.is_some() {
            runtime
                .send_action(
                    &sid,
                    SessionAction::SetModel {
                        provider: resolved_provider,
                        model_id: resolved_model,
                    },
                )
                .await?;
        }
        if let Some(ref thinking) = args.thinking {
            runtime
                .send_action(
                    &sid,
                    SessionAction::SetThinkingLevel {
                        level: thinking.clone(),
                    },
                )
                .await?;
        }
        sid
    } else {
        let cwd = match &args.cwd {
            Some(path) => {
                let expanded = door_tools::expand_home(&path.to_string_lossy());
                std::fs::canonicalize(&expanded)
                    .unwrap_or(expanded)
                    .display()
                    .to_string()
            }
            None => std::env::current_dir()
                .context("failed to determine current working directory")?
                .display()
                .to_string(),
        };

        runtime
            .create_session(CreateSessionRequest {
                cwd,
                title: None,
                provider: Some(resolved_provider),
                model_id: Some(resolved_model),
                thinking_level: args.thinking.clone(),
                initial_message: None,
                initial_images: Vec::new(),
            })
            .await?
            .id
    };

    let (_initial_snap, mut stream) = runtime.subscribe_session(&session_id, None).await?;

    runtime
        .send_action(
            &session_id,
            SessionAction::Send {
                message: prompt,
                images: Vec::new(),
                files: Vec::new(),
                client_id: format!("cli-{}", Uuid::new_v4()),
                mode: None,
            },
        )
        .await?;

    let post_snap = runtime.get_snapshot(&session_id).await?;
    let mut saw_running =
        post_snap.is_streaming || matches!(post_snap.status, SessionStatus::Running);
    let mut compacting = post_snap.is_compacting;
    let mut printed_any_text = false;
    let mut last_char_was_newline = true;
    let mut last_stop_reason: Option<StopReason> = None;
    let mut last_error_message: Option<String> = None;
    let mut abort_sent = false;
    let mut stdout = io::stdout();

    loop {
        let wait_timeout = if abort_sent {
            Some(ABORT_SHUTDOWN_GRACE)
        } else if !saw_running && !compacting {
            Some(SYNC_EVENT_DRAIN_TIMEOUT)
        } else {
            None
        };

        let next_event = tokio::select! {
            _ = wait_for_shutdown_signal() => {
                if abort_sent {
                    break;
                }
                abort_sent = true;
                let _ = runtime.send_action(&session_id, SessionAction::Abort).await;
                if !args.json {
                    eprintln!("\n[door] aborting turn...");
                }
                continue;
            }
            ev = async {
                match wait_timeout {
                    Some(d) => tokio::time::timeout(d, stream.next()).await.ok().flatten(),
                    None => stream.next().await,
                }
            } => ev,
        };

        let Some(event) = next_event else {
            break;
        };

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
            SessionEventPayload::SessionMetaUpdated { status, .. } => match status {
                SessionStatus::Running => saw_running = true,
                SessionStatus::Idle | SessionStatus::Stopped if saw_running && !compacting => {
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

    Ok(())
}
