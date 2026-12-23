use crate::error::ApiError;
use async_trait::async_trait;
use axum::body::{Body, Bytes};
use axum::http::header::{
    ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY,
    CONTENT_TYPE, ETAG, IF_NONE_MATCH,
};
use axum::http::{HeaderMap, HeaderName, Method, StatusCode};
use axum::response::Response;
use chrono::Utc;
use door_proto::{
    AgentBus, AgentPeer, AgentSendMode, AgentSendRequest, AgentSendResult, AgentSpawnRequest,
    AgentSpawnResult, DeliveryStatus, DoorError, DoorResult, FederationConfig,
    FederationPeerConfig, MsgId, NodeId, NodeInfo, NodePort, RemoteAgentSendRequest,
    RemoteDeliverRequest, RemoteDeliverResponse, RemoteSpawnRequest, RemoteStopRequest,
    SessionAttention, SessionCommand, SessionId, SessionSummary, SubagentStatus, SubagentSummary,
    expand_home,
};
use door_store::DoorStore;
use eventsource_stream::Eventsource;
use futures::stream::{BoxStream, StreamExt};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, broadcast};
use tokio_stream::wrappers::BroadcastStream;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

pub const X_DOOR_FROM_NODE: &str = "x-door-from-node";
const LAST_EVENT_ID: &str = "last-event-id";
const X_ACCEL_BUFFERING: &str = "x-accel-buffering";

const PEER_RECONNECT_INITIAL: Duration = Duration::from_secs(2);
const PEER_RECONNECT_MAX: Duration = Duration::from_secs(5);
const PEER_SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const PEER_WAKEUP_GRACE: Duration = Duration::from_secs(5);
const OUTBOX_POLL_INTERVAL: Duration = Duration::from_secs(5);
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const SPOKE_NODES_CACHE_TTL: Duration = Duration::from_secs(15);
const CATALOG_BROADCAST_CAPACITY: usize = 128;

/// Request extension inserted by `/api/fed/*` auth middleware carrying the verified peer node ID.
#[derive(Debug, Clone)]
pub struct AuthenticatedPeer(pub NodeId);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSnapshotPayload {
    pub sessions: Vec<SessionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<NodeInfo>,
}

#[derive(Debug, Clone)]
struct PeerLiveState {
    online: bool,
    active_url: Option<String>,
    last_seen_at: Option<i64>,
    last_error: Option<String>,
    sessions: Vec<SessionSummary>,
    conn_cancel: CancellationToken,
}

struct PeerRuntime {
    id: NodeId,
    label: String,
    description: Option<String>,
    urls: Vec<String>,
    token: Option<String>,
    allow_spawn_from: Vec<String>,
    state: RwLock<PeerLiveState>,
    wakeup: Arc<Notify>,
}

impl PeerRuntime {
    fn snapshot_info(&self, caller_node: Option<&NodeId>) -> NodeInfo {
        let st = self.state.read().expect("peer state lock poisoned");
        let can_spawn = caller_node
            .map(|c| is_spawn_allowed(&self.allow_spawn_from, c))
            .unwrap_or(!self.allow_spawn_from.is_empty());
        NodeInfo {
            id: self.id.clone(),
            label: self.label.clone(),
            local: false,
            online: st.online,
            description: self.description.clone(),
            active_url: st.active_url.clone(),
            last_seen_at: st.last_seen_at,
            last_error: st.last_error.clone(),
            can_spawn,
        }
    }

    fn active_url(&self) -> Option<String> {
        let st = self.state.read().expect("peer state lock poisoned");
        if st.online {
            st.active_url.clone()
        } else {
            None
        }
    }

    fn active_connection(&self) -> Option<(String, CancellationToken)> {
        let st = self.state.read().expect("peer state lock poisoned");
        if st.online {
            st.active_url
                .clone()
                .map(|url| (url, st.conn_cancel.clone()))
        } else {
            None
        }
    }

    fn cached_sessions(&self) -> (bool, Vec<SessionSummary>) {
        let st = self.state.read().expect("peer state lock poisoned");
        (st.online, st.sessions.clone())
    }
}

struct SpokeNodesCache {
    fetched_at: Option<Instant>,
    nodes: Vec<NodeInfo>,
}

/// Manages direct HTTP/SSE federation between a hub node and its configured peers,
/// or spoke-side authentication, wakeup notifications, and hub forwarding.
pub struct FederationManager {
    local_node: Arc<dyn NodePort>,
    local_node_id: NodeId,
    local_label: String,
    local_description: Option<String>,
    store: DoorStore,
    config: FederationConfig,
    auth_token: Option<String>,
    hub_url: Option<String>,
    client: Client,
    peers: HashMap<NodeId, Arc<PeerRuntime>>,
    peer_order: Vec<NodeId>,
    local_sessions: RwLock<Vec<SessionSummary>>,
    merged_sessions: RwLock<Vec<SessionSummary>>,
    session_to_node: RwLock<HashMap<SessionId, NodeId>>,
    remote_subs_by_parent: RwLock<HashMap<SessionId, Vec<SubagentSummary>>>,
    catalog_tx: broadcast::Sender<CatalogSnapshotPayload>,
    spoke_nodes_cache: tokio::sync::Mutex<SpokeNodesCache>,
    config_dir: Option<PathBuf>,
    started: AtomicBool,
    shutdown_token: CancellationToken,
}

impl std::fmt::Debug for FederationManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FederationManager")
            .field("local_node_id", &self.local_node_id)
            .field("is_hub", &self.is_hub())
            .field("is_spoke", &self.is_spoke())
            .field("peers_count", &self.peers.len())
            .finish()
    }
}

impl FederationManager {
    /// Creates a passive standalone manager with zero background tasks or federation overhead.
    pub fn standalone(local_node: Arc<dyn NodePort>, store: DoorStore) -> Arc<Self> {
        Self::new(
            local_node,
            store,
            FederationConfig::default(),
            None,
        )
        .expect("default FederationConfig should never fail to initialize")
    }

    /// Creates a `FederationManager` from `FederationConfig`, resolving secrets and seeding
    /// cached peer session summaries from SQLite.
    pub fn new(
        local_node: Arc<dyn NodePort>,
        store: DoorStore,
        config: FederationConfig,
        config_dir: Option<PathBuf>,
    ) -> DoorResult<Arc<Self>> {
        let local_node_id = local_node.node_id().clone();
        let local_label = config
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(local_node_id.as_str())
            .to_string();
        let local_description = config
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let auth_token = resolve_secret(
            config.auth_token.as_deref(),
            config.auth_token_env.as_deref(),
            config.auth_token_cmd.as_deref(),
            "federation.auth_token",
        )?;

        let hub_url = config
            .hub_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|u| u.trim_end_matches('/').to_string());

        let client = build_fed_http_client(&config)?;

        let mut peer_ids: Vec<String> = config.peers.keys().cloned().collect();
        peer_ids.sort();

        let mut peers = HashMap::new();
        let mut peer_order = Vec::new();
        for raw_id in peer_ids {
            let trimmed_id = raw_id.trim();
            if trimmed_id.is_empty() || trimmed_id == local_node_id.as_str() {
                continue;
            }
            let peer_cfg = &config.peers[&raw_id];
            let peer_id = NodeId(trimmed_id.to_string());
            let token = resolve_secret(
                peer_cfg.token.as_deref(),
                peer_cfg.token_env.as_deref(),
                peer_cfg.token_cmd.as_deref(),
                &format!("federation.peers.{trimmed_id}.token"),
            )?;
            let cached = store
                .list_cached_peer_sessions(&peer_id)
                .unwrap_or_default();
            let runtime = build_peer_runtime(peer_id.clone(), peer_cfg, token, cached);
            peers.insert(peer_id.clone(), Arc::new(runtime));
            peer_order.push(peer_id);
        }

        let (catalog_tx, _) = broadcast::channel(CATALOG_BROADCAST_CAPACITY);

        let mgr = Arc::new(Self {
            local_node,
            local_node_id,
            local_label,
            local_description,
            store,
            config,
            auth_token,
            hub_url,
            client,
            peers,
            peer_order,
            local_sessions: RwLock::new(Vec::new()),
            merged_sessions: RwLock::new(Vec::new()),
            session_to_node: RwLock::new(HashMap::new()),
            remote_subs_by_parent: RwLock::new(HashMap::new()),
            catalog_tx,
            spoke_nodes_cache: tokio::sync::Mutex::new(SpokeNodesCache {
                fetched_at: None,
                nodes: Vec::new(),
            }),
            config_dir,
            started: AtomicBool::new(false),
            shutdown_token: CancellationToken::new(),
        });

        mgr.recompute_merged_catalog();
        Ok(mgr)
    }

    pub fn local_node_id(&self) -> &NodeId {
        &self.local_node_id
    }

    pub fn default_node_id(&self) -> NodeId {
        if let Some(raw) = self
            .config
            .default_node
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let candidate = NodeId(raw.to_string());
            if candidate == self.local_node_id || self.peers.contains_key(&candidate) {
                return candidate;
            }
        }
        self.local_node_id.clone()
    }

    /// Token cancelled when the server shuts down, allowing open SSE streams to close cleanly.
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown_token.clone()
    }

    pub fn is_hub(&self) -> bool {
        !self.peers.is_empty()
    }

    pub fn is_spoke(&self) -> bool {
        self.hub_url.is_some()
    }

    pub fn is_enabled(&self) -> bool {
        self.is_hub() || self.is_spoke()
    }

    pub fn require_auth_on_lan(&self) -> bool {
        self.auth_token.is_some() && self.config.effective_require_auth_on_lan()
    }

    pub fn allow_spawn_from(&self) -> &[String] {
        &self.config.allow_spawn_from
    }

    /// Verifies Bearer token on local/spoke endpoints against `federation.auth_token`.
    pub fn verify_local_bearer(&self, headers: &HeaderMap) -> bool {
        let Some(expected) = self.auth_token.as_deref() else {
            return false;
        };
        let Some(provided) = extract_bearer_token(headers) else {
            return false;
        };
        constant_time_eq(provided.as_bytes(), expected.as_bytes())
    }

    /// Verifies incoming spoke -> hub `/api/fed/*` request using `X-Door-From-Node` + peer token.
    pub fn verify_peer_request(&self, headers: &HeaderMap) -> Result<NodeId, ApiError> {
        let from_raw = headers
            .get(X_DOOR_FROM_NODE)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::unauthorized("missing X-Door-From-Node header")
            })?;
        let peer_id = NodeId(from_raw.to_string());
        let peer = self.peers.get(&peer_id).ok_or_else(|| {
            ApiError::forbidden(format!("unknown federation peer '{from_raw}'"))
        })?;
        let expected = peer.token.as_deref().ok_or_else(|| {
            ApiError::forbidden(format!("peer '{from_raw}' has no configured federation token"))
        })?;
        let provided = extract_bearer_token(headers)
            .ok_or_else(|| ApiError::unauthorized("missing Authorization Bearer token"))?;
        if !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
            return Err(ApiError::unauthorized("invalid federation Bearer token"));
        }
        Ok(peer_id)
    }

    /// Spawns background federation tasks (peer catalog watchers, local catalog watcher,
    /// durable outbox worker, and spoke startup wakeup). Returns immediately in standalone mode.
    pub fn start_background_tasks(self: &Arc<Self>, cancel: CancellationToken) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        // Always propagate server cancellation to `shutdown_token` so open SSE streams terminate cleanly.
        let shutdown_token = self.shutdown_token.clone();
        let cancel_watch = cancel.clone();
        tokio::spawn(async move {
            cancel_watch.cancelled().await;
            shutdown_token.cancel();
        });
        if !self.is_enabled() {
            return;
        }

        if self.is_hub() {
            // Watch local catalog changes so merged catalog updates whenever local sessions change.
            let mgr = Arc::clone(self);
            let local_cancel = cancel.clone();
            tokio::spawn(async move {
                mgr.run_local_catalog_watcher(local_cancel).await;
            });

            // Watch each peer's `/api/sessions/events` SSE stream.
            for peer_id in &self.peer_order {
                if let Some(peer) = self.peers.get(peer_id) {
                    let mgr = Arc::clone(self);
                    let peer = Arc::clone(peer);
                    let peer_cancel = cancel.clone();
                    tokio::spawn(async move {
                        mgr.run_peer_watcher(peer, peer_cancel).await;
                    });
                }
            }
        }

        if self.is_spoke() {
            let mgr = Arc::clone(self);
            let spoke_cancel = cancel.clone();
            tokio::spawn(async move {
                let woken = mgr.send_hub_wakeup().await;
                let _ = mgr.refresh_spoke_nodes_cache().await;
                if !woken {
                    // Retry wakeup once briefly in case hub was restarting at boot.
                    tokio::select! {
                        _ = spoke_cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                    }
                    let _ = mgr.send_hub_wakeup().await;
                }
            });
        }

        // Durable outbox flush loop (active on both hub and spoke).
        let mgr = Arc::clone(self);
        let outbox_cancel = cancel.clone();
        tokio::spawn(async move {
            mgr.run_outbox_worker(outbox_cancel).await;
        });
    }

    /// Returns all known nodes (local first, then configured peers sorted by ID).
    pub fn list_nodes(&self) -> Vec<NodeInfo> {
        self.list_nodes_for_caller(Some(&self.local_node_id))
    }

    /// Returns all known nodes with `can_spawn` computed from the perspective of `caller`.
    pub fn list_nodes_for_caller(&self, caller: Option<&NodeId>) -> Vec<NodeInfo> {
        let local_can_spawn = caller
            .map(|c| c == &self.local_node_id || is_spawn_allowed(&self.config.allow_spawn_from, c))
            .unwrap_or(!self.config.allow_spawn_from.is_empty());

        let mut out = Vec::with_capacity(1 + self.peer_order.len());
        out.push(NodeInfo {
            id: self.local_node_id.clone(),
            label: self.local_label.clone(),
            local: true,
            online: true,
            description: self.local_description.clone(),
            active_url: None,
            last_seen_at: Some(Utc::now().timestamp_millis()),
            last_error: None,
            can_spawn: local_can_spawn,
        });
        for id in &self.peer_order {
            if let Some(peer) = self.peers.get(id) {
                out.push(peer.snapshot_info(caller));
            }
        }
        if !self.config.node_order.is_empty() {
            let order = &self.config.node_order;
            out.sort_by_key(|n| {
                let explicit = order
                    .iter()
                    .position(|id| id.trim() == n.id.as_str())
                    .unwrap_or(usize::MAX);
                (explicit, !n.local, n.id.0.clone())
            });
        }
        out
    }

    /// Returns the current merged catalog of top-level sessions across local node + peers.
    pub async fn list_merged_sessions(&self) -> DoorResult<Vec<SessionSummary>> {
        if !self.is_hub() {
            return self.local_node.list_sessions().await;
        }
        let local = self.local_node.list_sessions().await?;
        {
            let mut guard = self.local_sessions.write().expect("local_sessions lock poisoned");
            *guard = local;
        }
        self.recompute_merged_catalog();
        Ok(self
            .merged_sessions
            .read()
            .expect("merged_sessions lock poisoned")
            .clone())
    }

    /// Subscribes to merged catalog snapshots (`sessions` + `nodes`).
    pub async fn subscribe_merged_catalog(
        self: &Arc<Self>,
    ) -> DoorResult<(CatalogSnapshotPayload, BoxStream<'static, CatalogSnapshotPayload>)> {
        if !self.is_hub() {
            let live = self.local_node.subscribe_catalog().await?;
            let sessions = self.local_node.list_sessions().await?;
            let nodes = self.list_nodes();
            let initial = CatalogSnapshotPayload {
                sessions,
                nodes: nodes.clone(),
            };
            let stream = live
                .map(move |sessions| CatalogSnapshotPayload {
                    sessions,
                    nodes: nodes.clone(),
                })
                .boxed();
            return Ok((initial, stream));
        }

        let rx = self.catalog_tx.subscribe();
        let sessions = self.list_merged_sessions().await?;
        let initial = CatalogSnapshotPayload {
            sessions,
            nodes: self.list_nodes(),
        };
        let stream = BroadcastStream::new(rx)
            .filter_map(|item| async move { item.ok() })
            .boxed();
        Ok((initial, stream))
    }

    /// Subscribes to merged `Vec<SessionSummary>` for the Web Push attention watcher.
    pub async fn subscribe_merged_sessions_only(
        self: &Arc<Self>,
    ) -> DoorResult<BoxStream<'static, Vec<SessionSummary>>> {
        let (_, stream) = self.subscribe_merged_catalog().await?;
        Ok(stream.map(|snap| snap.sessions).boxed())
    }

    /// Immediately records a known session -> node mapping (prevents race right after remote create/spawn).
    pub fn register_session_route(&self, session_id: SessionId, node_id: NodeId) {
        if let Ok(mut map) = self.session_to_node.write() {
            map.insert(session_id, node_id);
        }
    }

    /// Returns the remote peer owning `session_id`, or `None` if it belongs to the local node / unknown.
    pub fn resolve_session_peer(&self, session_id: &SessionId) -> Option<NodeId> {
        if !self.is_hub() {
            return None;
        }
        let map = self.session_to_node.read().ok()?;
        let node_id = map.get(session_id)?;
        if node_id == &self.local_node_id {
            None
        } else {
            Some(node_id.clone())
        }
    }

    /// Resolves an optional `?node=` query parameter (or `CreateSessionRequest.node_id`):
    /// - `None` or local node -> `Ok(None)` (handle locally)
    /// - configured remote peer -> `Ok(Some(peer_id))`
    /// - unknown node ID -> `Err(NotFound)`
    pub fn resolve_target_node(&self, requested: Option<&str>) -> Result<Option<NodeId>, ApiError> {
        let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if raw == self.local_node_id.as_str() {
            return Ok(None);
        }
        let id = NodeId(raw.to_string());
        if self.peers.contains_key(&id) {
            Ok(Some(id))
        } else {
            Err(ApiError::from(DoorError::NotFound(format!(
                "unknown node '{raw}'"
            ))))
        }
    }

    /// Enriches a `SessionSnapshot` with any cross-node subagents owned by `parent_session_id`.
    pub fn attach_remote_subagents_to_snapshot(&self, snapshot: &mut door_proto::SessionSnapshot) {
        if !self.is_hub() {
            return;
        }
        let Ok(map) = self.remote_subs_by_parent.read() else {
            return;
        };
        let Some(remote_subs) = map.get(&snapshot.meta.id) else {
            return;
        };
        let existing: HashSet<SessionId> = snapshot.subagents.iter().map(|s| s.id.clone()).collect();
        for sub in remote_subs {
            if !existing.contains(&sub.id) {
                snapshot.subagents.push(sub.clone());
            }
        }
    }

    /// Signals a peer watcher to reconnect immediately (called by `POST /api/fed/wakeup`).
    pub fn trigger_peer_wakeup(&self, peer_id: &NodeId) {
        if let Some(peer) = self.peers.get(peer_id) {
            peer.wakeup.notify_one();
        }
    }

    /// Streams an HTTP/SSE request to a remote peer and returns the proxied Axum response.
    pub async fn proxy_http(
        &self,
        peer_id: &NodeId,
        method: Method,
        path_and_query: &str,
        req_headers: &HeaderMap,
        body: Bytes,
    ) -> Result<Response, ApiError> {
        let peer = self.peers.get(peer_id).ok_or_else(|| {
            ApiError::from(DoorError::NotFound(format!("unknown node '{peer_id}'")))
        })?;
        let (base_url, peer_cancel) = peer.active_connection().ok_or_else(|| {
            ApiError::service_unavailable(format!("Node '{}' is offline", peer.label))
        })?;
        let full_url = format!("{base_url}{path_and_query}");

        let mut req_builder = self
            .client
            .request(method, &full_url)
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());

        if let Some(ref token) = peer.token {
            req_builder = req_builder.bearer_auth(token);
        }
        for name in [
            ACCEPT,
            CONTENT_TYPE,
            IF_NONE_MATCH,
            HeaderName::from_static(LAST_EVENT_ID),
        ] {
            if let Some(val) = req_headers.get(&name) {
                req_builder = req_builder.header(name, val.clone());
            }
        }
        if !body.is_empty() {
            req_builder = req_builder.body(body);
        }

        let upstream = req_builder.send().await.map_err(|err| {
            warn!(peer = %peer_id, url = %full_url, error = %err, "peer proxy request failed");
            ApiError::bad_gateway(format!("Failed to reach node '{}': {err}", peer.label))
        })?;

        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        let mut resp_headers = HeaderMap::new();
        for name in [
            CONTENT_TYPE,
            CONTENT_DISPOSITION,
            CONTENT_SECURITY_POLICY,
            CACHE_CONTROL,
            ETAG,
            HeaderName::from_static(X_ACCEL_BUFFERING),
        ] {
            if let Some(val) = upstream.headers().get(&name) {
                resp_headers.insert(name, val.clone());
            }
        }

        let is_sse = resp_headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/event-stream"));
        let body_stream = if is_sse {
            let shutdown = self.shutdown_token.clone();
            let stop = async move {
                tokio::select! {
                    _ = shutdown.cancelled() => {}
                    _ = peer_cancel.cancelled() => {}
                }
            };
            Body::from_stream(upstream.bytes_stream().take_until(stop))
        } else {
            Body::from_stream(upstream.bytes_stream())
        };
        let mut resp = Response::new(body_stream);
        *resp.status_mut() = status;
        *resp.headers_mut() = resp_headers;
        Ok(resp)
    }

    /// Proxies `POST /api/sessions` to a remote peer, registers its route immediately,
    /// and returns `(StatusCode::CREATED, Json)`.
    pub async fn proxy_create_session(
        &self,
        peer_id: &NodeId,
        mut req: door_proto::CreateSessionRequest,
    ) -> Result<(StatusCode, axum::Json<serde_json::Value>), ApiError> {
        let peer = self.peers.get(peer_id).ok_or_else(|| {
            ApiError::from(DoorError::NotFound(format!("unknown node '{peer_id}'")))
        })?;
        let base_url = peer.active_url().ok_or_else(|| {
            ApiError::service_unavailable(format!("Node '{}' is offline", peer.label))
        })?;
        req.node_id = None;
        let url = format!("{base_url}/api/sessions");
        let mut builder = self
            .client
            .post(&url)
            .timeout(RPC_TIMEOUT)
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str())
            .json(&req);
        if let Some(ref token) = peer.token {
            builder = builder.bearer_auth(token);
        }

        let upstream = builder.send().await.map_err(|err| {
            ApiError::bad_gateway(format!("Failed to reach node '{}': {err}", peer.label))
        })?;
        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        let text = upstream.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(parse_upstream_api_error(status, &text, &peer.label));
        }

        let val: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| ApiError::bad_gateway(format!("invalid JSON from node '{}': {e}", peer.label)))?;
        if let Some(session_val) = val.get("session")
            && let Ok(summary) = serde_json::from_value::<SessionSummary>(session_val.clone())
        {
            self.register_session_route(summary.id, peer_id.clone());
        }
        Ok((status, axum::Json(val)))
    }

    /// Fetches a snapshot from a remote peer and attaches any cross-node subagents.
    pub async fn proxy_get_snapshot(
        &self,
        peer_id: &NodeId,
        session_id: &SessionId,
    ) -> Result<door_proto::SessionSnapshot, ApiError> {
        let peer = self.peers.get(peer_id).ok_or_else(|| {
            ApiError::from(DoorError::NotFound(format!("unknown node '{peer_id}'")))
        })?;
        let base_url = peer.active_url().ok_or_else(|| {
            ApiError::service_unavailable(format!("Node '{}' is offline", peer.label))
        })?;
        let url = format!("{base_url}/api/sessions/{}/snapshot", session_id.as_str());
        let mut builder = self
            .client
            .get(&url)
            .timeout(RPC_TIMEOUT)
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());
        if let Some(ref token) = peer.token {
            builder = builder.bearer_auth(token);
        }
        let upstream = builder.send().await.map_err(|err| {
            ApiError::bad_gateway(format!("Failed to reach node '{}': {err}", peer.label))
        })?;
        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        let text = upstream.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(parse_upstream_api_error(status, &text, &peer.label));
        }
        let mut snapshot: door_proto::SessionSnapshot = serde_json::from_str(&text)
            .map_err(|e| ApiError::bad_gateway(format!("invalid snapshot JSON from '{}': {e}", peer.label)))?;
        self.attach_remote_subagents_to_snapshot(&mut snapshot);
        Ok(snapshot)
    }

    /// Fetches a content-addressed blob from a remote peer (preferring `preferred_node` if given),
    /// verifies its SHA-256 digest, and caches it into the local `DoorStore`.
    pub async fn fetch_and_cache_remote_blob(
        &self,
        hash: &door_proto::BlobHash,
        preferred_node: Option<&NodeId>,
    ) -> Option<(Vec<u8>, String)> {
        if !self.is_hub() {
            return None;
        }
        let mut candidates: Vec<Arc<PeerRuntime>> = Vec::new();
        if let Some(pref) = preferred_node
            && let Some(peer) = self.peers.get(pref)
        {
            candidates.push(Arc::clone(peer));
        }
        for id in &self.peer_order {
            if preferred_node == Some(id) {
                continue;
            }
            if let Some(peer) = self.peers.get(id) {
                candidates.push(Arc::clone(peer));
            }
        }

        for peer in candidates {
            let Some(base_url) = peer.active_url() else {
                continue;
            };
            let url = format!("{base_url}/api/blobs/{}", hash.as_str());
            let mut builder = self
                .client
                .get(&url)
                .timeout(RPC_TIMEOUT)
                .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());
            if let Some(ref token) = peer.token {
                builder = builder.bearer_auth(token);
            }
            let Ok(resp) = builder.send().await else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            let mime = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            let Ok(bytes) = resp.bytes().await else {
                continue;
            };
            let actual_hash = hex::encode(Sha256::digest(&bytes));
            if !actual_hash.eq_ignore_ascii_case(hash.as_str()) {
                warn!(
                    peer = %peer.id,
                    expected = %hash,
                    actual = %actual_hash,
                    "discarded remote blob with mismatched SHA-256"
                );
                continue;
            }
            let data = bytes.to_vec();
            let _ = self
                .store
                .put_blob_async(peer.id.clone(), data.clone(), mime.clone())
                .await;
            return Some((data, mime));
        }

        None
    }

    // --- Hub-side agent federation handlers (called by `/api/fed/agent/*` and `FederatedAgentBus`) ---

    pub async fn hub_spawn_subagent(
        &self,
        caller_node: &NodeId,
        mut req: RemoteSpawnRequest,
    ) -> DoorResult<AgentSpawnResult> {
        req.parent_node_id = caller_node.clone();
        if req.target_node_id == self.local_node_id {
            if caller_node != &self.local_node_id
                && !is_spawn_allowed(&self.config.allow_spawn_from, caller_node)
            {
                return Err(DoorError::PermissionDenied(format!(
                    "node '{}' is not allowed to spawn subagents on '{}'",
                    caller_node, self.local_node_id
                )));
            }
            return self.local_node.remote_spawn_subagent(req).await;
        }

        let peer = self.peers.get(&req.target_node_id).ok_or_else(|| {
            DoorError::NotFound(format!("unknown target node '{}'", req.target_node_id))
        })?;
        if !is_spawn_allowed(&peer.allow_spawn_from, caller_node) {
            return Err(DoorError::PermissionDenied(format!(
                "node '{}' is not allowed to spawn subagents on '{}'",
                caller_node, peer.id
            )));
        }
        let base_url = peer.active_url().ok_or_else(|| {
            DoorError::Internal(format!("target node '{}' is currently offline", peer.label))
        })?;
        let url = format!("{base_url}/api/internal/agent/spawn");
        let res: AgentSpawnResult = self
            .post_peer_json(peer, &url, caller_node, &req)
            .await?;
        self.register_session_route(res.session_id.clone(), res.node_id.clone());
        Ok(res)
    }

    pub async fn hub_deliver_command(
        &self,
        req: RemoteDeliverRequest,
    ) -> DoorResult<RemoteDeliverResponse> {
        if req.target_node_id == self.local_node_id {
            let revived = self
                .local_node
                .remote_deliver_command(&req.target_session_id, req.command)
                .await?;
            return Ok(RemoteDeliverResponse {
                ok: true,
                queued: false,
                revived,
            });
        }

        let msg_id = command_msg_id(&req.command).unwrap_or_default();
        let (queued, revived) = self
            .deliver_to_peer_or_outbox(&req.target_node_id, &req.target_session_id, msg_id, req.command)
            .await?;
        Ok(RemoteDeliverResponse {
            ok: true,
            queued,
            revived,
        })
    }

    pub async fn hub_agent_send(
        &self,
        req: RemoteAgentSendRequest,
    ) -> DoorResult<AgentSendResult> {
        let to_clean = req.to.trim();
        if to_clean.is_empty() {
            return Err(DoorError::InvalidArgument(
                "target 'to' cannot be empty".to_string(),
            ));
        }

        let (target_session_id, target_node_id) = self
            .resolve_agent_target(&req.from_session_id, to_clean)
            .ok_or_else(|| {
                DoorError::NotFound(format!("remote agent/session '{to_clean}' not found"))
            })?;

        let cmd = SessionCommand::DeliverAgentMessage {
            msg_id: req.msg_id,
            from_session_id: req.from_session_id,
            from_ref: req.from_ref,
            from_name: req.from_name,
            from_role: req.from_role,
            from_cwd: req.from_cwd,
            content: req.message,
            mode: req.mode,
        };

        let resp = self
            .hub_deliver_command(RemoteDeliverRequest {
                target_node_id,
                target_session_id: target_session_id.clone(),
                command: cmd,
            })
            .await?;

        Ok(AgentSendResult {
            to: req.to,
            target_session_id,
            delivered: if resp.queued {
                DeliveryStatus::Queued
            } else {
                DeliveryStatus::Triggered
            },
            mode: req.mode,
            revived: resp.revived,
        })
    }

    pub async fn hub_list_subagents(&self, caller_session_id: &SessionId) -> DoorResult<Vec<AgentPeer>> {
        let mut out = self
            .local_node
            .remote_list_subagents(caller_session_id)
            .await
            .unwrap_or_default();

        if let Ok(map) = self.remote_subs_by_parent.read()
            && let Some(subs) = map.get(caller_session_id)
        {
            let existing: HashSet<SessionId> = out.iter().map(|p| p.session_id.clone()).collect();
            for sub in subs {
                if existing.contains(&sub.id) {
                    continue;
                }
                let status = match sub.status {
                    SubagentStatus::Starting | SubagentStatus::Running => "running",
                    SubagentStatus::Idle => "idle",
                    SubagentStatus::Stopped => "stopped",
                };
                out.push(AgentPeer {
                    session_id: sub.id.clone(),
                    node_id: sub.node_id.clone(),
                    r#ref: sub.r#ref.clone(),
                    status: status.to_string(),
                    title: Some(sub.name.clone()),
                    cwd: sub.cwd.clone().unwrap_or_default(),
                });
            }
        }

        Ok(out)
    }

    pub async fn hub_stop_subagents(
        &self,
        caller_node: &NodeId,
        req: RemoteStopRequest,
    ) -> DoorResult<Vec<String>> {
        let mut stopped = self
            .local_node
            .remote_stop_subagents(&req.parent_session_id, req.target.as_deref())
            .await
            .unwrap_or_default();

        // Forward to any online peers (other than caller_node) that might host children.
        for peer_id in &self.peer_order {
            if peer_id == caller_node {
                continue;
            }
            let Some(peer) = self.peers.get(peer_id) else {
                continue;
            };
            let Some(base_url) = peer.active_url() else {
                continue;
            };
            let url = format!("{base_url}/api/internal/agent/stop");
            if let Ok(mut peer_stopped) = self
                .post_peer_json::<RemoteStopRequest, Vec<String>>(peer, &url, caller_node, &req)
                .await
            {
                stopped.append(&mut peer_stopped);
            }
        }
        Ok(stopped)
    }

    // --- Spoke -> Hub calls ---

    async fn send_hub_wakeup(&self) -> bool {
        let Some(ref hub_url) = self.hub_url else {
            return false;
        };
        let url = format!("{hub_url}/api/fed/wakeup");
        let mut req = self
            .client
            .post(&url)
            .timeout(Duration::from_secs(5))
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());
        if let Some(ref token) = self.auth_token {
            req = req.bearer_auth(token);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                debug!(hub = %hub_url, "sent federation wakeup to hub");
                true
            }
            Ok(resp) => {
                debug!(hub = %hub_url, status = %resp.status(), "hub wakeup returned non-success");
                false
            }
            Err(err) => {
                debug!(hub = %hub_url, error = %err, "hub wakeup failed (hub may be offline)");
                false
            }
        }
    }

    async fn refresh_spoke_nodes_cache(&self) -> Vec<NodeInfo> {
        let Some(ref hub_url) = self.hub_url else {
            return Vec::new();
        };
        let url = format!("{hub_url}/api/fed/nodes");
        let mut req = self
            .client
            .get(&url)
            .timeout(Duration::from_secs(5))
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());
        if let Some(ref token) = self.auth_token {
            req = req.bearer_auth(token);
        }
        let fetched = match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                #[derive(Deserialize)]
                struct NodesResp {
                    nodes: Vec<NodeInfo>,
                }
                resp.json::<NodesResp>().await.ok().map(|r| r.nodes)
            }
            _ => None,
        };
        let mut cache = self.spoke_nodes_cache.lock().await;
        if let Some(nodes) = fetched {
            cache.nodes = nodes.clone();
            cache.fetched_at = Some(Instant::now());
            nodes
        } else {
            cache.fetched_at = Some(Instant::now());
            cache.nodes.clone()
        }
    }

    async fn get_spoke_available_nodes(&self) -> Vec<NodeInfo> {
        {
            let cache = self.spoke_nodes_cache.lock().await;
            if let Some(at) = cache.fetched_at
                && at.elapsed() < SPOKE_NODES_CACHE_TTL
            {
                return cache.nodes.clone();
            }
        }
        self.refresh_spoke_nodes_cache().await
    }

    async fn post_hub_json<Req: Serialize, Resp: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        body: &Req,
    ) -> DoorResult<Resp> {
        let hub_url = self.hub_url.as_deref().ok_or_else(|| {
            DoorError::Internal("federation.hub_url is not configured".to_string())
        })?;
        let url = format!("{hub_url}{path}");
        let mut builder = self
            .client
            .post(&url)
            .timeout(RPC_TIMEOUT)
            .header(X_DOOR_FROM_NODE, self.local_node_id.as_str())
            .json(body);
        if let Some(ref token) = self.auth_token {
            builder = builder.bearer_auth(token);
        }
        let resp = builder
            .send()
            .await
            .map_err(|e| DoorError::Internal(format!("hub request {path} failed: {e}")))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(map_http_status_to_door_error(status, &text));
        }
        serde_json::from_str(&text)
            .map_err(|e| DoorError::Internal(format!("invalid JSON from hub {path}: {e}")))
    }

    async fn post_peer_json<Req: Serialize, Resp: for<'de> Deserialize<'de>>(
        &self,
        peer: &PeerRuntime,
        url: &str,
        from_node: &NodeId,
        body: &Req,
    ) -> DoorResult<Resp> {
        let mut builder = self
            .client
            .post(url)
            .timeout(RPC_TIMEOUT)
            .header(X_DOOR_FROM_NODE, from_node.as_str())
            .json(body);
        if let Some(ref token) = peer.token {
            builder = builder.bearer_auth(token);
        }
        let resp = builder.send().await.map_err(|e| {
            DoorError::Internal(format!("peer '{}' request failed: {e}", peer.label))
        })?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(map_http_status_to_door_error(status, &text));
        }
        serde_json::from_str(&text).map_err(|e| {
            DoorError::Internal(format!("invalid JSON from peer '{}': {e}", peer.label))
        })
    }

    // --- Outbox delivery ---

    async fn deliver_to_peer_or_outbox(
        &self,
        target_node_id: &NodeId,
        target_session_id: &SessionId,
        msg_id: MsgId,
        command: SessionCommand,
    ) -> DoorResult<(bool, bool)> {
        if let Some(peer) = self.peers.get(target_node_id)
            && let Some(base_url) = peer.active_url()
        {
            let url = format!("{base_url}/api/internal/agent/deliver");
            let payload = RemoteDeliverRequest {
                target_node_id: target_node_id.clone(),
                target_session_id: target_session_id.clone(),
                command: command.clone(),
            };
            match self
                .post_peer_json::<RemoteDeliverRequest, RemoteDeliverResponse>(
                    peer,
                    &url,
                    &self.local_node_id,
                    &payload,
                )
                .await
            {
                Ok(resp) => return Ok((resp.queued, resp.revived)),
                Err(DoorError::NotFound(msg)) => return Err(DoorError::NotFound(msg)),
                Err(DoorError::Conflict(msg)) => return Err(DoorError::Conflict(msg)),
                Err(err) => {
                    warn!(
                        peer = %target_node_id,
                        session_id = %target_session_id,
                        error = %err,
                        "live peer delivery failed; queueing in fed_outbox"
                    );
                }
            }
        }

        self.store
            .enqueue_outbox_async(
                msg_id,
                target_node_id.clone(),
                target_session_id.clone(),
                command,
            )
            .await?;
        Ok((true, false))
    }

    async fn deliver_via_hub_or_outbox(
        &self,
        target_node_id: &NodeId,
        target_session_id: &SessionId,
        msg_id: MsgId,
        command: SessionCommand,
    ) -> DoorResult<()> {
        let payload = RemoteDeliverRequest {
            target_node_id: target_node_id.clone(),
            target_session_id: target_session_id.clone(),
            command: command.clone(),
        };
        match self
            .post_hub_json::<RemoteDeliverRequest, RemoteDeliverResponse>(
                "/api/fed/agent/deliver",
                &payload,
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(DoorError::NotFound(msg)) => Err(DoorError::NotFound(msg)),
            Err(err) => {
                warn!(
                    target_node = %target_node_id,
                    session_id = %target_session_id,
                    error = %err,
                    "hub delivery failed; queueing in local fed_outbox"
                );
                self.store
                    .enqueue_outbox_async(
                        msg_id,
                        target_node_id.clone(),
                        target_session_id.clone(),
                        command,
                    )
                    .await
            }
        }
    }

    async fn flush_outbox(&self, filter_node: Option<&NodeId>) {
        let now = Utc::now().timestamp_millis();
        let Ok(items) = self
            .store
            .list_due_outbox_async(filter_node.cloned(), now, 50)
            .await
        else {
            return;
        };
        if items.is_empty() {
            return;
        }

        for item in items {
            let delivered = if self.is_hub() {
                if item.target_node_id == self.local_node_id {
                    self.local_node
                        .remote_deliver_command(&item.target_session_id, item.command.clone())
                        .await
                        .map(|_| true)
                } else if let Some(peer) = self.peers.get(&item.target_node_id) {
                    if let Some(base_url) = peer.active_url() {
                        let url = format!("{base_url}/api/internal/agent/deliver");
                        let req = RemoteDeliverRequest {
                            target_node_id: item.target_node_id.clone(),
                            target_session_id: item.target_session_id.clone(),
                            command: item.command.clone(),
                        };
                        self.post_peer_json::<RemoteDeliverRequest, RemoteDeliverResponse>(
                            peer,
                            &url,
                            &self.local_node_id,
                            &req,
                        )
                        .await
                        .map(|_| true)
                    } else {
                        Ok(false)
                    }
                } else {
                    // Unknown peer; drop stale outbox item.
                    Ok(true)
                }
            } else if self.is_spoke() {
                let req = RemoteDeliverRequest {
                    target_node_id: item.target_node_id.clone(),
                    target_session_id: item.target_session_id.clone(),
                    command: item.command.clone(),
                };
                self.post_hub_json::<RemoteDeliverRequest, RemoteDeliverResponse>(
                    "/api/fed/agent/deliver",
                    &req,
                )
                .await
                .map(|_| true)
            } else {
                Ok(false)
            };

            match delivered {
                Ok(true) | Err(DoorError::NotFound(_)) | Err(DoorError::Conflict(_)) => {
                    let _ = self.store.delete_outbox_async(item.msg_id).await;
                }
                Ok(false) => {
                    // Peer is still offline; keep due for when it reconnects.
                }
                Err(err) => {
                    let next_attempts = item.attempts.saturating_add(1);
                    let backoff_secs = (2_i64 << next_attempts.min(5)).min(60);
                    let next_retry_at = now + backoff_secs * 1000;
                    debug!(
                        msg_id = %item.msg_id,
                        target_node = %item.target_node_id,
                        attempts = next_attempts,
                        error = %err,
                        "outbox delivery retry scheduled"
                    );
                    let _ = self
                        .store
                        .mark_outbox_retry_async(item.msg_id, next_attempts, next_retry_at)
                        .await;
                }
            }
        }
    }

    async fn run_outbox_worker(&self, cancel: CancellationToken) {
        let mut ticker = tokio::time::interval(OUTBOX_POLL_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = ticker.tick() => {
                    self.flush_outbox(None).await;
                }
            }
        }
    }

    // --- Hub background catalog watchers ---

    async fn run_local_catalog_watcher(&self, cancel: CancellationToken) {
        if let Ok(initial) = self.local_node.list_sessions().await {
            if let Ok(mut guard) = self.local_sessions.write() {
                *guard = initial;
            }
            self.recompute_merged_catalog();
        }

        loop {
            let stream_res = tokio::select! {
                _ = cancel.cancelled() => return,
                res = self.local_node.subscribe_catalog() => res,
            };
            let Ok(mut stream) = stream_res else {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                }
            };
            loop {
                let next = tokio::select! {
                    _ = cancel.cancelled() => return,
                    item = stream.next() => item,
                };
                let Some(sessions) = next else {
                    break;
                };
                if let Ok(mut guard) = self.local_sessions.write() {
                    *guard = sessions;
                }
                self.recompute_merged_catalog();
            }
        }
    }

    async fn run_peer_watcher(self: Arc<Self>, peer: Arc<PeerRuntime>, cancel: CancellationToken) {
        let mut backoff = PEER_RECONNECT_INITIAL;

        while !cancel.is_cancelled() {
            let mut connected = false;
            let mut reconnect_immediately = false;
            let mut last_err: Option<String> = None;

            for url in &peer.urls {
                if cancel.is_cancelled() {
                    return;
                }
                let sse_url = format!("{url}/api/sessions/events");
                let mut builder = self
                    .client
                    .get(&sse_url)
                    .header(ACCEPT, "text/event-stream")
                    .header(X_DOOR_FROM_NODE, self.local_node_id.as_str());
                if let Some(ref token) = peer.token {
                    builder = builder.bearer_auth(token);
                }

                let resp = tokio::select! {
                    _ = cancel.cancelled() => return,
                    res = builder.send() => res,
                };

                let resp = match resp {
                    Ok(r) if r.status().is_success() => r,
                    Ok(r) => {
                        last_err = Some(format!("HTTP {}", r.status().as_u16()));
                        continue;
                    }
                    Err(err) => {
                        last_err = Some(err.to_string());
                        continue;
                    }
                };

                connected = true;
                backoff = PEER_RECONNECT_INITIAL;
                let now = Utc::now().timestamp_millis();
                {
                    let mut st = peer.state.write().expect("peer state lock poisoned");
                    st.conn_cancel.cancel();
                    st.conn_cancel = CancellationToken::new();
                    st.online = true;
                    st.active_url = Some(url.clone());
                    st.last_seen_at = Some(now);
                    st.last_error = None;
                }
                info!(peer = %peer.id, url = %url, "federation peer connected");
                self.recompute_merged_catalog();

                // Immediately flush any pending outbox messages for this peer.
                let flush_mgr = Arc::clone(&self);
                let flush_peer_id = peer.id.clone();
                tokio::spawn(async move {
                    flush_mgr.flush_outbox(Some(&flush_peer_id)).await;
                });

                let last_chunk_at = Arc::new(AtomicI64::new(Utc::now().timestamp_millis()));
                let chunk_ts = Arc::clone(&last_chunk_at);
                let tracked_bytes = resp.bytes_stream().inspect(move |res| {
                    if let Ok(bytes) = res
                        && !bytes.is_empty()
                    {
                        chunk_ts.store(Utc::now().timestamp_millis(), Ordering::Relaxed);
                    }
                });
                let mut sse = tracked_bytes.eventsource();
                let connected_at = Instant::now();
                loop {
                    let ev = tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(PEER_SSE_IDLE_TIMEOUT) => {
                            let idle_ms = Utc::now()
                                .timestamp_millis()
                                .saturating_sub(last_chunk_at.load(Ordering::Relaxed));
                            if idle_ms < PEER_SSE_IDLE_TIMEOUT.as_millis() as i64 {
                                if let Ok(mut st) = peer.state.write() {
                                    st.last_seen_at = Some(last_chunk_at.load(Ordering::Relaxed));
                                }
                                continue;
                            }
                            last_err = Some("catalog stream idle timeout".to_string());
                            warn!(peer = %peer.id, idle_ms, "federation peer catalog stream idle timeout");
                            break;
                        }
                        _ = peer.wakeup.notified() => {
                            if connected_at.elapsed() >= PEER_WAKEUP_GRACE {
                                last_err = Some("peer restarted (wakeup received)".to_string());
                                reconnect_immediately = true;
                                info!(peer = %peer.id, "federation peer wakeup received while connected; reconnecting");
                                break;
                            }
                            continue;
                        }
                        next = sse.next() => next,
                    };
                    match ev {
                        Some(Ok(event)) => {
                            let seen_at = Utc::now().timestamp_millis();
                            if event.event == "catalog" {
                                #[derive(Deserialize)]
                                struct PeerCatalog {
                                    sessions: Vec<SessionSummary>,
                                }
                                if let Ok(parsed) = serde_json::from_str::<PeerCatalog>(&event.data) {
                                    let mut normalized = parsed.sessions;
                                    for s in &mut normalized {
                                        s.node_id = peer.id.clone();
                                        s.node_offline = false;
                                        for sub in &mut s.subagents {
                                            if sub.node_id == NodeId::local() {
                                                sub.node_id = peer.id.clone();
                                            }
                                        }
                                    }
                                    {
                                        let mut st = peer.state.write().expect("peer state lock poisoned");
                                        st.sessions = normalized.clone();
                                        st.last_seen_at = Some(seen_at);
                                    }
                                    let store = self.store.clone();
                                    let pid = peer.id.clone();
                                    tokio::spawn(async move {
                                        let _ = store.replace_peer_sessions_async(pid, normalized).await;
                                    });
                                    self.recompute_merged_catalog();
                                }
                            } else if let Ok(mut st) = peer.state.write() {
                                st.last_seen_at = Some(seen_at);
                            }
                        }
                        Some(Err(err)) => {
                            last_err = Some(err.to_string());
                            break;
                        }
                        None => {
                            last_err = Some("catalog stream closed".to_string());
                            break;
                        }
                    }
                }

                // Connected URL dropped; mark offline before trying reconnect.
                break;
            }

            {
                let mut st = peer.state.write().expect("peer state lock poisoned");
                let was_online = st.online;
                st.conn_cancel.cancel();
                st.online = false;
                st.last_error = last_err;
                if was_online {
                    info!(peer = %peer.id, error = ?st.last_error, "federation peer disconnected");
                }
            }
            self.recompute_merged_catalog();

            if reconnect_immediately {
                backoff = PEER_RECONNECT_INITIAL;
                continue;
            }

            if !connected {
                backoff = (backoff + Duration::from_secs(1)).min(PEER_RECONNECT_MAX);
            }

            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = peer.wakeup.notified() => {
                    backoff = PEER_RECONNECT_INITIAL;
                }
                _ = tokio::time::sleep(backoff) => {}
            }
        }
    }

    fn recompute_merged_catalog(&self) {
        let local = self
            .local_sessions
            .read()
            .expect("local_sessions lock poisoned")
            .clone();

        let mut all_entries: Vec<(SessionSummary, bool)> = Vec::new();
        for mut s in local {
            s.node_id = self.local_node_id.clone();
            s.node_offline = false;
            all_entries.push((s, false));
        }

        for id in &self.peer_order {
            if let Some(peer) = self.peers.get(id) {
                let (online, sessions) = peer.cached_sessions();
                for mut s in sessions {
                    s.node_id = peer.id.clone();
                    s.node_offline = !online;
                    all_entries.push((s, !online));
                }
            }
        }

        let mut route_map: HashMap<SessionId, NodeId> = HashMap::new();
        let mut top_level_order: Vec<SessionId> = Vec::new();
        let mut top_level: HashMap<SessionId, SessionSummary> = HashMap::new();
        let mut orphans: Vec<(SessionId, SubagentSummary, bool)> = Vec::new();

        for (mut summary, offline) in all_entries {
            route_map.insert(summary.id.clone(), summary.node_id.clone());
            for sub in &mut summary.subagents {
                if sub.node_id == NodeId::local() {
                    sub.node_id = summary.node_id.clone();
                }
                route_map.insert(sub.id.clone(), sub.node_id.clone());
            }

            if let Some(parent_id) = summary.parent_session_id.clone() {
                let sub_summary = summary
                    .subagents
                    .first()
                    .cloned()
                    .unwrap_or_else(|| synthesize_subagent_summary(&summary));
                route_map.insert(sub_summary.id.clone(), sub_summary.node_id.clone());
                orphans.push((parent_id, sub_summary, offline));
            } else {
                let sid = summary.id.clone();
                if !top_level.contains_key(&sid) {
                    top_level_order.push(sid.clone());
                }
                top_level.insert(sid, summary);
            }
        }

        let mut remote_subs_map: HashMap<SessionId, Vec<SubagentSummary>> = HashMap::new();
        for (parent_id, sub, offline) in orphans {
            remote_subs_map
                .entry(parent_id.clone())
                .or_default()
                .push(sub.clone());
            if let Some(parent) = top_level.get_mut(&parent_id) {
                let already = parent.subagents.iter().any(|existing| existing.id == sub.id);
                if !already {
                    if !offline
                        && matches!(
                            sub.status,
                            SubagentStatus::Starting | SubagentStatus::Running
                        )
                    {
                        parent.active_work = true;
                        if parent.attention == SessionAttention::Done {
                            parent.attention = SessionAttention::None;
                            parent.attention_at = None;
                        }
                    }
                    parent.subagents.push(sub);
                }
            }
        }

        let mut merged: Vec<SessionSummary> = top_level_order
            .into_iter()
            .filter_map(|id| top_level.remove(&id))
            .collect();
        merged.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.as_str().cmp(b.id.as_str()))
        });

        {
            let mut guard = self.session_to_node.write().expect("route_map lock poisoned");
            for (k, v) in route_map {
                guard.insert(k, v);
            }
        }
        {
            let mut guard = self
                .remote_subs_by_parent
                .write()
                .expect("remote_subs lock poisoned");
            *guard = remote_subs_map;
        }
        {
            let mut guard = self
                .merged_sessions
                .write()
                .expect("merged_sessions lock poisoned");
            *guard = merged.clone();
        }

        let _ = self.catalog_tx.send(CatalogSnapshotPayload {
            sessions: merged,
            nodes: self.list_nodes(),
        });
    }

    fn resolve_agent_target(
        &self,
        caller: &SessionId,
        to_clean: &str,
    ) -> Option<(SessionId, NodeId)> {
        if let Some(raw_id) = to_clean.strip_prefix("id:") {
            let sid = SessionId(raw_id.trim().to_string());
            let node = self.session_to_node.read().ok()?.get(&sid)?.clone();
            return Some((sid, node));
        }

        // Check caller's subagents (local and cross-node) in the merged catalog.
        if let Ok(merged) = self.merged_sessions.read() {
            if let Some(parent) = merged.iter().find(|s| &s.id == caller) {
                for sub in &parent.subagents {
                    if sub.r#ref == to_clean || sub.name == to_clean || sub.id.as_str() == to_clean {
                        return Some((sub.id.clone(), sub.node_id.clone()));
                    }
                }
            }
            // Fallback: check if `to_clean` matches a top-level session ID directly.
            if let Some(sess) = merged.iter().find(|s| s.id.as_str() == to_clean) {
                return Some((sess.id.clone(), sess.node_id.clone()));
            }
        }

        if let Ok(map) = self.session_to_node.read() {
            let sid = SessionId(to_clean.to_string());
            if let Some(node) = map.get(&sid) {
                return Some((sid, node.clone()));
            }
        }
        None
    }

    fn load_local_template_body(&self, template_name: &str) -> Option<String> {
        let dir = self.config_dir.as_ref()?.join("agents");
        let clean = template_name.trim();
        if clean.is_empty() || clean.contains('/') || clean.contains('\\') || clean.contains("..") {
            return None;
        }
        let path = dir.join(format!("{clean}.md"));
        let raw = std::fs::read_to_string(path).ok()?;
        let trimmed = raw.trim_start_matches('\u{feff}');
        if let Some(rest) = trimmed
            .strip_prefix("---\n")
            .or_else(|| trimmed.strip_prefix("---\r\n"))
            && let Some(end_idx) = rest.find("\n---")
        {
            let after = &rest[end_idx + 4..];
            let body = after.trim_start_matches(['\r', '\n']).trim();
            return (!body.is_empty()).then(|| body.to_string());
        }
        let body = trimmed.trim();
        (!body.is_empty()).then(|| body.to_string())
    }
}

/// Federated `AgentBus` wrapping a node's `LocalAgentBus` for cross-node spawn/send/list/stop
/// and durable subagent result delivery.
const REMOTE_SUBAGENT_SPAWN_GRACE: Duration = Duration::from_secs(5);

pub struct FederatedAgentBus {
    local: Arc<dyn AgentBus>,
    fed: Arc<FederationManager>,
    active_remote_subs: RwLock<HashMap<SessionId, HashMap<SessionId, Instant>>>,
}

impl FederatedAgentBus {
    pub fn new(local: Arc<dyn AgentBus>, fed: Arc<FederationManager>) -> Arc<Self> {
        Arc::new(Self {
            local,
            fed,
            active_remote_subs: RwLock::new(HashMap::new()),
        })
    }

    fn track_remote_subagent(&self, parent_id: &SessionId, subagent_id: &SessionId) {
        if let Ok(mut map) = self.active_remote_subs.write() {
            map.entry(parent_id.clone())
                .or_default()
                .insert(subagent_id.clone(), Instant::now());
        }
    }

    fn untrack_remote_subagent(&self, parent_id: &SessionId, subagent_id: &SessionId) {
        if let Ok(mut map) = self.active_remote_subs.write()
            && let Some(subs) = map.get_mut(parent_id)
        {
            subs.remove(subagent_id);
            if subs.is_empty() {
                map.remove(parent_id);
            }
        }
    }

    fn clear_remote_subagents(&self, parent_id: &SessionId) {
        if let Ok(mut map) = self.active_remote_subs.write() {
            map.remove(parent_id);
        }
    }

    fn has_tracked_remote_subagents(&self, parent_id: &SessionId) -> bool {
        self.active_remote_subs
            .read()
            .ok()
            .and_then(|map| map.get(parent_id).map(|s| !s.is_empty()))
            .unwrap_or(false)
    }

    fn prune_and_check_tracked(
        &self,
        parent_id: &SessionId,
        known_non_running: &HashSet<SessionId>,
    ) -> bool {
        let Ok(mut map) = self.active_remote_subs.write() else {
            return false;
        };
        let Some(subs) = map.get_mut(parent_id) else {
            return false;
        };
        subs.retain(|id, spawned_at| {
            !known_non_running.contains(id) && spawned_at.elapsed() < REMOTE_SUBAGENT_SPAWN_GRACE
        });
        let remaining = !subs.is_empty();
        if !remaining {
            map.remove(parent_id);
        }
        remaining
    }
}

#[async_trait]
impl AgentBus for FederatedAgentBus {
    async fn spawn(&self, req: AgentSpawnRequest) -> DoorResult<AgentSpawnResult> {
        let target = req
            .node_id
            .clone()
            .filter(|n| !n.as_str().trim().is_empty())
            .unwrap_or_else(|| self.fed.local_node_id.clone());

        if target == self.fed.local_node_id {
            return self.local.spawn(req).await;
        }

        let template_body = req
            .template
            .as_deref()
            .and_then(|name| self.fed.load_local_template_body(name));

        let parent_session_id = req.parent_session_id.clone();
        let remote_req = RemoteSpawnRequest {
            parent_session_id: req.parent_session_id,
            parent_node_id: self.fed.local_node_id.clone(),
            target_node_id: target,
            name: req.name,
            prompt: req.prompt,
            cwd: req.cwd,
            template: req.template,
            template_body,
            provider: req.provider,
            model_id: req.model_id,
            thinking_level: req.thinking_level,
        };

        let res: AgentSpawnResult = if self.fed.is_hub() {
            self.fed
                .hub_spawn_subagent(&self.fed.local_node_id, remote_req)
                .await?
        } else if self.fed.is_spoke() {
            self.fed
                .post_hub_json("/api/fed/agent/spawn", &remote_req)
                .await?
        } else {
            return Err(DoorError::NotFound(format!(
                "federation is not enabled; unknown target node '{}'",
                remote_req.target_node_id
            )));
        };
        self.track_remote_subagent(&parent_session_id, &res.session_id);
        Ok(res)
    }

    async fn send(&self, req: AgentSendRequest) -> DoorResult<AgentSendResult> {
        match self.local.send(req.clone()).await {
            Ok(res) => Ok(res),
            Err(DoorError::NotFound(_)) if self.fed.is_enabled() => {
                let sender = self
                    .fed
                    .store
                    .get_session_async(req.from_session_id.clone())
                    .await
                    .ok()
                    .flatten();
                let from_ref = sender
                    .as_ref()
                    .and_then(|s| s.subagent_ref.clone())
                    .unwrap_or_else(|| format!("id:{}", req.from_session_id.0));
                let from_name = sender.as_ref().and_then(|s| {
                    s.subagent_name
                        .clone()
                        .or_else(|| (!s.title.is_empty()).then_some(s.title.clone()))
                });
                let from_role = sender.as_ref().and_then(|s| {
                    s.subagent_type
                        .clone()
                        .or_else(|| s.parent_session_id.is_none().then(|| "main".to_string()))
                });
                let from_cwd = sender.as_ref().map(|s| s.cwd.clone());

                let remote_req = RemoteAgentSendRequest {
                    msg_id: req.msg_id,
                    from_session_id: req.from_session_id,
                    from_node_id: self.fed.local_node_id.clone(),
                    from_ref,
                    from_name,
                    from_role,
                    from_cwd,
                    to: req.to,
                    message: req.message,
                    mode: req.mode,
                };

                let from_session_id = remote_req.from_session_id.clone();
                let target_is_direct_id = remote_req.to.trim().starts_with("id:");
                let res: AgentSendResult = if self.fed.is_hub() {
                    self.fed.hub_agent_send(remote_req).await?
                } else {
                    self.fed
                        .post_hub_json("/api/fed/agent/send", &remote_req)
                        .await?
                };
                if !target_is_direct_id {
                    self.track_remote_subagent(&from_session_id, &res.target_session_id);
                }
                Ok(res)
            }
            Err(err) => Err(err),
        }
    }

    async fn list(&self, caller: &SessionId) -> DoorResult<Vec<AgentPeer>> {
        let mut peers = self.local.list(caller).await?;
        let existing: HashSet<SessionId> = peers.iter().map(|p| p.session_id.clone()).collect();

        let remote_peers = if self.fed.is_hub() {
            self.fed.hub_list_subagents(caller).await.unwrap_or_default()
        } else if self.fed.is_spoke() {
            let Some(ref hub_url) = self.fed.hub_url else {
                return Ok(peers);
            };
            let url = format!("{hub_url}/api/fed/agent/list?caller={}", caller.as_str());
            let mut req = self
                .fed
                .client
                .get(&url)
                .timeout(Duration::from_secs(5))
                .header(X_DOOR_FROM_NODE, self.fed.local_node_id.as_str());
            if let Some(ref token) = self.fed.auth_token {
                req = req.bearer_auth(token);
            }
            match req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    resp.json::<Vec<AgentPeer>>().await.unwrap_or_default()
                }
                _ => Vec::new(),
            }
        } else {
            Vec::new()
        };

        for p in remote_peers {
            if !existing.contains(&p.session_id) {
                peers.push(p);
            }
        }
        Ok(peers)
    }

    async fn stop(&self, caller: &SessionId, target: Option<&str>) -> DoorResult<Vec<String>> {
        let mut stopped = self.local.stop(caller, target).await?;
        if !self.fed.is_enabled() {
            return Ok(stopped);
        }
        let remote_req = RemoteStopRequest {
            parent_session_id: caller.clone(),
            parent_node_id: self.fed.local_node_id.clone(),
            target: target.map(str::to_string),
        };
        let extra = if self.fed.is_hub() {
            self.fed
                .hub_stop_subagents(&self.fed.local_node_id, remote_req)
                .await
                .unwrap_or_default()
        } else {
            self.fed
                .post_hub_json::<RemoteStopRequest, Vec<String>>("/api/fed/agent/stop", &remote_req)
                .await
                .unwrap_or_default()
        };
        for s in extra {
            if !stopped.contains(&s) {
                stopped.push(s);
            }
        }
        if target.is_none() {
            self.clear_remote_subagents(caller);
        }
        Ok(stopped)
    }

    async fn deliver_subagent_result(
        &self,
        parent_session_id: &SessionId,
        parent_node_id: Option<&NodeId>,
        command: SessionCommand,
    ) -> DoorResult<()> {
        let target_node = match parent_node_id {
            Some(node) if node != &self.fed.local_node_id => node,
            _ => {
                return self
                    .local
                    .deliver_subagent_result(parent_session_id, parent_node_id, command)
                    .await;
            }
        };

        let msg_id = command_msg_id(&command).unwrap_or_default();
        if self.fed.is_hub() {
            let _ = self
                .fed
                .deliver_to_peer_or_outbox(target_node, parent_session_id, msg_id, command)
                .await?;
            Ok(())
        } else if self.fed.is_spoke() {
            self.fed
                .deliver_via_hub_or_outbox(target_node, parent_session_id, msg_id, command)
                .await
        } else {
            Err(DoorError::Internal(format!(
                "cannot deliver subagent result to remote node '{target_node}' without federation"
            )))
        }
    }

    async fn available_nodes(&self) -> Vec<NodeInfo> {
        if self.fed.is_hub() {
            self.fed.list_nodes_for_caller(Some(&self.fed.local_node_id))
        } else if self.fed.is_spoke() {
            self.fed.get_spoke_available_nodes().await
        } else {
            Vec::new()
        }
    }

    async fn has_running_remote_subagents(&self, parent_session_id: &SessionId) -> bool {
        if self.fed.is_hub() {
            let mut non_running = HashSet::new();
            if let Ok(map) = self.fed.remote_subs_by_parent.read()
                && let Some(subs) = map.get(parent_session_id)
            {
                for sub in subs {
                    if matches!(
                        sub.status,
                        SubagentStatus::Starting | SubagentStatus::Running
                    ) {
                        return true;
                    }
                    non_running.insert(sub.id.clone());
                }
            }
            return self.prune_and_check_tracked(parent_session_id, &non_running);
        }

        if !self.fed.is_spoke() || !self.has_tracked_remote_subagents(parent_session_id) {
            return false;
        }

        let Some(ref hub_url) = self.fed.hub_url else {
            return self.prune_and_check_tracked(parent_session_id, &HashSet::new());
        };
        let url = format!(
            "{hub_url}/api/fed/agent/list?caller={}",
            parent_session_id.as_str()
        );
        let mut req = self
            .fed
            .client
            .get(&url)
            .timeout(Duration::from_secs(2))
            .header(X_DOOR_FROM_NODE, self.fed.local_node_id.as_str());
        if let Some(ref token) = self.fed.auth_token {
            req = req.bearer_auth(token);
        }

        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                let peers = resp.json::<Vec<AgentPeer>>().await.unwrap_or_default();
                let mut any_running = false;
                let mut non_running = HashSet::new();
                for peer in peers {
                    if peer.node_id == self.fed.local_node_id {
                        continue;
                    }
                    if peer.status == "running" {
                        any_running = true;
                    } else {
                        non_running.insert(peer.session_id);
                    }
                }
                let still_grace = self.prune_and_check_tracked(parent_session_id, &non_running);
                any_running || still_grace
            }
            _ => self.prune_and_check_tracked(parent_session_id, &HashSet::new()),
        }
    }

    fn note_subagent_result_delivered(
        &self,
        parent_session_id: &SessionId,
        subagent_id: &SessionId,
    ) {
        self.untrack_remote_subagent(parent_session_id, subagent_id);
    }
}

// --- Helpers ---

fn build_peer_runtime(
    id: NodeId,
    cfg: &FederationPeerConfig,
    token: Option<String>,
    cached_sessions: Vec<SessionSummary>,
) -> PeerRuntime {
    let label = cfg
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id.as_str())
        .to_string();
    let description = cfg
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    PeerRuntime {
        id,
        label,
        description,
        urls: cfg.candidate_urls(),
        token,
        allow_spawn_from: cfg.allow_spawn_from.clone(),
        state: RwLock::new(PeerLiveState {
            online: false,
            active_url: None,
            last_seen_at: None,
            last_error: None,
            sessions: cached_sessions,
            conn_cancel: CancellationToken::new(),
        }),
        wakeup: Arc::new(Notify::new()),
    }
}

fn build_fed_http_client(config: &FederationConfig) -> DoorResult<Client> {
    let mut builder = Client::builder()
        .user_agent(concat!("door-fed/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(5))
        .tcp_keepalive(Duration::from_secs(15));

    if let Some(ref ca_path) = config.tls_ca_cert {
        let expanded = expand_home(&ca_path.to_string_lossy());
        let pem = std::fs::read(&expanded).map_err(|e| {
            DoorError::InvalidArgument(format!(
                "failed to read federation.tls_ca_cert {}: {e}",
                expanded.display()
            ))
        })?;
        let certs = reqwest::Certificate::from_pem_bundle(&pem).map_err(|e| {
            DoorError::InvalidArgument(format!(
                "invalid PEM in federation.tls_ca_cert {}: {e}",
                expanded.display()
            ))
        })?;
        for cert in certs {
            builder = builder.add_root_certificate(cert);
        }
    }
    if config.tls_insecure {
        builder = builder.danger_accept_invalid_certs(true);
    }

    builder
        .build()
        .map_err(|e| DoorError::InvalidArgument(format!("failed to build federation HTTP client: {e}")))
}

pub fn resolve_secret(
    direct: Option<&str>,
    env_var: Option<&str>,
    cmd: Option<&[String]>,
    field_name: &str,
) -> DoorResult<Option<String>> {
    if let Some(val) = direct.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(val.to_string()));
    }
    if let Some(var) = env_var.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(val) = std::env::var(var)
    {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }
    if let Some(args) = cmd.filter(|c| !c.is_empty()) {
        let output = std::process::Command::new(&args[0])
            .args(&args[1..])
            .output()
            .map_err(|e| DoorError::InvalidArgument(format!("failed to run {field_name}_cmd: {e}")))?;
        if !output.status.success() {
            return Err(DoorError::InvalidArgument(format!(
                "{field_name}_cmd exited with {}",
                output.status
            )));
        }
        let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !val.is_empty() {
            return Ok(Some(val));
        }
    }
    Ok(None)
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?.trim();
    raw.strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn is_spawn_allowed(allow_list: &[String], from_node: &NodeId) -> bool {
    allow_list
        .iter()
        .any(|entry| entry == "*" || entry.trim() == from_node.as_str())
}

fn command_msg_id(cmd: &SessionCommand) -> Option<MsgId> {
    match cmd {
        SessionCommand::DeliverAgentMessage { msg_id, .. }
        | SessionCommand::DeliverSubagentResult { msg_id, .. } => Some(msg_id.clone()),
        _ => None,
    }
}

fn synthesize_subagent_summary(s: &SessionSummary) -> SubagentSummary {
    let status = match s.status {
        door_proto::SessionStatus::Running => SubagentStatus::Running,
        door_proto::SessionStatus::Idle => SubagentStatus::Idle,
        door_proto::SessionStatus::Saved | door_proto::SessionStatus::Stopped => {
            SubagentStatus::Stopped
        }
    };
    SubagentSummary {
        id: s.id.clone(),
        node_id: s.node_id.clone(),
        r#ref: s.id.0.chars().take(6).collect(),
        name: if s.title.trim().is_empty() {
            "subagent".to_string()
        } else {
            s.title.clone()
        },
        r#type: None,
        cwd: Some(s.cwd.clone()),
        model: Some(format!("{}/{}", s.model.provider, s.model.id)),
        thinking: Some(s.thinking_level.clone()),
        status,
        current_tool: None,
        turns: 0,
        tokens: 0,
        started_at: s.created_at,
        active_ms: 0,
        run_started_at: None,
    }
}

/// Strips the `node` query parameter from a request URI before proxying to a peer node.
pub fn strip_node_query_param(uri: &axum::http::Uri) -> String {
    let path = uri.path();
    let Some(raw_query) = uri.query() else {
        return path.to_string();
    };
    let mut kept: Vec<(String, String)> = Vec::new();
    if let Ok(parsed) = reqwest::Url::parse(&format!("http://localhost/?{raw_query}")) {
        for (k, v) in parsed.query_pairs() {
            if k != "node" {
                kept.push((k.into_owned(), v.into_owned()));
            }
        }
    }
    if kept.is_empty() {
        return path.to_string();
    }
    let mut serializer = reqwest::Url::parse("http://localhost/").expect("static url");
    {
        let mut pairs = serializer.query_pairs_mut();
        for (k, v) in kept {
            pairs.append_pair(&k, &v);
        }
    }
    match serializer.query() {
        Some(q) if !q.is_empty() => format!("{path}?{q}"),
        _ => path.to_string(),
    }
}

fn parse_upstream_api_error(status: StatusCode, body: &str, peer_label: &str) -> ApiError {
    let message = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Node '{peer_label}' returned HTTP {}", status.as_u16()));
    ApiError::with_status(status, message)
}

fn map_http_status_to_door_error(status: StatusCode, body: &str) -> DoorError {
    let message = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
    match status {
        StatusCode::NOT_FOUND => DoorError::NotFound(message),
        StatusCode::CONFLICT => DoorError::Conflict(message),
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => DoorError::PermissionDenied(message),
        StatusCode::BAD_REQUEST => DoorError::InvalidArgument(message),
        _ => DoorError::Internal(message),
    }
}

/// Ensures `AgentSendMode` is referenced so future extensions stay in sync.
#[allow(dead_code)]
fn _assert_send_mode(_: AgentSendMode) {}
