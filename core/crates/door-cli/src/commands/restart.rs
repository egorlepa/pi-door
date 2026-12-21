use crate::cli::RestartArgs;
use crate::config;
use anyhow::{Context, Result, bail};
use door_proto::{DoorPaths, RestartStatus};
use serde_json::json;
use std::time::{Duration, Instant};

fn resolve_target_base_url(paths: &DoorPaths, args: &RestartArgs) -> Result<String> {
    let server_cfg = config::load_all(paths)
        .map(|l| l.config.server)
        .unwrap_or_default();
    let host = args
        .host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .unwrap_or(server_cfg.host.as_str());
    let port = args.port.unwrap_or(server_cfg.port);
    let formatted_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    Ok(format!("http://{formatted_host}:{port}"))
}

fn print_status(status: &RestartStatus) {
    let state = if status.ready {
        "ready (finalizing restart)"
    } else if status.draining {
        "draining (waiting for barrier)"
    } else {
        "idle"
    };
    println!(
        "pid={} state={} paused_sessions={} blockers={}",
        status.pid,
        state,
        status.paused_sessions,
        status.blockers.len()
    );
    let mut has_monitor = false;
    for b in &status.blockers {
        if b.reasons.iter().any(|r| r.starts_with("monitor:")) {
            has_monitor = true;
        }
        let title = if b.title.trim().is_empty() {
            "<untitled>"
        } else {
            b.title.trim()
        };
        println!("  - {} ({title}): {}", b.session_id, b.reasons.join(", "));
    }
    if has_monitor {
        println!(
            "note: monitor tasks do not exit on their own; pass --kill-bg to stop them or --cancel to abort drain."
        );
    }
}

async fn parse_status_response(resp: reqwest::Response) -> Result<RestartStatus> {
    let code = resp.status();
    let body = resp.text().await.context("failed to read response body")?;
    if !code.is_success() {
        bail!("server returned HTTP {code}: {body}");
    }
    serde_json::from_str::<RestartStatus>(&body)
        .with_context(|| format!("invalid restart status JSON: {body}"))
}

pub async fn run(paths: &DoorPaths, args: RestartArgs) -> Result<()> {
    let base_url = resolve_target_base_url(paths, &args)?;
    let url = format!("{base_url}/api/system/restart");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .context("failed to construct HTTP client")?;

    if args.status {
        let resp = client
            .get(&url)
            .send()
            .await
            .with_context(|| format!("failed to connect to {url}"))?;
        let status = parse_status_response(resp).await?;
        print_status(&status);
        return Ok(());
    }

    if args.cancel {
        let resp = client
            .delete(&url)
            .send()
            .await
            .with_context(|| format!("failed to connect to {url}"))?;
        let status = parse_status_response(resp).await?;
        println!("Scheduled restart cancelled.");
        print_status(&status);
        return Ok(());
    }

    let resp = client
        .post(&url)
        .json(&json!({ "killBg": args.kill_bg }))
        .send()
        .await
        .with_context(|| format!("failed to connect to {url}"))?;
    let initial = parse_status_response(resp).await?;
    println!("Restart scheduled.");
    print_status(&initial);

    if !args.wait {
        return Ok(());
    }

    let old_pid = initial.pid;
    let deadline = Instant::now() + Duration::from_secs(args.timeout.max(1));
    let mut last_report = Instant::now();

    loop {
        if Instant::now() >= deadline {
            bail!("timed out waiting for daemon restart after {}s", args.timeout);
        }
        tokio::time::sleep(Duration::from_millis(250)).await;

        let Ok(resp) = client.get(&url).send().await else {
            continue;
        };
        let Ok(cur) = parse_status_response(resp).await else {
            continue;
        };
        if cur.pid != old_pid {
            println!("Daemon restarted cleanly (old_pid={old_pid}, new_pid={}).", cur.pid);
            return Ok(());
        }
        if !cur.draining {
            println!("Scheduled restart was cancelled while waiting (pid={old_pid}).");
            return Ok(());
        }
        if last_report.elapsed() >= Duration::from_secs(5) {
            print_status(&cur);
            last_report = Instant::now();
        }
    }
}
