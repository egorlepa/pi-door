pub mod assets;
pub mod error;
pub mod federation;
pub mod push;
pub mod routes;
pub mod tls;

#[cfg(test)]
mod tests;

pub use assets::{CachedAsset, UiAssets};
pub use error::{ApiError, ErrorBody};
pub use federation::{AuthenticatedPeer, FederatedAgentBus, FederationManager};
pub use push::{KV_VAPID_PRIVATE_PEM, KV_VAPID_PUBLIC_KEY, PushSendReport, PushService};

use axum::Router;
use axum::extract::{DefaultBodyLimit, Request};
use axum::http::header::{HeaderValue, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use door_proto::{
    DoorError, DoorResult, NodePort, PushPayload, ServerConfig, SessionAttention, SessionId,
    SessionLifecycle, SessionSummary, SubagentStatus, UiConfig,
};
use door_store::DoorStore;
use futures::StreamExt;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::compression::CompressionLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;
use tracing::{error, info, warn};

/// Maximum HTTP request body size (16 MiB to support multi-image prompt uploads).
pub const MAX_REQUEST_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone)]
pub struct DoorServerState {
    pub node: Arc<dyn NodePort>,
    pub store: DoorStore,
    pub push: Arc<PushService>,
    pub assets: Arc<UiAssets>,
    pub config: ServerConfig,
    pub ui: UiConfig,
    pub federation: Arc<FederationManager>,
}

impl DoorServerState {
    pub fn new(
        node: Arc<dyn NodePort>,
        store: DoorStore,
        config: ServerConfig,
    ) -> DoorResult<Self> {
        let federation = FederationManager::standalone(node.clone(), store.clone());
        Self::with_federation(node, store, config, federation)
    }

    pub fn with_federation(
        node: Arc<dyn NodePort>,
        store: DoorStore,
        config: ServerConfig,
        federation: Arc<FederationManager>,
    ) -> DoorResult<Self> {
        let push = Arc::new(PushService::new(store.clone(), config.vapid_subject.clone())?);
        let assets = Arc::new(UiAssets::new(config.ui_dist_dir.clone()));
        Ok(Self {
            node,
            store,
            push,
            assets,
            config,
            ui: UiConfig::default(),
            federation,
        })
    }

    pub fn with_ui_config(mut self, ui: UiConfig) -> Self {
        self.ui = ui;
        self
    }
}

/// Builds the Axum router serving the v2 REST/SSE API and static UI bundle.
pub fn build_router(state: DoorServerState) -> Router {
    build_router_with_options(state, true)
}

/// Builds the Axum router, optionally mounting local admin `/api/system/*` routes.
pub(crate) fn build_router_with_options(
    state: DoorServerState,
    enable_system_routes: bool,
) -> Router {
    let internal_router = Router::new()
        .route("/agent/spawn", post(routes::internal_agent_spawn))
        .route("/agent/deliver", post(routes::internal_agent_deliver))
        .route("/agent/list", get(routes::internal_agent_list))
        .route("/agent/stop", post(routes::internal_agent_stop))
        .route(
            "/restart",
            get(routes::internal_restart_status)
                .post(routes::internal_restart_request)
                .delete(routes::internal_restart_cancel),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_internal_bearer,
        ));

    let fed_router = Router::new()
        .route("/nodes", get(routes::fed_nodes))
        .route("/wakeup", post(routes::fed_wakeup))
        .route("/agent/spawn", post(routes::fed_agent_spawn))
        .route("/agent/deliver", post(routes::fed_agent_deliver))
        .route("/agent/send", post(routes::fed_agent_send))
        .route("/agent/list", get(routes::fed_agent_list))
        .route("/agent/stop", post(routes::fed_agent_stop))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_peer_auth,
        ));

    let mut api_router = Router::new()
        .route("/health", get(routes::health))
        .route("/ui/config", get(routes::get_ui_config))
        .route("/nodes", get(routes::list_nodes))
        .route(
            "/sessions",
            get(routes::list_sessions).post(routes::create_session),
        )
        .route("/sessions/events", get(routes::catalog_events))
        .route("/sessions/{id}/snapshot", get(routes::session_snapshot))
        .route("/sessions/{id}/events", get(routes::session_events))
        .route("/sessions/{id}/action", post(routes::session_action))
        .route("/sessions/{id}/seen", post(routes::session_seen))
        .route("/sessions/{id}/archive", post(routes::session_archive))
        .route("/sessions/{id}/reopen", post(routes::session_reopen))
        .route("/search", get(routes::search_entries))
        .route("/scopes", get(routes::get_scopes))
        .route("/models", get(routes::get_models))
        .route("/folders", get(routes::folders))
        .route("/files/tree", get(routes::files_tree))
        .route("/files/search", get(routes::files_search))
        .route("/files/content", get(routes::files_content))
        .route("/files/raw", get(routes::files_raw))
        .route("/files/watch", get(routes::files_watch))
        .route("/git/status", get(routes::git_status))
        .route("/git/diff", get(routes::git_diff))
        .route("/blobs/{sha256}", get(routes::read_blob))
        .route("/push/vapid-key", get(routes::push_vapid_key))
        .route("/push/subscribe", post(routes::push_subscribe))
        .route("/push/unsubscribe", post(routes::push_unsubscribe))
        .nest("/internal", internal_router)
        .nest("/fed", fed_router);
    if enable_system_routes {
        api_router = api_router.route(
            "/system/restart",
            get(routes::system_restart_status)
                .post(routes::system_restart_request)
                .delete(routes::system_restart_cancel),
        );
    }
    let api_router = api_router.fallback(routes::api_not_found);

    Router::new()
        .nest("/api", api_router)
        .route("/", get(routes::serve_index))
        .route("/s/{id}", get(routes::serve_index))
        .route("/s/{id}/{*rest}", get(routes::serve_index))
        .route("/sessions/{id}", get(routes::serve_index))
        .route("/sessions/{id}/{*rest}", get(routes::serve_index))
        .route("/sw.js", get(routes::serve_sw))
        .route("/manifest.json", get(routes::serve_manifest))
        .route("/assets/{*path}", get(routes::serve_assets_wildcard))
        .route("/icons/{*path}", get(routes::serve_icons_wildcard))
        .fallback(routes::serve_fallback_asset)
        .with_state(state)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(MAX_REQUEST_BODY_BYTES))
        // DefaultPredicate excludes `text/event-stream`, images, and small bodies.
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn(security_headers))
        .layer(TraceLayer::new_for_http())
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers
        .entry(X_CONTENT_TYPE_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("nosniff"));
    headers
        .entry(REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("no-referrer"));
    resp
}

async fn require_internal_bearer(
    axum::extract::State(state): axum::extract::State<DoorServerState>,
    req: Request,
    next: Next,
) -> Response {
    if !state.federation.verify_local_bearer(req.headers()) {
        return ApiError::unauthorized("invalid or missing federation bearer token")
            .into_response();
    }
    next.run(req).await
}

async fn require_peer_auth(
    axum::extract::State(state): axum::extract::State<DoorServerState>,
    mut req: Request,
    next: Next,
) -> Response {
    match state.federation.verify_peer_request(req.headers()) {
        Ok(peer_id) => {
            req.extensions_mut().insert(AuthenticatedPeer(peer_id));
            next.run(req).await
        }
        Err(err) => err.into_response(),
    }
}

/// Runs the HTTP/SSE server until `cancel` is triggered.
///
/// - Binds the primary listener (`config.host:config.port`).
/// - Optionally binds `config.lan_host:config.port` in the background with exponential backoff retry.
/// - Installs a Unix `SIGHUP` handler to hot-reload `UiAssets` without dropping active sessions.
/// - Runs a background catalog attention watcher that dispatches Web Push notifications on
///   transitions to `Done`, `Error`, or `Dialog`.
pub async fn serve(state: DoorServerState, cancel: CancellationToken) -> DoorResult<()> {
    let primary_addr = format_bind_addr(&state.config.host, state.config.port);
    let primary_listener = TcpListener::bind(&primary_addr).await.map_err(|e| {
        DoorError::Io(std::io::Error::new(
            e.kind(),
            format!("failed to bind primary listener {primary_addr}: {e}"),
        ))
    })?;
    let local_addr = primary_listener.local_addr()?;
    info!(addr = %local_addr, node_id = %state.node.node_id(), "door-server listening");

    let lan_host_trimmed = state
        .config
        .lan_host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty() && *h != state.config.host.as_str())
        .map(str::to_string);

    let lan_tls = tls::load_tls_acceptor(
        state.config.tls_cert.as_deref(),
        state.config.tls_key.as_deref(),
    )?;
    if lan_tls.is_some() && lan_host_trimmed.is_none() {
        return Err(DoorError::InvalidArgument(
            "server.tls_cert and server.tls_key require server.lan_host".to_string(),
        ));
    }

    let router = build_router_with_options(state.clone(), true);

    let lan_port = state.config.lan_port.unwrap_or(state.config.port);
    let lan_handle = lan_host_trimmed.map(|lan_host| {
        let lan_addr = format_bind_addr(&lan_host, lan_port);
        let mut lan_base_router = build_router_with_options(state.clone(), false);
        if state.federation.require_auth_on_lan() {
            let fed_auth = state.federation.clone();
            lan_base_router = lan_base_router.layer(middleware::from_fn(
                move |req: Request, next: Next| {
                    let fed_auth = fed_auth.clone();
                    async move {
                        if !fed_auth.verify_local_bearer(req.headers()) {
                            return ApiError::unauthorized(
                                "authentication required on this node",
                            )
                            .into_response();
                        }
                        next.run(req).await
                    }
                },
            ));
        }
        let lan_router = if state.config.allowed_hosts.is_empty() {
            lan_base_router
        } else {
            let accepted: Arc<HashSet<String>> = Arc::new(
                std::iter::once(lan_host.as_str())
                    .chain(state.config.allowed_hosts.iter().map(String::as_str))
                    .map(|h| h.trim().to_ascii_lowercase())
                    .filter(|h| !h.is_empty())
                    .collect(),
            );
            lan_base_router.layer(middleware::from_fn(move |req: Request, next: Next| {
                let accepted = accepted.clone();
                async move {
                    let allowed = req
                        .headers()
                        .get(axum::http::header::HOST)
                        .and_then(|v| v.to_str().ok())
                        .map(strip_host_port)
                        .or_else(|| req.uri().host())
                        .is_some_and(|h| {
                            accepted.contains(&h.trim_matches(['[', ']']).to_ascii_lowercase())
                        });
                    if !allowed {
                        return (
                            axum::http::StatusCode::FORBIDDEN,
                            axum::Json(serde_json::json!({
                                "error": "This service only accepts its configured addresses."
                            })),
                        )
                            .into_response();
                    }
                    next.run(req).await
                }
            }))
        };
        spawn_lan_listener(lan_addr, lan_router, lan_tls, cancel.clone())
    });

    #[cfg(unix)]
    let sighup_handle = spawn_sighup_reloader(state.assets.clone(), cancel.clone());

    state.federation.start_background_tasks(cancel.clone());

    let watcher_handle = if should_run_attention_watcher(&state.federation) {
        Some(spawn_attention_watcher_federated(
            state.federation.clone(),
            state.push.clone(),
            cancel.clone(),
        ))
    } else {
        info!("spoke node configured with hub_url; skipping local attention push watcher");
        None
    };

    let serve_result = axum::serve(primary_listener, router)
        .with_graceful_shutdown(cancel.clone().cancelled_owned())
        .await;

    // Ensure background tasks stop once primary listener exits.
    cancel.cancel();

    if let Some(handle) = watcher_handle {
        let _ = handle.await;
    }
    #[cfg(unix)]
    let _ = sighup_handle.await;
    if let Some(handle) = lan_handle {
        let _ = handle.await;
    }

    serve_result.map_err(DoorError::Io)?;
    info!("door-server stopped gracefully");
    Ok(())
}

fn format_bind_addr(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{trimmed}]:{port}")
    } else {
        format!("{trimmed}:{port}")
    }
}

fn strip_host_port(host: &str) -> &str {
    let trimmed = host.trim();
    if let Some(bracketed) = trimmed.strip_prefix('[') {
        if let Some(end) = bracketed.find(']') {
            return &bracketed[..end];
        }
        return trimmed;
    }
    match trimmed.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => trimmed,
    }
}

fn spawn_lan_listener(
    lan_addr: String,
    router: Router,
    tls: Option<tokio_rustls::TlsAcceptor>,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut backoff = Duration::from_secs(1);
        let max_backoff = Duration::from_secs(30);

        while !cancel.is_cancelled() {
            let bind_result = tokio::select! {
                _ = cancel.cancelled() => return,
                res = TcpListener::bind(&lan_addr) => res,
            };

            match bind_result {
                Ok(listener) => {
                    backoff = Duration::from_secs(1);
                    let bound = listener
                        .local_addr()
                        .map(|a| a.to_string())
                        .unwrap_or_else(|_| lan_addr.clone());
                    info!(addr = %bound, tls = tls.is_some(), "door-server LAN listener active");

                    let serve_res = if let Some(ref acceptor) = tls {
                        tls::serve_tls(listener, acceptor.clone(), router.clone(), cancel.clone())
                            .await
                    } else {
                        axum::serve(listener, router.clone())
                            .with_graceful_shutdown(cancel.clone().cancelled_owned())
                            .await
                    };
                    if cancel.is_cancelled() {
                        return;
                    }
                    if let Err(err) = serve_res {
                        warn!(addr = %lan_addr, error = %err, "LAN listener exited; will retry");
                    }
                }
                Err(err) => {
                    warn!(
                        addr = %lan_addr,
                        error = %err,
                        retry_in_secs = backoff.as_secs(),
                        "failed to bind LAN listener; backing off"
                    );
                }
            }

            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(max_backoff);
        }
    })
}

#[cfg(unix)]
fn spawn_sighup_reloader(
    assets: Arc<UiAssets>,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        use tokio::signal::unix::{SignalKind, signal};

        let mut sighup = match signal(SignalKind::hangup()) {
            Ok(sig) => sig,
            Err(err) => {
                error!(error = %err, "failed to install SIGHUP handler for UI asset reload");
                return;
            }
        };

        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                recv = sighup.recv() => {
                    if recv.is_none() {
                        break;
                    }
                    match assets.reload() {
                        Ok(count) => info!(assets = count, "reloaded static UI assets on SIGHUP"),
                        Err(err) => warn!(error = %err, "failed to reload static UI assets on SIGHUP"),
                    }
                }
            }
        }
    })
}

pub(crate) fn should_run_attention_watcher(federation: &FederationManager) -> bool {
    !federation.is_spoke() || federation.is_hub()
}

pub(crate) fn spawn_attention_watcher_federated(
    federation: Arc<FederationManager>,
    push: Arc<PushService>,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut prev_attention: HashMap<SessionId, SessionAttention> = HashMap::new();
        let mut seeded = false;
        let mut retry_delay = Duration::from_secs(1);

        while !cancel.is_cancelled() {
            let stream_res = tokio::select! {
                _ = cancel.cancelled() => return,
                res = federation.subscribe_merged_sessions_only() => res,
            };

            let mut catalog_stream = match stream_res {
                Ok(stream) => {
                    retry_delay = Duration::from_secs(1);
                    stream
                }
                Err(err) => {
                    warn!(error = %err, "attention watcher failed to subscribe to catalog");
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(retry_delay) => {}
                    }
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(15));
                    continue;
                }
            };

            if !seeded {
                if let Ok(initial) = federation.list_merged_sessions().await {
                    for s in initial {
                        let eff = effective_attention(&s);
                        prev_attention.insert(s.id, eff);
                    }
                }
                seeded = true;
            }

            loop {
                let next_batch = tokio::select! {
                    _ = cancel.cancelled() => return,
                    item = catalog_stream.next() => item,
                };
                let Some(sessions) = next_batch else {
                    break;
                };
                let payloads = collect_attention_transitions(&mut prev_attention, &sessions);
                for payload in payloads {
                    let push_clone = push.clone();
                    tokio::spawn(async move {
                        if let Err(err) = push_clone.send_notification(&payload).await {
                            warn!(
                                session_id = %payload.session_id,
                                error = %err,
                                "failed to dispatch attention web push"
                            );
                        }
                    });
                }
            }

            if !cancel.is_cancelled() {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
        }
    })
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn spawn_attention_watcher(
    node: Arc<dyn NodePort>,
    push: Arc<PushService>,
    cancel: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut prev_attention: HashMap<SessionId, SessionAttention> = HashMap::new();
        let mut seeded = false;
        let mut retry_delay = Duration::from_secs(1);

        while !cancel.is_cancelled() {
            let stream_res = tokio::select! {
                _ = cancel.cancelled() => return,
                res = node.subscribe_catalog() => res,
            };

            let mut catalog_stream = match stream_res {
                Ok(stream) => {
                    retry_delay = Duration::from_secs(1);
                    stream
                }
                Err(err) => {
                    warn!(error = %err, "attention watcher failed to subscribe to catalog");
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(retry_delay) => {}
                    }
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(15));
                    continue;
                }
            };

            // Seed initial state once after subscribing so existing attention states do not
            // re-trigger push notifications on server startup.
            if !seeded {
                if let Ok(initial) = node.list_sessions().await {
                    for s in initial {
                        let eff = effective_attention(&s);
                        prev_attention.insert(s.id, eff);
                    }
                }
                seeded = true;
            }

            loop {
                let next_batch = tokio::select! {
                    _ = cancel.cancelled() => return,
                    item = catalog_stream.next() => item,
                };

                let Some(sessions) = next_batch else {
                    break;
                };

                let payloads = collect_attention_transitions(&mut prev_attention, &sessions);
                for payload in payloads {
                    let push_clone = push.clone();
                    tokio::spawn(async move {
                        if let Err(err) = push_clone.send_notification(&payload).await {
                            warn!(
                                session_id = %payload.session_id,
                                error = %err,
                                "failed to dispatch attention web push"
                            );
                        }
                    });
                }
            }

            if !cancel.is_cancelled() {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
        }
    })
}

fn effective_attention(session: &SessionSummary) -> SessionAttention {
    if session.attention == SessionAttention::Done
        && session.subagents.iter().any(|s| {
            matches!(
                s.status,
                SubagentStatus::Starting | SubagentStatus::Running
            )
        })
    {
        SessionAttention::None
    } else {
        session.attention
    }
}

pub(crate) fn collect_attention_transitions(
    prev_attention: &mut HashMap<SessionId, SessionAttention>,
    sessions: &[SessionSummary],
) -> Vec<PushPayload> {
    let mut active_ids = HashSet::with_capacity(sessions.len());
    let mut payloads = Vec::new();

    for session in sessions {
        active_ids.insert(session.id.clone());
        let eff = effective_attention(session);
        let previous = prev_attention.insert(session.id.clone(), eff);
        let transitioned = previous != Some(eff);
        if transitioned
            && session.lifecycle == SessionLifecycle::Active
            && session.parent_session_id.is_none()
            && let Some(payload) = build_attention_push_payload(session)
        {
            payloads.push(payload);
        }
    }

    prev_attention.retain(|id, _| active_ids.contains(id));
    payloads
}

pub(crate) fn build_attention_push_payload(session: &SessionSummary) -> Option<PushPayload> {
    let (kind, body) = match effective_attention(session) {
        SessionAttention::None => return None,
        SessionAttention::Done => ("done", "Session finished"),
        SessionAttention::Error => ("error", "Session encountered an error"),
        SessionAttention::Dialog => ("dialog", "Session needs your input"),
    };

    let title = if session.title.trim().is_empty() {
        "Door".to_string()
    } else {
        session.title.trim().to_string()
    };

    Some(PushPayload {
        title,
        body: body.to_string(),
        url: format!("/s/{}", session.id),
        tag: format!("door-session-{}", session.id),
        session_id: session.id.to_string(),
        kind: kind.to_string(),
    })
}
