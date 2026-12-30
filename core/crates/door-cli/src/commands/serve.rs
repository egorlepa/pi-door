use crate::cli::ServeArgs;
use crate::commands::{
    bootstrap_runtime, init_transport_and_discover, wait_for_shutdown_signal,
};
use crate::config;
use anyhow::{Context, Result};
use door_proto::DoorPaths;
use door_server::{DoorServerState, FederatedAgentBus, FederationManager};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

pub async fn run(paths: &DoorPaths, args: ServeArgs) -> Result<bool> {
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

    let server_cfg = loaded.config.server.clone();
    let ui_cfg = loaded.config.ui.clone();
    let fed_cfg = loaded.config.federation.clone();
    let transport = init_transport_and_discover(&mut loaded, args.no_discover).await;
    let bundle = bootstrap_runtime(paths, loaded, transport, args.no_mcp).await?;

    let federation = FederationManager::new(
        bundle.runtime.clone(),
        bundle.store.clone(),
        fed_cfg,
        Some(paths.config_dir.clone()),
    )
    .context("failed to initialize federation manager")?;
    if federation.is_enabled() {
        let fed_bus = FederatedAgentBus::new(bundle.runtime.local_agent_bus(), federation.clone());
        bundle.runtime.set_agent_bus(fed_bus);
    }

    if let Some(ref ui_dir) = server_cfg.ui_dist_dir {
        info!(ui_dir = %ui_dir.display(), "serving static UI bundle");
    } else {
        info!("no static UI bundle detected; serving fallback page");
    }

    let state = DoorServerState::with_federation(
        bundle.runtime.clone(),
        bundle.store,
        server_cfg,
        federation,
    )
    .context("failed to initialize door-server state")?
    .with_ui_config(ui_cfg);

    let cancel = CancellationToken::new();
    bundle.runtime.set_restart_cancel(cancel.clone());

    match bundle.runtime.resume_from_restart_checkpoint().await {
        Ok(0) => {}
        Ok(count) => info!(resumed = count, "resumed sessions from restart checkpoint"),
        Err(err) => warn!(error = %err, "failed to resume sessions from restart checkpoint"),
    }

    let signal_cancel = cancel.clone();
    let signal_task = tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        info!("shutdown signal received; stopping door server");
        signal_cancel.cancel();
    });

    let serve_result = door_server::serve(state, cancel.clone()).await;

    cancel.cancel();
    signal_task.abort();

    let restart_requested = bundle.runtime.should_restart_exit();
    bundle.runtime.shutdown().await;
    bundle.mcp.shutdown_all().await;

    if let Err(err) = serve_result {
        warn!(error = %err, "door-server exited with error");
        return Err(err.into());
    }

    if restart_requested {
        info!(
            exit_code = door_proto::RESTART_EXIT_CODE,
            "checkpoint saved; exiting for scheduled restart"
        );
    }

    Ok(restart_requested)
}
