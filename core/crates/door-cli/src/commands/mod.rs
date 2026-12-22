pub mod export;
pub mod import_pi;
pub mod init;
pub mod mcp;
pub mod nodes;
pub mod restart;
pub mod run;
pub mod serve;
pub mod sessions;

use crate::config::LoadedConfig;
use anyhow::{Context, Result, bail};
use door_llm::HttpTransport;
use door_mcp::McpManager;
use door_proto::{DoorPaths, SessionId};
use door_runtime::{NodeRuntime, StoreMcpPersistence};
use door_store::{DoorStore, StoredSession};
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Duration;
use tracing::info;

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(3);

pub struct RuntimeBundle {
    pub store: DoorStore,
    pub mcp: McpManager,
    pub runtime: Arc<NodeRuntime>,
}

/// Resolves the local `door serve` HTTP base URL from CLI overrides or `config.toml`.
pub fn resolve_daemon_base_url(
    paths: &DoorPaths,
    host_override: Option<&str>,
    port_override: Option<u16>,
) -> String {
    let server_cfg = crate::config::load_all(paths)
        .map(|l| l.config.server)
        .unwrap_or_default();
    let host = host_override
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .unwrap_or(server_cfg.host.as_str());
    let port = port_override.unwrap_or(server_cfg.port);
    let formatted_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    format!("http://{formatted_host}:{port}")
}

/// Opens the SQLite session store and blob directory at `paths`.
pub fn open_store(paths: &DoorPaths) -> Result<DoorStore> {
    DoorStore::open(paths.db_path(), paths.blobs_dir())
        .with_context(|| format!("failed to open store at {}", paths.db_path().display()))
}

/// Creates the shared HTTP transport and runs model discovery unless disabled.
pub async fn init_transport_and_discover(
    loaded: &mut LoadedConfig,
    no_discover: bool,
) -> Arc<HttpTransport> {
    let transport = Arc::new(HttpTransport::new());
    if !no_discover {
        loaded
            .catalog
            .discover_with_timeout(transport.client(), DISCOVERY_TIMEOUT)
            .await;
    }
    transport
}

/// Opens the store, connects global MCP servers (unless disabled), and constructs `NodeRuntime`.
pub async fn bootstrap_runtime(
    paths: &DoorPaths,
    loaded: LoadedConfig,
    transport: Arc<HttpTransport>,
    no_mcp: bool,
) -> Result<RuntimeBundle> {
    let store = open_store(paths)?;
    let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store.clone())));
    if !no_mcp && !loaded.mcp_servers.is_empty() {
        info!(count = loaded.mcp_servers.len(), "connecting global MCP servers");
        mcp.connect_global(loaded.mcp_servers).await;
    }
    let runtime = NodeRuntime::new(
        loaded.config,
        paths.clone(),
        store.clone(),
        loaded.catalog,
        transport,
        mcp.clone(),
        loaded.ext_catalog,
        loaded.scopes,
    );
    Ok(RuntimeBundle {
        store,
        mcp,
        runtime,
    })
}

/// Waits for SIGINT or SIGTERM (Ctrl-C fallback on non-Unix platforms).
pub async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(mut sigint) = signal(SignalKind::interrupt()) else {
            let _ = tokio::signal::ctrl_c().await;
            return;
        };
        let Ok(mut sigterm) = signal(SignalKind::terminate()) else {
            let _ = sigint.recv().await;
            return;
        };
        tokio::select! {
            _ = sigint.recv() => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Resolves a session by exact ID or unique ID prefix.
pub fn resolve_session(store: &DoorStore, query: &str) -> Result<StoredSession> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        bail!("session ID cannot be empty");
    }

    if let Some(session) = store.get_session(&SessionId::from(trimmed))? {
        return Ok(session);
    }

    let matches: Vec<StoredSession> = store
        .list_sessions()?
        .into_iter()
        .filter(|s| s.id.as_str().starts_with(trimmed))
        .collect();

    match matches.len() {
        0 => bail!("session '{trimmed}' not found"),
        1 => Ok(matches.into_iter().next().expect("single match")),
        n => {
            let candidates: Vec<&str> = matches.iter().take(5).map(|s| s.id.as_str()).collect();
            bail!(
                "session prefix '{trimmed}' is ambiguous ({n} matches: {})",
                candidates.join(", ")
            );
        }
    }
}

/// Formats a Unix epoch timestamp in milliseconds as `YYYY-MM-DD HH:MM UTC`.
pub fn format_utc_millis(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .unwrap_or(chrono::DateTime::UNIX_EPOCH)
        .format("%Y-%m-%d %H:%M UTC")
        .to_string()
}

/// Collapses internal whitespace to single spaces and truncates to `max_chars` characters.
pub fn truncate_cell(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    if max_chars <= 3 {
        return collapsed.chars().take(max_chars).collect();
    }
    let mut out: String = collapsed.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

/// Formats a simple left-aligned table with single-space padding.
pub fn format_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let cols = headers.len();
    let mut widths: Vec<usize> = headers.iter().map(|h| h.chars().count()).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate().take(cols) {
            widths[i] = widths[i].max(cell.chars().count());
        }
    }

    let mut out = String::new();
    write_table_row(&mut out, headers.iter().copied(), &widths);
    for row in rows {
        write_table_row(&mut out, row.iter().map(String::as_str), &widths);
    }
    out
}

fn write_table_row<'a>(
    out: &mut String,
    cells: impl Iterator<Item = &'a str>,
    widths: &[usize],
) {
    let collected: Vec<&str> = cells.collect();
    for (idx, cell) in collected.iter().enumerate() {
        if idx > 0 {
            out.push_str("  ");
        }
        if idx + 1 < collected.len() {
            let width = widths.get(idx).copied().unwrap_or(0);
            let _ = write!(out, "{cell:<width$}");
        } else {
            out.push_str(cell);
        }
    }
    out.push('\n');
}
