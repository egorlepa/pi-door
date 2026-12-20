use crate::cli::ServeArgs;
use crate::commands::wait_for_shutdown_signal;
use crate::config;
use anyhow::{Context, Result};
use door_llm::HttpTransport;
use door_mcp::McpManager;
use door_proto::DoorPaths;
use door_runtime::{NodeRuntime, StoreMcpPersistence};
use door_server::DoorServerState;
use door_store::DoorStore;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(3);

pub async fn run(paths: &DoorPaths, args: ServeArgs) -> Result<()> {
    let mut loaded = config::load_all(paths)?;

    if let Some(host) = args.host {
        loaded.config.server.host = host;
    }
    if let Some(port) = args.port {
        loaded.config.server.port = port;
    }
    if let Some(lan_host) = args.lan_host {
        let trimmed = lan_host.trim().to_string();
        loaded.config.server.lan_host = (!trimmed.is_empty()).then_some(trimmed);
    }
    if let Some(tls_cert) = args.tls_cert {
        loaded.config.server.tls_cert = Some(tls_cert);
    }
    if let Some(tls_key) = args.tls_key {
        loaded.config.server.tls_key = Some(tls_key);
    }

    let cwd = std::env::current_dir().unwrap_or_default();
    let exe_path = std::env::current_exe().ok();
    loaded.config.server.ui_dist_dir = config::resolve_ui_dist_dir(
        args.ui_dir.as_deref(),
        loaded.config.server.ui_dist_dir.as_deref(),
        &cwd,
        exe_path.as_deref(),
    );

    let store = DoorStore::open(paths.db_path(), paths.blobs_dir())
        .with_context(|| format!("failed to open store at {}", paths.db_path().display()))?;

    let transport = Arc::new(HttpTransport::new());
    if !args.no_discover {
        loaded
            .catalog
            .discover_with_timeout(transport.client(), DISCOVERY_TIMEOUT)
            .await;
    }

    let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store.clone())));
    if !args.no_mcp && !loaded.mcp_servers.is_empty() {
        info!(count = loaded.mcp_servers.len(), "connecting global MCP servers");
        mcp.connect_global(loaded.mcp_servers).await;
    }

    let server_cfg = loaded.config.server.clone();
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

    if let Some(ref ui_dir) = server_cfg.ui_dist_dir {
        info!(ui_dir = %ui_dir.display(), "serving static UI bundle");
    } else {
        info!("no static UI bundle detected; serving fallback page");
    }

    let state = DoorServerState::new(runtime.clone(), store, server_cfg)
        .context("failed to initialize door-server state")?;

    let cancel = CancellationToken::new();
    let signal_cancel = cancel.clone();
    let signal_task = tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        info!("shutdown signal received; stopping door server");
        signal_cancel.cancel();
    });

    let serve_result = door_server::serve(state, cancel.clone()).await;

    cancel.cancel();
    signal_task.abort();

    runtime.shutdown().await;
    mcp.shutdown_all().await;

    if let Err(err) = serve_result {
        warn!(error = %err, "door-server exited with error");
        return Err(err.into());
    }

    Ok(())
}
