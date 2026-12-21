use crate::client::{
    ConnectOutcome, McpConnection, connect_server, map_call_tool_result, map_raw_tools,
};
use crate::config::{
    load_project_mcp_json, normalize_project_path, oauth_credential_key, parse_mcp_tool_name,
    transport_label,
};
use crate::oauth::{OAuthLoginFlow, start_oauth_flow};
use crate::persistence::McpPersistence;
use dashmap::DashMap;
use door_proto::{
    DoorError, DoorResult, McpAction, McpServerConfig, McpServerStatus, ToolDefinition,
    ToolExposure, ToolOutput,
};
use rmcp::model::{CallToolRequestParams, ReadResourceRequestParams, ResourceContents};
use rmcp::service::{Peer, RoleClient};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, RwLock, Weak};
use tokio::sync::{Mutex, Notify, watch};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

/// Metadata for a resource exposed by a connected MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceInfo {
    pub server: String,
    pub uri: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

/// Metadata for a resource template exposed by a connected MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceTemplateInfo {
    pub server: String,
    pub uri_template: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

/// Content item returned when reading an MCP resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpResourceContent {
    Text {
        uri: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        text: String,
    },
    Blob {
        uri: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        blob: String,
    },
}

/// Result of reading a resource from an MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReadResourceOutput {
    pub server: String,
    pub uri: String,
    pub contents: Vec<McpResourceContent>,
}

struct ServerState {
    name: String,
    scope: String,
    project_cwd: Option<String>,
    config: McpServerConfig,
    status: String,
    error: Option<String>,
    oauth_required: bool,
    last_auth_challenge: Option<String>,
    tools: Vec<ToolDefinition>,
    connection: Option<Arc<McpConnection>>,
}

impl ServerState {
    fn new(
        name: String,
        scope: &str,
        project_cwd: Option<String>,
        config: McpServerConfig,
        initial_status: &str,
    ) -> Self {
        let oauth_required = matches!(config, McpServerConfig::Http { oauth: true, .. })
            && initial_status == "auth_required";
        Self {
            name,
            scope: scope.to_string(),
            project_cwd,
            config,
            status: initial_status.to_string(),
            error: None,
            oauth_required,
            last_auth_challenge: None,
            tools: Vec::new(),
            connection: None,
        }
    }

    fn to_status(&self) -> McpServerStatus {
        McpServerStatus {
            name: self.name.clone(),
            status: self.status.clone(),
            transport: transport_label(&self.config).to_string(),
            tool_count: self.tools.len(),
            oauth_required: self.oauth_required,
            error: self.error.clone(),
            scope: self.scope.clone(),
        }
    }

    fn oauth_credential_key(&self) -> Option<String> {
        match &self.config {
            McpServerConfig::Http { url, .. } => Some(oauth_credential_key(
                &self.scope,
                self.project_cwd.as_deref(),
                &self.name,
                url,
            )),
            McpServerConfig::Stdio { .. } => None,
        }
    }
}

struct ServerSlot {
    state: RwLock<ServerState>,
    lifecycle_lock: Mutex<()>,
    oauth_refresh_lock: Arc<Mutex<()>>,
}

impl ServerSlot {
    fn new(
        name: String,
        scope: &str,
        project_cwd: Option<String>,
        config: McpServerConfig,
        initial_status: &str,
    ) -> Self {
        Self {
            state: RwLock::new(ServerState::new(
                name,
                scope,
                project_cwd,
                config,
                initial_status,
            )),
            lifecycle_lock: Mutex::new(()),
            oauth_refresh_lock: Arc::new(Mutex::new(())),
        }
    }

    fn read_state(&self) -> std::sync::RwLockReadGuard<'_, ServerState> {
        self.state.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_state(&self) -> std::sync::RwLockWriteGuard<'_, ServerState> {
        self.state.write().unwrap_or_else(|e| e.into_inner())
    }
}

struct ScopeServerGroup {
    roots: RwLock<Vec<String>>,
    servers: DashMap<String, Arc<ServerSlot>>,
}

impl ScopeServerGroup {
    fn new(roots: Vec<String>) -> Self {
        Self {
            roots: RwLock::new(roots),
            servers: DashMap::new(),
        }
    }

    fn set_roots(&self, roots: Vec<String>) {
        *self.roots.write().unwrap_or_else(|e| e.into_inner()) = roots;
    }

    fn matches_cwd(&self, norm_cwd: &str) -> bool {
        if norm_cwd.is_empty() {
            return false;
        }
        let cwd_path = Path::new(norm_cwd);
        let guard = self.roots.read().unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .any(|root| !root.is_empty() && cwd_path.starts_with(Path::new(root)))
    }
}

#[derive(Clone, Copy)]
enum ReconcilePolicy {
    /// Always replace existing slots and reconnect (global config reload).
    ReplaceAll,
    /// Keep connected/connecting slots with identical config; re-probe `auth_required` only if a token now exists.
    KeepLiveAndProbeToken,
    /// Keep already connected slots untouched (trusted project servers).
    KeepConnected,
}

fn scope_sort_rank(scope: &str) -> u8 {
    match scope {
        "global" => 0,
        "scope" => 1,
        "project" => 2,
        _ => 3,
    }
}

fn login_key(project_cwd: Option<&str>, server_name: &str) -> String {
    match project_cwd {
        Some(pcwd) => format!("project:{pcwd}:{server_name}"),
        None => format!("global:{server_name}"),
    }
}

type SlotMap = DashMap<String, Arc<ServerSlot>>;

struct McpManagerInner {
    persistence: Arc<dyn McpPersistence>,
    global_servers: SlotMap,
    scope_servers: DashMap<String, Arc<ScopeServerGroup>>,
    project_servers: DashMap<String, Arc<SlotMap>>,
    active_logins: DashMap<String, CancellationToken>,
    changes_tx: watch::Sender<u64>,
}

/// Manages global, scope-configured, and trust-gated per-project MCP server connections.
///
/// Cloning [`McpManager`] is cheap (Arc-backed) and shares the same connection pool.
#[derive(Clone)]
pub struct McpManager {
    inner: Arc<McpManagerInner>,
}

impl McpManager {
    pub fn new(persistence: Arc<dyn McpPersistence>) -> Self {
        let (changes_tx, _) = watch::channel(0u64);
        Self {
            inner: Arc::new(McpManagerInner {
                persistence,
                global_servers: DashMap::new(),
                scope_servers: DashMap::new(),
                project_servers: DashMap::new(),
                active_logins: DashMap::new(),
                changes_tx,
            }),
        }
    }

    pub fn persistence(&self) -> &Arc<dyn McpPersistence> {
        &self.inner.persistence
    }

    /// Subscribes to MCP status and tool-list changes across all global, scope, and project servers.
    ///
    /// The returned `watch::Receiver<u64>` increments whenever any server connects, disconnects,
    /// fails, changes configuration, or updates its tool list (e.g. `notifications/tools/list_changed`).
    pub fn subscribe_changes(&self) -> watch::Receiver<u64> {
        self.inner.changes_tx.subscribe()
    }

    /// Returns whether a scope server group is currently registered for `scope_id`.
    pub fn has_scope(&self, scope_id: &str) -> bool {
        self.inner.scope_servers.contains_key(scope_id)
    }

    /// Removes and disconnects any scope server groups whose ID is not in `valid_scope_ids`.
    pub async fn retain_scopes(&self, valid_scope_ids: &HashSet<String>) {
        let stale: Vec<String> = self
            .inner
            .scope_servers
            .iter()
            .filter(|e| !valid_scope_ids.contains(e.key()))
            .map(|e| e.key().clone())
            .collect();
        for scope_id in stale {
            if let Some((_, old_group)) = self.inner.scope_servers.remove(&scope_id) {
                disconnect_map(&old_group.servers, "disconnected", &self.inner.changes_tx).await;
            }
        }
    }

    /// Connects all configured global MCP servers concurrently.
    /// Per-server failures are isolated into `McpServerStatus { status: "error", .. }`
    /// or `status: "auth_required"` rather than failing startup.
    pub async fn connect_global(&self, configs: HashMap<String, McpServerConfig>) {
        self.reconcile_slots(
            &self.inner.global_servers,
            "global",
            None,
            configs,
            ReconcilePolicy::ReplaceAll,
        )
        .await;
    }

    /// Ensures MCP servers configured via `scopes.toml` (`mcp_files`) for `scope_id`
    /// without disturbing `global_servers` or other scopes.
    ///
    /// Already connected or in-flight servers with unchanged config are kept as-is.
    /// Servers in `auth_required` are only re-probed when a stored OAuth token now exists.
    pub async fn ensure_scope_servers(
        &self,
        scope_id: &str,
        roots: Vec<String>,
        configs: HashMap<String, McpServerConfig>,
    ) {
        self.reconcile_scope_servers(
            scope_id,
            roots,
            configs,
            ReconcilePolicy::KeepLiveAndProbeToken,
        )
        .await;
    }

    /// Reloads MCP servers configured via `scopes.toml` (`mcp_files`) for `scope_id`,
    /// replacing and reconnecting all non-disabled servers in that scope.
    pub async fn reload_scope_servers(
        &self,
        scope_id: &str,
        roots: Vec<String>,
        configs: HashMap<String, McpServerConfig>,
    ) {
        self.reconcile_scope_servers(scope_id, roots, configs, ReconcilePolicy::ReplaceAll)
            .await;
    }

    async fn reconcile_scope_servers(
        &self,
        scope_id: &str,
        roots: Vec<String>,
        configs: HashMap<String, McpServerConfig>,
        policy: ReconcilePolicy,
    ) {
        let norm_roots: Vec<String> = roots
            .into_iter()
            .map(|r| normalize_project_path(&r))
            .filter(|r| !r.is_empty())
            .collect();

        if configs.is_empty() || norm_roots.is_empty() {
            if let Some((_, old_group)) = self.inner.scope_servers.remove(scope_id) {
                disconnect_map(&old_group.servers, "disconnected", &self.inner.changes_tx).await;
            }
            return;
        }

        let group = self
            .inner
            .scope_servers
            .entry(scope_id.to_string())
            .or_insert_with(|| Arc::new(ScopeServerGroup::new(norm_roots.clone())))
            .value()
            .clone();
        group.set_roots(norm_roots);

        self.reconcile_slots(&group.servers, "scope", None, configs, policy)
            .await;
    }

    /// Inspects `<cwd>/.mcp.json` and enforces `project_trust`.
    ///
    /// If `<cwd>/.mcp.json` exists and the project is NOT trusted, this method NEVER
    /// spawns or connects to any server and records each entry with `status: "untrusted"`.
    pub async fn ensure_project_servers(&self, cwd: &str) -> DoorResult<Vec<McpServerStatus>> {
        self.reconcile_project_servers(cwd, ReconcilePolicy::KeepConnected)
            .await
    }

    /// Reloads `<cwd>/.mcp.json`, enforcing `project_trust` and reconnecting all
    /// non-disabled servers when the project is trusted.
    pub async fn reload_project_servers(&self, cwd: &str) -> DoorResult<Vec<McpServerStatus>> {
        self.reconcile_project_servers(cwd, ReconcilePolicy::ReplaceAll)
            .await
    }

    async fn reconcile_project_servers(
        &self,
        cwd: &str,
        trusted_policy: ReconcilePolicy,
    ) -> DoorResult<Vec<McpServerStatus>> {
        let norm_cwd = normalize_project_path(cwd);
        let configs = match load_project_mcp_json(Path::new(&norm_cwd))? {
            Some(cfgs) if !cfgs.is_empty() => cfgs,
            _ => {
                if let Some((_, old_map)) = self.inner.project_servers.remove(&norm_cwd) {
                    disconnect_map(&old_map, "disconnected", &self.inner.changes_tx).await;
                }
                return Ok(Vec::new());
            }
        };

        let trusted = self.inner.persistence.is_project_trusted(&norm_cwd).await?;
        let project_map = self
            .inner
            .project_servers
            .entry(norm_cwd.clone())
            .or_insert_with(|| Arc::new(DashMap::new()))
            .value()
            .clone();

        if !trusted {
            remove_stale_slots(&project_map, &configs, &self.inner.changes_tx).await;
            for (name, cfg) in configs {
                let status = if cfg.is_disabled() {
                    "disabled"
                } else {
                    "untrusted"
                };
                if let Some(slot) = project_map.get(&name).map(|e| e.value().clone()) {
                    disconnect_slot(&slot, status, &self.inner.changes_tx).await;
                    let mut st = slot.write_state();
                    st.config = cfg;
                    st.status = status.to_string();
                    st.error = None;
                    st.oauth_required = false;
                } else {
                    project_map.insert(
                        name.clone(),
                        Arc::new(ServerSlot::new(
                            name,
                            "project",
                            Some(norm_cwd.clone()),
                            cfg,
                            status,
                        )),
                    );
                }
            }
            bump_changes(&self.inner.changes_tx);
        } else {
            self.reconcile_slots(
                &project_map,
                "project",
                Some(&norm_cwd),
                configs,
                trusted_policy,
            )
            .await;
        }

        let mut statuses: Vec<McpServerStatus> = project_map
            .iter()
            .map(|entry| entry.value().read_state().to_status())
            .collect();
        statuses.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(statuses)
    }

    async fn reconcile_slots(
        &self,
        map: &SlotMap,
        scope: &str,
        project_cwd: Option<&str>,
        configs: HashMap<String, McpServerConfig>,
        policy: ReconcilePolicy,
    ) {
        remove_stale_slots(map, &configs, &self.inner.changes_tx).await;

        let mut join_set = JoinSet::new();
        for (name, cfg) in configs {
            if cfg.is_disabled() {
                let slot = Arc::new(ServerSlot::new(
                    name.clone(),
                    scope,
                    project_cwd.map(str::to_string),
                    cfg,
                    "disabled",
                ));
                if let Some(old) = map.insert(name, slot) {
                    disconnect_slot(&old, "disabled", &self.inner.changes_tx).await;
                } else {
                    bump_changes(&self.inner.changes_tx);
                }
                continue;
            }

            let (slot, old_to_disconnect) = match policy {
                ReconcilePolicy::ReplaceAll => {
                    let slot = Arc::new(ServerSlot::new(
                        name.clone(),
                        scope,
                        project_cwd.map(str::to_string),
                        cfg,
                        "connecting",
                    ));
                    let old = map.insert(name, slot.clone());
                    (slot, old)
                }
                ReconcilePolicy::KeepLiveAndProbeToken | ReconcilePolicy::KeepConnected => {
                    let existing = map.get(&name).map(|e| e.value().clone());
                    if let Some(existing) = existing {
                        let (same_cfg, status, has_conn, oauth_key) = {
                            let st = existing.read_state();
                            (
                                st.config == cfg,
                                st.status.clone(),
                                st.connection.is_some(),
                                st.oauth_credential_key(),
                            )
                        };
                        let keep = match policy {
                            ReconcilePolicy::KeepConnected => {
                                same_cfg && status == "connected" && has_conn
                            }
                            ReconcilePolicy::KeepLiveAndProbeToken => {
                                if same_cfg
                                    && ((status == "connected" && has_conn)
                                        || status == "connecting")
                                {
                                    true
                                } else if same_cfg && status == "auth_required" {
                                    match oauth_key {
                                        Some(key) => self
                                            .inner
                                            .persistence
                                            .get_oauth_token(&key)
                                            .await
                                            .ok()
                                            .flatten()
                                            .is_none(),
                                        None => true,
                                    }
                                } else {
                                    false
                                }
                            }
                            ReconcilePolicy::ReplaceAll => false,
                        };
                        if keep {
                            continue;
                        }
                        {
                            let mut st = existing.write_state();
                            st.config = cfg;
                            st.status = "connecting".to_string();
                            st.error = None;
                        }
                        (existing, None)
                    } else {
                        let slot = Arc::new(ServerSlot::new(
                            name.clone(),
                            scope,
                            project_cwd.map(str::to_string),
                            cfg,
                            "connecting",
                        ));
                        map.insert(name, slot.clone());
                        (slot, None)
                    }
                }
            };

            let persistence = self.inner.persistence.clone();
            let changes_tx = self.inner.changes_tx.clone();
            join_set.spawn(async move {
                if let Some(old) = old_to_disconnect {
                    disconnect_slot(&old, "disconnected", &changes_tx).await;
                }
                connect_slot(slot, persistence, changes_tx).await;
            });
        }

        while join_set.join_next().await.is_some() {}
    }

    /// Returns statuses for all global servers plus matching scope and project servers for `cwd`.
    /// When the same server name exists in multiple layers, precedence is `project > scope > global`.
    pub fn list_statuses(&self, cwd: Option<&str>) -> Vec<McpServerStatus> {
        let mut statuses: Vec<McpServerStatus> = self
            .slots_for_cwd(cwd)
            .into_values()
            .map(|slot| slot.read_state().to_status())
            .collect();
        statuses.sort_by(|a, b| {
            scope_sort_rank(&a.scope)
                .cmp(&scope_sort_rank(&b.scope))
                .then_with(|| a.name.cmp(&b.name))
        });
        statuses
    }

    /// Starts an OAuth 2.1 browser authorization flow for the named HTTP MCP server.
    /// Returns the authorization URL and a callback future that exchanges the code
    /// and reconnects the server automatically.
    pub async fn start_oauth_login(
        &self,
        server_name: &str,
        redirect_port: u16,
    ) -> DoorResult<OAuthLoginFlow> {
        self.start_oauth_login_in_scope(server_name, redirect_port, None)
            .await
    }

    /// Scope-aware variant of [`Self::start_oauth_login`].
    pub async fn start_oauth_login_in_scope(
        &self,
        server_name: &str,
        redirect_port: u16,
        cwd: Option<&str>,
    ) -> DoorResult<OAuthLoginFlow> {
        self.start_oauth_login_inner(server_name, Some(redirect_port), cwd)
            .await
    }

    /// Starts an OAuth 2.1 login flow using the server's configured `oauth_redirect_port` (or ephemeral port).
    pub async fn start_oauth_login_for_server(
        &self,
        server_name: &str,
        cwd: Option<&str>,
    ) -> DoorResult<OAuthLoginFlow> {
        self.start_oauth_login_inner(server_name, None, cwd).await
    }

    async fn start_oauth_login_inner(
        &self,
        server_name: &str,
        override_port: Option<u16>,
        cwd: Option<&str>,
    ) -> DoorResult<OAuthLoginFlow> {
        let slot = self
            .find_server_slot(server_name, cwd)
            .ok_or_else(|| DoorError::NotFound(format!("MCP server '{server_name}'")))?;

        let (url, redirect_port, client_id, client_secret, challenge, scope, project_cwd) = {
            let st = slot.read_state();
            let (url, configured_port, client_id, client_secret) = match &st.config {
                McpServerConfig::Http {
                    url,
                    oauth_redirect_port,
                    oauth_client_id,
                    oauth_client_secret,
                    ..
                } => (
                    url.clone(),
                    oauth_redirect_port.unwrap_or(0),
                    oauth_client_id.clone(),
                    oauth_client_secret.clone(),
                ),
                McpServerConfig::Stdio { .. } => {
                    return Err(DoorError::InvalidArgument(format!(
                        "MCP server '{server_name}' uses stdio transport and does not support OAuth login"
                    )));
                }
            };
            (
                url,
                override_port.unwrap_or(configured_port),
                client_id,
                client_secret,
                st.last_auth_challenge.clone(),
                st.scope.clone(),
                st.project_cwd.clone(),
            )
        };

        if scope == "project"
            && let Some(ref pcwd) = project_cwd
            && !self.inner.persistence.is_project_trusted(pcwd).await?
        {
            return Err(DoorError::PermissionDenied(format!(
                "project '{pcwd}' is not trusted; trust the project before authenticating MCP server '{server_name}'"
            )));
        }

        let key = login_key(project_cwd.as_deref(), server_name);
        let cancel = CancellationToken::new();
        if let Some(prev) = self.inner.active_logins.insert(key.clone(), cancel.clone()) {
            prev.cancel();
        }

        let persistence = self.inner.persistence.clone();
        let refresh_lock = slot.oauth_refresh_lock.clone();
        let reconnect_slot = slot.clone();
        let reconnect_persistence = self.inner.persistence.clone();
        let reconnect_changes = self.inner.changes_tx.clone();
        let logins_map = self.inner.active_logins.clone();
        let cleanup_key = key;
        let credential_key = oauth_credential_key(&scope, project_cwd.as_deref(), server_name, &url);

        start_oauth_flow(
            server_name.to_string(),
            credential_key,
            url,
            redirect_port,
            client_id,
            client_secret,
            challenge,
            persistence,
            refresh_lock,
            cancel,
            move || async move {
                logins_map.remove(&cleanup_key);
                connect_slot(
                    reconnect_slot.clone(),
                    reconnect_persistence,
                    reconnect_changes,
                )
                .await;
                let st = reconnect_slot.read_state();
                if st.status == "connected" {
                    Ok(())
                } else {
                    Err(DoorError::Mcp {
                        server: st.name.clone(),
                        message: st
                            .error
                            .clone()
                            .unwrap_or_else(|| format!("server status after OAuth login: {}", st.status)),
                    })
                }
            },
        )
        .await
    }

    /// Cancels an active OAuth login listener for `server_name`, if one is running.
    pub fn cancel_oauth_login(&self, server_name: &str, cwd: Option<&str>) {
        if let Some(slot) = self.find_server_slot(server_name, cwd) {
            let project_cwd = slot.read_state().project_cwd.clone();
            let key = login_key(project_cwd.as_deref(), server_name);
            if let Some((_, token)) = self.inner.active_logins.remove(&key) {
                token.cancel();
            }
        }
    }

    /// Executes a user-initiated MCP lifecycle action (`Reconnect`, `Disconnect`, `Logout`, `Trust`, `Login`).
    /// For `Login`, spawns the callback listener in the background and returns `Ok(Some(authorization_url))`.
    pub async fn perform_action(
        &self,
        server_name: &str,
        action: McpAction,
        cwd: Option<&str>,
    ) -> DoorResult<Option<String>> {
        match action {
            McpAction::Trust => {
                let target_cwd = if let Some(c) = cwd {
                    normalize_project_path(c)
                } else if let Some(slot) = self.find_server_slot(server_name, None) {
                    slot.read_state()
                        .project_cwd
                        .clone()
                        .ok_or_else(|| {
                            DoorError::InvalidArgument(format!(
                                "MCP server '{server_name}' is global and does not require project trust"
                            ))
                        })?
                } else {
                    return Err(DoorError::InvalidArgument(
                        "cwd is required to trust a project MCP configuration".to_string(),
                    ));
                };

                self.inner
                    .persistence
                    .set_project_trusted(&target_cwd, true)
                    .await?;
                self.ensure_project_servers(&target_cwd).await?;
                Ok(None)
            }
            McpAction::Reconnect => {
                let slot = self.require_server_slot(server_name, cwd)?;
                let (is_project, project_cwd, is_disabled) = {
                    let st = slot.read_state();
                    (
                        st.scope == "project",
                        st.project_cwd.clone(),
                        st.config.is_disabled(),
                    )
                };

                if is_disabled {
                    return Err(DoorError::InvalidArgument(format!(
                        "MCP server '{server_name}' is disabled in config"
                    )));
                }
                if is_project
                    && let Some(ref pcwd) = project_cwd
                    && !self.inner.persistence.is_project_trusted(pcwd).await?
                {
                    return Err(DoorError::PermissionDenied(format!(
                        "project '{pcwd}' is not trusted; trust it before reconnecting '{server_name}'"
                    )));
                }

                disconnect_slot(&slot, "connecting", &self.inner.changes_tx).await;
                connect_slot(
                    slot,
                    self.inner.persistence.clone(),
                    self.inner.changes_tx.clone(),
                )
                .await;
                Ok(None)
            }
            McpAction::Disconnect => {
                let slot = self.require_server_slot(server_name, cwd)?;
                disconnect_slot(&slot, "disconnected", &self.inner.changes_tx).await;
                Ok(None)
            }
            McpAction::Logout => {
                let slot = self.require_server_slot(server_name, cwd)?;
                let (credential_key, is_oauth) = {
                    let st = slot.read_state();
                    (
                        st.oauth_credential_key(),
                        matches!(st.config, McpServerConfig::Http { oauth: true, .. }),
                    )
                };
                if let Some(key) = credential_key {
                    self.inner.persistence.delete_oauth_token(&key).await?;
                }
                let next_status = if is_oauth {
                    "auth_required"
                } else {
                    "disconnected"
                };
                disconnect_slot(&slot, next_status, &self.inner.changes_tx).await;
                if is_oauth {
                    slot.write_state().oauth_required = true;
                    bump_changes(&self.inner.changes_tx);
                }
                Ok(None)
            }
            McpAction::Login => {
                let flow = self.start_oauth_login_for_server(server_name, cwd).await?;
                let auth_url = flow.authorization_url.clone();
                let log_server = server_name.to_string();
                tokio::spawn(async move {
                    match flow.wait_for_completion().await {
                        Ok(()) => info!(server = %log_server, "MCP OAuth login completed"),
                        Err(DoorError::Aborted) => {
                            info!(server = %log_server, "MCP OAuth login cancelled");
                        }
                        Err(err) => {
                            warn!(server = %log_server, "MCP OAuth login failed: {err}");
                        }
                    }
                });
                Ok(Some(auth_url))
            }
        }
    }

    /// Computes active tool definitions and remaining deferred tool names for a session.
    ///
    /// Returns `(active_tool_defs, deferred_tool_names)` where every MCP tool name is
    /// normalized as `mcp__<server>__<tool>`.
    pub fn get_tools_for_session(
        &self,
        cwd: Option<&str>,
        loaded_deferred: &HashSet<String>,
    ) -> (Vec<ToolDefinition>, Vec<String>) {
        let mut active = Vec::new();
        let mut deferred = Vec::new();

        for tool in self.collect_connected_tools(cwd).into_values() {
            if tool.exposure == ToolExposure::Eager || loaded_deferred.contains(&tool.name) {
                active.push(tool);
            } else {
                deferred.push(tool.name);
            }
        }

        (active, deferred)
    }

    /// Exact-name lookup of an MCP tool definition across connected servers for `cwd`.
    pub fn lookup_tool_definition(&self, full_name: &str, cwd: Option<&str>) -> Option<ToolDefinition> {
        let (server_name, _) = parse_mcp_tool_name(full_name)?;
        let slot = self.find_server_slot(server_name, cwd)?;
        let st = slot.read_state();
        if st.status != "connected" {
            return None;
        }
        st.tools.iter().find(|t| t.name == full_name).cloned()
    }

    /// Executes an MCP tool by its normalized name `mcp__<server>__<tool>`.
    pub async fn call_tool(
        &self,
        full_name: &str,
        args: Value,
        cwd: Option<&str>,
        cancel: CancellationToken,
    ) -> DoorResult<ToolOutput> {
        if cancel.is_cancelled() {
            return Err(DoorError::Aborted);
        }

        let (server_name, tool_name) = parse_mcp_tool_name(full_name).ok_or_else(|| {
            DoorError::InvalidArgument(format!(
                "invalid MCP tool name '{full_name}': expected 'mcp__<server>__<tool>'"
            ))
        })?;

        let conn = self.connected_handle(server_name, cwd)?;
        let mut params = CallToolRequestParams::new(tool_name.to_string());
        match args {
            Value::Object(map) => {
                params = params.with_arguments(map);
            }
            Value::Null => {}
            other => {
                return Err(DoorError::InvalidArgument(format!(
                    "MCP tool arguments must be a JSON object, got {other}"
                )));
            }
        }

        let peer = conn.peer();
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(DoorError::Aborted),
            res = peer.call_tool(params) => res,
        }
        .map_err(|err| DoorError::Mcp {
            server: server_name.to_string(),
            message: format!("tools/call '{tool_name}' failed: {err}"),
        })?;

        Ok(map_call_tool_result(result))
    }

    /// Lists resources from a specific connected server or across all connected servers for `cwd`.
    pub async fn list_resources(
        &self,
        server_name: Option<&str>,
        cwd: Option<&str>,
    ) -> DoorResult<Vec<McpResourceInfo>> {
        self.list_from_targets(
            server_name,
            cwd,
            "resources/list",
            |conn| async move { conn.peer().list_all_resources().await },
            |server, res| McpResourceInfo {
                server,
                uri: res.uri,
                name: res.name,
                title: res.title,
                description: res.description,
                mime_type: res.mime_type,
                size: res.size,
            },
        )
        .await
    }

    /// Lists resource templates from a specific connected server or across all connected servers for `cwd`.
    pub async fn list_resource_templates(
        &self,
        server_name: Option<&str>,
        cwd: Option<&str>,
    ) -> DoorResult<Vec<McpResourceTemplateInfo>> {
        self.list_from_targets(
            server_name,
            cwd,
            "resources/templates/list",
            |conn| async move { conn.peer().list_all_resource_templates().await },
            |server, tpl| McpResourceTemplateInfo {
                server,
                uri_template: tpl.uri_template,
                name: tpl.name,
                title: tpl.title,
                description: tpl.description,
                mime_type: tpl.mime_type,
            },
        )
        .await
    }

    async fn list_from_targets<R, T, F, Fut, E>(
        &self,
        server_name: Option<&str>,
        cwd: Option<&str>,
        op_name: &str,
        fetch: F,
        map: impl Fn(String, R) -> T,
    ) -> DoorResult<Vec<T>>
    where
        F: Fn(Arc<McpConnection>) -> Fut,
        Fut: Future<Output = Result<Vec<R>, E>>,
        E: std::fmt::Display,
    {
        let targets = self.connected_targets(server_name, cwd)?;
        let mut results = Vec::new();

        for (name, conn) in targets {
            match fetch(conn).await {
                Ok(items) => {
                    results.extend(items.into_iter().map(|item| map(name.clone(), item)));
                }
                Err(err) => {
                    if server_name.is_some() {
                        return Err(DoorError::Mcp {
                            server: name,
                            message: format!("{op_name} failed: {err}"),
                        });
                    }
                    warn!(server = %name, "{op_name} failed: {err}");
                }
            }
        }

        Ok(results)
    }

    /// Reads a resource by URI from a connected MCP server.
    pub async fn read_resource(
        &self,
        server_name: &str,
        uri: &str,
        cwd: Option<&str>,
    ) -> DoorResult<McpReadResourceOutput> {
        let conn = self.connected_handle(server_name, cwd)?;
        let raw = conn
            .peer()
            .read_resource(ReadResourceRequestParams::new(uri.to_string()))
            .await
            .map_err(|err| DoorError::Mcp {
                server: server_name.to_string(),
                message: format!("resources/read '{uri}' failed: {err}"),
            })?;

        let contents = raw
            .contents
            .into_iter()
            .filter_map(|item| match item {
                ResourceContents::TextResourceContents {
                    uri,
                    mime_type,
                    text,
                    ..
                } => Some(McpResourceContent::Text {
                    uri,
                    mime_type,
                    text,
                }),
                ResourceContents::BlobResourceContents {
                    uri,
                    mime_type,
                    blob,
                    ..
                } => Some(McpResourceContent::Blob {
                    uri,
                    mime_type,
                    blob,
                }),
                _ => None,
            })
            .collect();

        Ok(McpReadResourceOutput {
            server: server_name.to_string(),
            uri: uri.to_string(),
            contents,
        })
    }

    /// Renders a compact `<mcp_servers>` prompt summary section for `cwd`.
    /// Returns an empty string if no MCP servers are configured in global or project scope.
    pub fn render_mcp_prompt_section(&self, cwd: Option<&str>) -> String {
        let statuses = self.list_statuses(cwd);
        if statuses.is_empty() {
            return String::new();
        }

        let mut lines = Vec::with_capacity(statuses.len() + 3);
        lines.push("<mcp_servers>".to_string());
        lines.push(
            "Configured MCP servers (use tool_search with exact deferred tool names to load schemas):"
                .to_string(),
        );
        for st in statuses {
            let mut line = format!(
                "- {} [scope={}, transport={}, status={}",
                st.name, st.scope, st.transport, st.status
            );
            if st.status == "connected" {
                line.push_str(&format!(", tools={}", st.tool_count));
            }
            if st.oauth_required {
                line.push_str(", oauth_required=true");
            }
            line.push(']');
            if let Some(err) = st.error {
                line.push_str(&format!(" - {err}"));
            }
            lines.push(line);
        }
        lines.push("</mcp_servers>".to_string());
        lines.join("\n")
    }

    /// Gracefully disconnects all global, scope, and project MCP server connections
    /// and cancels any pending OAuth callback listeners.
    pub async fn shutdown_all(&self) {
        let tokens: Vec<CancellationToken> = self
            .inner
            .active_logins
            .iter()
            .map(|e| e.value().clone())
            .collect();
        self.inner.active_logins.clear();
        for token in tokens {
            token.cancel();
        }

        let mut join_set = JoinSet::new();
        for slot in self.all_slots() {
            let changes_tx = self.inner.changes_tx.clone();
            join_set.spawn(async move {
                disconnect_slot(&slot, "disconnected", &changes_tx).await;
            });
        }
        while join_set.join_next().await.is_some() {}
    }

    /// Resolves effective slots for `cwd` with exact precedence `project > scope > global`.
    fn slots_for_cwd(&self, cwd: Option<&str>) -> BTreeMap<String, Arc<ServerSlot>> {
        let mut by_name = BTreeMap::new();
        for entry in self.inner.global_servers.iter() {
            by_name.insert(entry.key().clone(), entry.value().clone());
        }
        if let Some(raw_cwd) = cwd {
            let norm_cwd = normalize_project_path(raw_cwd);
            let mut matching_groups: Vec<(String, Arc<ScopeServerGroup>)> = self
                .inner
                .scope_servers
                .iter()
                .filter(|entry| entry.value().matches_cwd(&norm_cwd))
                .map(|entry| (entry.key().clone(), entry.value().clone()))
                .collect();
            matching_groups.sort_by(|a, b| a.0.cmp(&b.0));
            for (_, group) in matching_groups {
                for entry in group.servers.iter() {
                    by_name.insert(entry.key().clone(), entry.value().clone());
                }
            }
            if let Some(project_map) = self.inner.project_servers.get(&norm_cwd) {
                for entry in project_map.iter() {
                    by_name.insert(entry.key().clone(), entry.value().clone());
                }
            }
        }
        by_name
    }

    fn all_slots(&self) -> Vec<Arc<ServerSlot>> {
        let mut slots = Vec::new();
        slots.extend(self.inner.global_servers.iter().map(|e| e.value().clone()));
        for scope_entry in self.inner.scope_servers.iter() {
            slots.extend(scope_entry.value().servers.iter().map(|e| e.value().clone()));
        }
        for project_entry in self.inner.project_servers.iter() {
            slots.extend(project_entry.value().iter().map(|e| e.value().clone()));
        }
        slots
    }

    fn collect_connected_tools(&self, cwd: Option<&str>) -> BTreeMap<String, ToolDefinition> {
        let mut by_name = BTreeMap::new();
        for slot in self.slots_for_cwd(cwd).into_values() {
            let st = slot.read_state();
            if st.status == "connected" {
                for tool in &st.tools {
                    by_name.insert(tool.name.clone(), tool.clone());
                }
            }
        }
        by_name
    }

    fn find_server_slot(&self, server_name: &str, cwd: Option<&str>) -> Option<Arc<ServerSlot>> {
        if let Some(slot) = self.slots_for_cwd(cwd).remove(server_name) {
            return Some(slot);
        }
        if cwd.is_none() {
            return self
                .all_slots()
                .into_iter()
                .find(|slot| slot.read_state().name == server_name);
        }
        None
    }

    fn require_server_slot(&self, server_name: &str, cwd: Option<&str>) -> DoorResult<Arc<ServerSlot>> {
        self.find_server_slot(server_name, cwd)
            .ok_or_else(|| DoorError::NotFound(format!("MCP server '{server_name}'")))
    }

    fn connected_handle(
        &self,
        server_name: &str,
        cwd: Option<&str>,
    ) -> DoorResult<Arc<McpConnection>> {
        let slot = self.require_server_slot(server_name, cwd)?;
        let st = slot.read_state();
        if st.status == "untrusted" {
            return Err(DoorError::PermissionDenied(format!(
                "MCP server '{server_name}' is untrusted"
            )));
        }
        st.connection.clone().ok_or_else(|| DoorError::Mcp {
            server: server_name.to_string(),
            message: format!("MCP server '{server_name}' is not connected (status={})", st.status),
        })
    }

    fn connected_targets(
        &self,
        server_name: Option<&str>,
        cwd: Option<&str>,
    ) -> DoorResult<Vec<(String, Arc<McpConnection>)>> {
        if let Some(name) = server_name {
            let conn = self.connected_handle(name, cwd)?;
            return Ok(vec![(name.to_string(), conn)]);
        }

        let mut targets = Vec::new();
        for (name, slot) in self.slots_for_cwd(cwd) {
            let st = slot.read_state();
            if st.status == "connected"
                && let Some(conn) = &st.connection
            {
                targets.push((name, conn.clone()));
            }
        }
        Ok(targets)
    }

    /// Test-only helper to seed a synthetic connected server with tool definitions
    /// without spawning an external process.
    #[cfg(test)]
    pub(crate) fn insert_test_connected_server(
        &self,
        name: &str,
        scope: &str,
        project_cwd: Option<&str>,
        config: McpServerConfig,
        tools: Vec<ToolDefinition>,
    ) {
        let norm_cwd = project_cwd.map(normalize_project_path);
        let slot = Arc::new(ServerSlot::new(
            name.to_string(),
            scope,
            norm_cwd.clone(),
            config,
            "connected",
        ));
        slot.write_state().tools = tools;
        if scope == "project" {
            let cwd_key = norm_cwd.expect("project scope requires cwd");
            self.inner
                .project_servers
                .entry(cwd_key)
                .or_insert_with(|| Arc::new(DashMap::new()))
                .insert(name.to_string(), slot);
        } else {
            self.inner.global_servers.insert(name.to_string(), slot);
        }
        bump_changes(&self.inner.changes_tx);
    }
}

fn bump_changes(changes_tx: &watch::Sender<u64>) {
    changes_tx.send_modify(|rev| *rev = rev.wrapping_add(1));
}

async fn remove_stale_slots(
    map: &SlotMap,
    configs: &HashMap<String, McpServerConfig>,
    changes_tx: &watch::Sender<u64>,
) {
    let stale: Vec<String> = map
        .iter()
        .filter(|e| !configs.contains_key(e.key()))
        .map(|e| e.key().clone())
        .collect();
    for name in stale {
        if let Some((_, slot)) = map.remove(&name) {
            disconnect_slot(&slot, "disconnected", changes_tx).await;
        }
    }
}

async fn disconnect_map(map: &SlotMap, next_status: &str, changes_tx: &watch::Sender<u64>) {
    let slots: Vec<Arc<ServerSlot>> = map.iter().map(|e| e.value().clone()).collect();
    for slot in slots {
        disconnect_slot(&slot, next_status, changes_tx).await;
    }
}

async fn connect_slot(
    slot: Arc<ServerSlot>,
    persistence: Arc<dyn McpPersistence>,
    changes_tx: watch::Sender<u64>,
) {
    let _guard = slot.lifecycle_lock.lock().await;

    let (name, scope, config, project_cwd, prev_conn) = {
        let mut st = slot.write_state();
        st.status = "connecting".to_string();
        st.error = None;
        let prev = st.connection.take();
        (
            st.name.clone(),
            st.scope.clone(),
            st.config.clone(),
            st.project_cwd.clone(),
            prev,
        )
    };

    if let Some(conn) = prev_conn {
        conn.close().await;
    }

    let outcome = connect_server(
        &name,
        &scope,
        &config,
        project_cwd.as_deref(),
        persistence,
        slot.oauth_refresh_lock.clone(),
    )
    .await;

    let refresher = {
        let mut st = slot.write_state();
        match outcome {
            ConnectOutcome::Connected {
                connection,
                tools,
                tools_changed,
            } => {
                info!(server = %name, tools = tools.len(), "connected MCP server");
                st.status = "connected".to_string();
                st.error = None;
                st.oauth_required = false;
                st.last_auth_challenge = None;
                st.tools = tools;
                let conn_weak = Arc::downgrade(&connection);
                let peer = connection.peer();
                let cancel = connection.cancel_token();
                st.connection = Some(connection);
                Some((conn_weak, peer, cancel, tools_changed))
            }
            ConnectOutcome::AuthRequired { challenge, message } => {
                warn!(server = %name, "MCP server requires OAuth login: {message}");
                st.status = "auth_required".to_string();
                st.error = Some(message);
                st.oauth_required = true;
                st.last_auth_challenge = challenge;
                st.tools.clear();
                st.connection = None;
                None
            }
            ConnectOutcome::Error(message) => {
                warn!(server = %name, "MCP server connection failed: {message}");
                st.status = "error".to_string();
                st.error = Some(message);
                st.oauth_required = false;
                st.tools.clear();
                st.connection = None;
                None
            }
        }
    };

    bump_changes(&changes_tx);

    if let Some((conn_weak, peer, cancel, tools_changed)) = refresher {
        spawn_tools_refresher(
            Arc::downgrade(&slot),
            conn_weak,
            peer,
            cancel,
            tools_changed,
            changes_tx,
        );
    }
}

fn spawn_tools_refresher(
    slot: Weak<ServerSlot>,
    conn_ref: Weak<McpConnection>,
    peer: Peer<RoleClient>,
    cancel: CancellationToken,
    tools_changed: Arc<Notify>,
    changes_tx: watch::Sender<u64>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                _ = tools_changed.notified() => {}
            }
            if cancel.is_cancelled() {
                break;
            }
            let Some(slot_arc) = slot.upgrade() else {
                break;
            };
            let Some(conn_arc) = conn_ref.upgrade() else {
                break;
            };

            let (server_name, eager_tools) = {
                let st = slot_arc.read_state();
                if !st
                    .connection
                    .as_ref()
                    .is_some_and(|c| Arc::ptr_eq(c, &conn_arc))
                {
                    break;
                }
                (st.name.clone(), st.config.eager_tools().to_vec())
            };

            let raw_tools = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                res = peer.list_all_tools() => res,
            };

            match raw_tools {
                Ok(raw_tools) => {
                    let tools = map_raw_tools(&server_name, &raw_tools, &eager_tools);
                    let new_count = tools.len();
                    let updated = {
                        let mut st = slot_arc.write_state();
                        if st
                            .connection
                            .as_ref()
                            .is_some_and(|c| Arc::ptr_eq(c, &conn_arc))
                        {
                            st.tools = tools;
                            true
                        } else {
                            false
                        }
                    };
                    if updated {
                        info!(
                            server = %server_name,
                            tools = new_count,
                            "refreshed MCP server tools after notifications/tools/list_changed"
                        );
                        bump_changes(&changes_tx);
                    } else {
                        break;
                    }
                }
                Err(err) => {
                    warn!(
                        server = %server_name,
                        error = %err,
                        "failed to refresh MCP server tools after notifications/tools/list_changed"
                    );
                }
            }
        }
    });
}

async fn disconnect_slot(
    slot: &ServerSlot,
    next_status: &str,
    changes_tx: &watch::Sender<u64>,
) {
    let _guard = slot.lifecycle_lock.lock().await;
    let prev_conn = {
        let mut st = slot.write_state();
        st.status = next_status.to_string();
        st.error = None;
        st.tools.clear();
        st.connection.take()
    };
    if let Some(conn) = prev_conn {
        conn.close().await;
    }
    bump_changes(changes_tx);
}
