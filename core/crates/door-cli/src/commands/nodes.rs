use crate::cli::NodesArgs;
use crate::commands::{format_table, resolve_daemon_base_url};
use anyhow::{Context, Result, bail};
use door_proto::{DoorPaths, NodeInfo};
use serde::Deserialize;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodesResponse {
    nodes: Vec<NodeInfo>,
}

pub async fn run(paths: &DoorPaths, args: NodesArgs) -> Result<()> {
    let base_url = resolve_daemon_base_url(paths, args.host.as_deref(), args.port);
    let url = format!("{base_url}/api/nodes");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .context("failed to construct HTTP client")?;

    let resp = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("failed to connect to {url}"))?;
    let status = resp.status();
    let body = resp.text().await.context("failed to read response body")?;
    if !status.is_success() {
        bail!("server returned HTTP {status}: {body}");
    }

    if args.json {
        println!("{body}");
        return Ok(());
    }

    let parsed: NodesResponse = serde_json::from_str(&body)
        .with_context(|| format!("invalid /api/nodes JSON: {body}"))?;

    if parsed.nodes.is_empty() {
        println!("No nodes reported.");
        return Ok(());
    }

    let headers = ["NODE", "LABEL", "STATUS", "SPAWN", "ENDPOINT"];
    let mut rows = Vec::with_capacity(parsed.nodes.len());
    for node in parsed.nodes {
        let status_str = if node.local {
            "local"
        } else if node.online {
            "online"
        } else {
            "offline"
        };
        let spawn_str = if node.can_spawn { "yes" } else { "no" };
        let endpoint = if node.local {
            "-".to_string()
        } else if let Some(url) = node.active_url {
            url
        } else if let Some(err) = node.last_error {
            format!("({err})")
        } else {
            "-".to_string()
        };
        rows.push(vec![
            node.id.0,
            node.label,
            status_str.to_string(),
            spawn_str.to_string(),
            endpoint,
        ]);
    }

    print!("{}", format_table(&headers, &rows));
    Ok(())
}
