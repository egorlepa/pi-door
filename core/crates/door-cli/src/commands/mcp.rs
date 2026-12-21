use crate::cli::McpCommand;
use crate::commands::{format_table, open_store, truncate_cell, wait_for_shutdown_signal};
use crate::config;
use anyhow::{Result, bail};
use door_mcp::McpManager;
use door_proto::{DoorPaths, McpAction, McpServerConfig};
use door_runtime::StoreMcpPersistence;
use std::collections::HashMap;
use std::io::{self, Write};
use std::sync::Arc;

pub async fn run(paths: &DoorPaths, cmd: McpCommand) -> Result<()> {
    match cmd {
        McpCommand::List => run_list(paths).await,
        McpCommand::Login { server, port } => run_login(paths, &server, port).await,
        McpCommand::Logout { server } => run_logout(paths, &server).await,
    }
}

fn load_all_configured_mcps(paths: &DoorPaths) -> Result<HashMap<String, McpServerConfig>> {
    let mut configs = config::load_mcp_configs(&paths.mcp_file(), &paths.mcp_dir())?;
    let scopes = config::load_scopes_config(&paths.scopes_file())?;
    for (name, cfg) in config::load_scope_mcp_configs(&paths.config_dir, &scopes)? {
        configs.entry(name).or_insert(cfg);
    }
    Ok(configs)
}

async fn ensure_project_mcps(mcp: &McpManager, cwd: Option<&str>) {
    if let Some(cwd_str) = cwd
        && std::path::Path::new(cwd_str).join(".mcp.json").is_file()
    {
        let _ = mcp.ensure_project_servers(cwd_str).await;
    }
}

fn current_cwd() -> Option<String> {
    std::env::current_dir().ok().map(|p| p.display().to_string())
}

async fn run_list(paths: &DoorPaths) -> Result<()> {
    let configs = load_all_configured_mcps(paths)?;
    let store = open_store(paths)?;
    let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store)));

    if !configs.is_empty() {
        mcp.connect_global(configs).await;
    }

    let cwd = current_cwd();
    ensure_project_mcps(&mcp, cwd.as_deref()).await;

    let statuses = mcp.list_statuses(cwd.as_deref());
    mcp.shutdown_all().await;

    if statuses.is_empty() {
        println!("No MCP servers configured.");
        return Ok(());
    }

    let rows: Vec<Vec<String>> = statuses
        .into_iter()
        .map(|s| {
            vec![
                s.name,
                s.scope,
                s.transport,
                s.status,
                s.tool_count.to_string(),
                if s.oauth_required { "required" } else { "-" }.to_string(),
                s.error
                    .as_deref()
                    .map(|e| truncate_cell(e, 56))
                    .unwrap_or_else(|| "-".to_string()),
            ]
        })
        .collect();

    print!(
        "{}",
        format_table(
            &["NAME", "SCOPE", "TRANSPORT", "STATUS", "TOOLS", "OAUTH", "ERROR"],
            &rows
        )
    );
    Ok(())
}

async fn run_login(paths: &DoorPaths, server: &str, port_override: Option<u16>) -> Result<()> {
    let configs = load_all_configured_mcps(paths)?;
    let store = open_store(paths)?;
    let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store)));

    let cwd = current_cwd();
    let mut configured_port: Option<u16> = None;
    if let Some(cfg) = configs.get(server).cloned() {
        if let McpServerConfig::Http {
            oauth_redirect_port, ..
        } = &cfg
        {
            configured_port = *oauth_redirect_port;
        }
        mcp.connect_global(HashMap::from([(server.to_string(), cfg)])).await;
    } else {
        ensure_project_mcps(&mcp, cwd.as_deref()).await;
    }

    let redirect_port = port_override.or(configured_port).unwrap_or(0);
    let flow = match mcp
        .start_oauth_login_in_scope(server, redirect_port, cwd.as_deref())
        .await
    {
        Ok(flow) => flow,
        Err(err) => {
            mcp.shutdown_all().await;
            return Err(err.into());
        }
    };

    println!("Open this URL in your browser to authorize MCP server '{server}':\n");
    println!("  {}\n", flow.authorization_url());
    println!("Waiting for OAuth callback on {} ...", flow.redirect_uri());
    let _ = io::stdout().flush();

    let wait_result = tokio::select! {
        res = flow.wait_for_completion() => Some(res),
        _ = wait_for_shutdown_signal() => None,
    };

    mcp.shutdown_all().await;

    match wait_result {
        Some(Ok(())) => {
            println!(
                "Authenticated MCP server '{server}' and saved credentials to {}.",
                paths.db_path().display()
            );
            Ok(())
        }
        Some(Err(err)) => Err(err.into()),
        None => bail!("OAuth login cancelled"),
    }
}

async fn run_logout(paths: &DoorPaths, server: &str) -> Result<()> {
    let configs = load_all_configured_mcps(paths)?;
    let store = open_store(paths)?;
    let legacy_removed = store.delete_oauth_token(server)?;
    let mut scoped_removed = false;
    if let Some(cfg) = configs.get(server).cloned() {
        let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store)));
        mcp.connect_global(HashMap::from([(server.to_string(), cfg)])).await;
        if mcp.perform_action(server, McpAction::Logout, None).await.is_ok() {
            scoped_removed = true;
        }
        mcp.shutdown_all().await;
    }
    if legacy_removed || scoped_removed {
        println!("Removed stored OAuth credentials for MCP server '{server}'.");
    } else {
        println!("No stored OAuth credentials found for MCP server '{server}'.");
    }
    Ok(())
}
