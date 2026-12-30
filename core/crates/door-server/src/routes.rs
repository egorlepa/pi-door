use crate::DoorServerState;
use crate::assets::CachedAsset;
use crate::error::{ApiError, ApiJson, ApiQuery};
use crate::federation::{
    AuthenticatedPeer, X_DOOR_FROM_NODE, is_spawn_allowed, strip_node_query_param,
};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, OriginalUri, Path, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG,
    IF_NONE_MATCH,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use door_proto::{
    ActionAck, AgentPeer, AgentSpawnResult, BlobHash, CreateSessionRequest, DoorError,
    DraftModelsResponse, FileContentResponse, FileSearchResponse, FileTreeResponse,
    FileWatchEvent, GitDiffResponse, GitStatusResponse, NodeId, NodeInfo, PushSubscription,
    RemoteAgentSendRequest, RemoteDeliverRequest, RemoteDeliverResponse, RemoteSpawnRequest,
    RemoteStopRequest, RestartStatus, ScopesResponse, SessionAction, SessionId, SessionSnapshot,
    SessionSummary, UiConfigResponse,
};
use futures::stream::{self, BoxStream, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::path::Path as FsPath;
use std::time::Duration;

const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const DEFAULT_SEARCH_LIMIT: usize = 50;
const MAX_SEARCH_LIMIT: usize = 200;
const MAX_WATCHED_DIRS: usize = 64;
const MAX_WATCHED_FILES: usize = 24;
const RAW_FILE_CSP: &str = "default-src 'none'; sandbox";

static X_ACCEL_BUFFERING: HeaderName = HeaderName::from_static("x-accel-buffering");
static SERVICE_WORKER_ALLOWED: HeaderName = HeaderName::from_static("service-worker-allowed");

// --- Response / request DTOs ---

#[derive(Debug, Serialize)]
pub struct SessionsResponse {
    pub sessions: Vec<SessionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<NodeInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodesResponse {
    pub local_node_id: NodeId,
    pub default_node_id: NodeId,
    pub nodes: Vec<NodeInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileWatchSsePayload {
    dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    filename: Option<String>,
    kind: String,
    dirs: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    files: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSessionRequest {
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventsQuery {
    #[serde(default)]
    pub from_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct NodeQuery {
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileTreeQuery {
    pub dir: String,
    #[serde(default)]
    pub hidden: Option<String>,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct FoldersQuery {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileSearchQuery {
    pub root: String,
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FilePathQuery {
    pub path: String,
    #[serde(rename = "baseDir", default)]
    pub base_dir: Option<String>,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct GitDiffQuery {
    pub dir: String,
    pub path: String,
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AgentListQuery {
    pub caller: String,
}

// --- API handlers ---

pub async fn health(State(state): State<DoorServerState>) -> Json<Value> {
    Json(json!({ "ok": true, "nodeId": state.node.node_id() }))
}

pub async fn get_ui_config(State(state): State<DoorServerState>) -> Json<UiConfigResponse> {
    Json(state.ui.to_response())
}

pub async fn list_nodes(State(state): State<DoorServerState>) -> Json<NodesResponse> {
    Json(NodesResponse {
        local_node_id: state.federation.local_node_id().clone(),
        default_node_id: state.federation.default_node_id(),
        nodes: state.federation.list_nodes(),
    })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRestartBody {
    #[serde(default)]
    pub kill_bg: bool,
}

pub async fn system_restart_status(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<NodeQuery>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        return state
            .federation
            .proxy_http(
                &peer_id,
                Method::GET,
                "/api/internal/restart",
                &req_headers,
                Bytes::new(),
            )
            .await;
    }
    let status = state.node.restart_status().await?;
    Ok(Json(status).into_response())
}

pub async fn system_restart_request(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<NodeQuery>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        return state
            .federation
            .proxy_http(
                &peer_id,
                Method::POST,
                "/api/internal/restart",
                &req_headers,
                body,
            )
            .await;
    }
    let req: RequestRestartBody = if body.is_empty() {
        RequestRestartBody::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::bad_request(format!("invalid restart request JSON: {e}")))?
    };
    let status = state.node.request_restart(req.kill_bg).await?;
    Ok(Json(status).into_response())
}

pub async fn system_restart_cancel(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<NodeQuery>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        return state
            .federation
            .proxy_http(
                &peer_id,
                Method::DELETE,
                "/api/internal/restart",
                &req_headers,
                Bytes::new(),
            )
            .await;
    }
    let status = state.node.cancel_restart().await?;
    Ok(Json(status).into_response())
}

pub async fn internal_restart_status(
    State(state): State<DoorServerState>,
) -> Result<Json<RestartStatus>, ApiError> {
    Ok(Json(state.node.restart_status().await?))
}

pub async fn internal_restart_request(
    State(state): State<DoorServerState>,
    body: Bytes,
) -> Result<Json<RestartStatus>, ApiError> {
    let req: RequestRestartBody = if body.is_empty() {
        RequestRestartBody::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::bad_request(format!("invalid restart request JSON: {e}")))?
    };
    Ok(Json(state.node.request_restart(req.kill_bg).await?))
}

pub async fn internal_restart_cancel(
    State(state): State<DoorServerState>,
) -> Result<Json<RestartStatus>, ApiError> {
    Ok(Json(state.node.cancel_restart().await?))
}

pub async fn list_sessions(
    State(state): State<DoorServerState>,
) -> Result<Json<SessionsResponse>, ApiError> {
    let sessions = state.federation.list_merged_sessions().await?;
    let nodes = if state.federation.is_hub() {
        state.federation.list_nodes()
    } else {
        Vec::new()
    };
    Ok(Json(SessionsResponse { sessions, nodes }))
}

pub async fn create_session(
    State(state): State<DoorServerState>,
    ApiJson(req): ApiJson<CreateSessionRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let requested_node = req.node_id.as_ref().map(|n| n.as_str().to_string());
    if let Some(peer_id) = state
        .federation
        .resolve_target_node(requested_node.as_deref())?
    {
        return state.federation.proxy_create_session(&peer_id, req).await;
    }
    let session = state.node.create_session(req).await?;
    Ok((StatusCode::CREATED, Json(json!({ "session": session }))))
}

pub async fn catalog_events(State(state): State<DoorServerState>) -> Result<Response, ApiError> {
    let include_nodes = state.federation.is_hub();
    let (initial, live_stream) = state.federation.subscribe_merged_catalog().await?;
    let initial_payload = SessionsResponse {
        sessions: initial.sessions,
        nodes: if include_nodes { initial.nodes } else { Vec::new() },
    };
    let initial_json = serde_json::to_string(&initial_payload).map_err(DoorError::from)?;
    let shutdown = state.federation.shutdown_token();
    let live_stream = live_stream.take_until(shutdown.cancelled_owned());
    Ok(sse_with_initial(
        Event::default().event("catalog").data(initial_json),
        live_stream,
        move |snap| {
            let payload = SessionsResponse {
                sessions: snap.sessions,
                nodes: if include_nodes { snap.nodes } else { Vec::new() },
            };
            serde_json::to_string(&payload)
                .ok()
                .map(|data| Event::default().event("catalog").data(data))
        },
    ))
}

pub async fn session_snapshot(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
) -> Result<Json<SessionSnapshot>, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let snapshot = state
            .federation
            .proxy_get_snapshot(&peer_id, &session_id)
            .await?;
        return Ok(Json(snapshot));
    }
    let mut snapshot = state.node.get_snapshot(&session_id).await?;
    state.federation.attach_remote_subagents_to_snapshot(&mut snapshot);
    Ok(Json(snapshot))
}

pub async fn session_events(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<SessionEventsQuery>,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let (mut snapshot, live_stream) = state
        .node
        .subscribe_session(&session_id, query.from_seq)
        .await?;
    state.federation.attach_remote_subagents_to_snapshot(&mut snapshot);
    let snapshot_json = serde_json::to_string(&snapshot).map_err(DoorError::from)?;
    let shutdown = state.federation.shutdown_token();
    let live_stream = live_stream.take_until(shutdown.cancelled_owned());
    Ok(sse_with_initial(
        Event::default()
            .event("snapshot")
            .id(snapshot.last_seq.to_string())
            .data(snapshot_json),
        live_stream,
        |ev| {
            serde_json::to_string(&ev)
                .ok()
                .map(|data| Event::default().event("session").id(ev.seq.to_string()).data(data))
        },
    ))
}

pub async fn session_action(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::POST, &path_and_query, &req_headers, body)
            .await;
    }
    let action: SessionAction = serde_json::from_slice(&body)
        .map_err(|e| ApiError::bad_request(format!("invalid session action JSON: {e}")))?;
    let ack: ActionAck = state.node.send_action(&session_id, action).await?;
    Ok(Json(ack).into_response())
}

pub async fn session_seen(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::POST, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    state.node.mark_seen(&session_id).await?;
    Ok(Json(json!({ "ok": true })).into_response())
}

pub async fn session_archive(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::POST, &path_and_query, &req_headers, body)
            .await;
    }
    let req: ArchiveSessionRequest = if body.is_empty() {
        ArchiveSessionRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::bad_request(format!("invalid archive request JSON: {e}")))?
    };
    let session = state
        .node
        .archive_session(&session_id, req.reason, req.force)
        .await?;
    Ok(Json(json!({ "session": session })).into_response())
}

pub async fn session_reopen(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    if let Some(peer_id) = state.federation.resolve_session_peer(&session_id) {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::POST, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let session = state.node.reopen_session(&session_id).await?;
    Ok(Json(json!({ "session": session })).into_response())
}

pub async fn search_entries(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let limit = query
        .limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);
    let entries = state.node.search_entries(&query.q, limit).await?;
    Ok(Json(json!({ "entries": entries })).into_response())
}

pub async fn get_scopes(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<NodeQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let scopes: ScopesResponse = state.node.get_scopes().await?;
    Ok(Json(scopes).into_response())
}

pub async fn get_models(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<NodeQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let models: DraftModelsResponse = state.node.get_models().await?;
    Ok(Json(models).into_response())
}

pub async fn folders(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<FoldersQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let search_term = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| query.search.as_deref().map(str::trim));

    if let Some(q) = search_term {
        Ok(Json(state.node.search_folders(q).await?).into_response())
    } else {
        let dir = query.path.as_deref().map(str::trim).filter(|s| !s.is_empty());
        Ok(Json(state.node.list_folders(dir).await?).into_response())
    }
}

pub async fn files_tree(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<FileTreeQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    require_non_empty(&query.dir, "dir")?;
    let include_hidden = parse_bool_flag(query.hidden.as_deref());
    let tree: FileTreeResponse = state.node.files_tree(&query.dir, include_hidden).await?;
    Ok(Json(tree).into_response())
}

pub async fn files_search(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<FileSearchQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    require_non_empty(&query.root, "root")?;
    let res: FileSearchResponse = state.node.files_search(&query.root, &query.q).await?;
    Ok(Json(res).into_response())
}

pub async fn files_content(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<FilePathQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    require_non_empty(&query.path, "path")?;
    let res: FileContentResponse = state
        .node
        .files_content(&query.path, query.base_dir.as_deref())
        .await?;
    Ok(Json(res).into_response())
}

pub async fn files_raw(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<FilePathQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    require_non_empty(&query.path, "path")?;
    let raw = state
        .node
        .files_raw(&query.path, query.base_dir.as_deref())
        .await?;

    let content_type = HeaderValue::from_str(&raw.mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, content_type);
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(RAW_FILE_CSP));

    if let Some(disposition) = safe_inline_disposition(&raw.filename) {
        headers.insert(CONTENT_DISPOSITION, disposition);
    }

    Ok((StatusCode::OK, headers, raw.bytes).into_response())
}

pub async fn files_watch(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ApiError> {
    let pairs = parse_query_pairs(uri.query());
    let requested_node = pairs
        .iter()
        .find(|(k, _)| k == "node")
        .map(|(_, v)| v.as_str());
    if let Some(peer_id) = state.federation.resolve_target_node(requested_node)? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }

    let mut dirs_to_watch: Vec<String> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut watched_files_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen_files: HashSet<String> = HashSet::new();

    for (key, value) in pairs {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        match key.as_str() {
            "dir" | "path" => {
                if seen_dirs.len() < MAX_WATCHED_DIRS && seen_dirs.insert(trimmed.to_string()) {
                    dirs_to_watch.push(trimmed.to_string());
                }
            }
            "file" => {
                if seen_files.len() < MAX_WATCHED_FILES && seen_files.insert(trimmed.to_string())
                    && let Some(parent) = parent_dir_of_file(trimmed)
                {
                    watched_files_by_parent
                        .entry(parent.clone())
                        .or_default()
                        .push(trimmed.to_string());
                    if seen_dirs.len() < MAX_WATCHED_DIRS && seen_dirs.insert(parent.clone()) {
                        dirs_to_watch.push(parent);
                    }
                }
            }
            _ => {}
        }
    }

    if dirs_to_watch.is_empty() {
        return Err(ApiError::bad_request(
            "query parameter 'dir' or 'file' is required",
        ));
    }

    let mut streams: Vec<BoxStream<'static, FileWatchEvent>> =
        Vec::with_capacity(dirs_to_watch.len());
    for dir in &dirs_to_watch {
        streams.push(state.node.files_watch(dir).await?);
    }

    let shutdown = state.federation.shutdown_token();
    let merged = stream::select_all(streams).take_until(shutdown.cancelled_owned());
    let updates = merged.filter_map(move |ev| {
        let payload = build_file_watch_payload(ev, &watched_files_by_parent);
        async move {
            match serde_json::to_string(&payload) {
                Ok(data) => Some(Ok::<Event, Infallible>(Event::default().data(data))),
                Err(_) => None,
            }
        }
    });

    Ok(sse_stream_response(updates))
}

pub async fn git_status(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let requested_node = query.get("node").map(String::as_str);
    if let Some(peer_id) = state.federation.resolve_target_node(requested_node)? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    let dir = query.get("dir").map(String::as_str).unwrap_or("");
    require_non_empty(dir, "dir")?;
    let res: GitStatusResponse = state.node.git_status(dir).await?;
    Ok(Json(res).into_response())
}

pub async fn git_diff(
    State(state): State<DoorServerState>,
    OriginalUri(orig_uri): OriginalUri,
    req_headers: HeaderMap,
    ApiQuery(query): ApiQuery<GitDiffQuery>,
) -> Result<Response, ApiError> {
    if let Some(peer_id) = state.federation.resolve_target_node(query.node.as_deref())? {
        let path_and_query = strip_node_query_param(&orig_uri);
        return state
            .federation
            .proxy_http(&peer_id, Method::GET, &path_and_query, &req_headers, Bytes::new())
            .await;
    }
    require_non_empty(&query.dir, "dir")?;
    require_non_empty(&query.path, "path")?;
    let res: GitDiffResponse = state.node.git_diff(&query.dir, &query.path).await?;
    Ok(Json(res).into_response())
}

pub async fn read_blob(
    State(state): State<DoorServerState>,
    Path(sha256): Path<String>,
    ApiQuery(query): ApiQuery<NodeQuery>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    if !BlobHash::is_valid(&sha256) {
        return Err(ApiError::bad_request(format!("invalid blob hash: {sha256}")));
    }
    let normalized = sha256.to_ascii_lowercase();
    let hash = BlobHash(normalized.clone());

    let (bytes, mime_type) = match state.node.read_blob(&hash).await {
        Ok(found) => found,
        Err(DoorError::NotFound(_)) if state.federation.is_hub() => {
            let preferred = state.federation.resolve_target_node(query.node.as_deref())?;
            state
                .federation
                .fetch_and_cache_remote_blob(&hash, preferred.as_ref())
                .await
                .ok_or_else(|| DoorError::NotFound(format!("blob {normalized}")))?
        }
        Err(err) => return Err(err.into()),
    };

    let mut headers = match etag_or_304(
        &req_headers,
        &format!("\"{normalized}\""),
        "private, max-age=31536000, immutable",
        false,
    ) {
        Ok(h) => h,
        Err(resp) => return Ok(resp),
    };

    let content_type = HeaderValue::from_str(&mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    headers.insert(CONTENT_TYPE, content_type);
    if is_sandboxed_mime(&mime_type) {
        headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(RAW_FILE_CSP));
    }

    Ok((StatusCode::OK, headers, bytes).into_response())
}

// --- Federation hub endpoints (`/api/fed/*`, authenticated by per-peer token) ---

pub async fn fed_nodes(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(peer_id)): Extension<AuthenticatedPeer>,
) -> Json<NodesResponse> {
    Json(NodesResponse {
        local_node_id: state.federation.local_node_id().clone(),
        default_node_id: state.federation.default_node_id(),
        nodes: state.federation.list_nodes_for_caller(Some(&peer_id)),
    })
}

pub async fn fed_wakeup(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(peer_id)): Extension<AuthenticatedPeer>,
) -> Json<Value> {
    state.federation.trigger_peer_wakeup(&peer_id);
    Json(json!({ "ok": true, "peer": peer_id }))
}

pub async fn fed_agent_spawn(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(peer_id)): Extension<AuthenticatedPeer>,
    ApiJson(req): ApiJson<RemoteSpawnRequest>,
) -> Result<Json<AgentSpawnResult>, ApiError> {
    let res = state.federation.hub_spawn_subagent(&peer_id, req).await?;
    Ok(Json(res))
}

pub async fn fed_agent_deliver(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(_peer_id)): Extension<AuthenticatedPeer>,
    ApiJson(req): ApiJson<RemoteDeliverRequest>,
) -> Result<Json<RemoteDeliverResponse>, ApiError> {
    let res = state.federation.hub_deliver_command(req).await?;
    Ok(Json(res))
}

pub async fn fed_agent_send(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(peer_id)): Extension<AuthenticatedPeer>,
    ApiJson(mut req): ApiJson<RemoteAgentSendRequest>,
) -> Result<Json<door_proto::AgentSendResult>, ApiError> {
    req.from_node_id = peer_id;
    let res = state.federation.hub_agent_send(req).await?;
    Ok(Json(res))
}

pub async fn fed_agent_list(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(_peer_id)): Extension<AuthenticatedPeer>,
    ApiQuery(query): ApiQuery<AgentListQuery>,
) -> Result<Json<Vec<AgentPeer>>, ApiError> {
    let caller = parse_session_id(&query.caller)?;
    let peers = state.federation.hub_list_subagents(&caller).await?;
    Ok(Json(peers))
}

pub async fn fed_agent_stop(
    State(state): State<DoorServerState>,
    Extension(AuthenticatedPeer(peer_id)): Extension<AuthenticatedPeer>,
    ApiJson(mut req): ApiJson<RemoteStopRequest>,
) -> Result<Json<Vec<String>>, ApiError> {
    req.parent_node_id = peer_id.clone();
    let stopped = state.federation.hub_stop_subagents(&peer_id, req).await?;
    Ok(Json(stopped))
}

// --- Internal spoke endpoints (`/api/internal/*`, authenticated by local `auth_token`) ---

pub async fn internal_agent_spawn(
    State(state): State<DoorServerState>,
    req_headers: HeaderMap,
    ApiJson(req): ApiJson<RemoteSpawnRequest>,
) -> Result<Json<AgentSpawnResult>, ApiError> {
    let from_node = req_headers
        .get(X_DOOR_FROM_NODE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| NodeId(s.to_string()))
        .unwrap_or_else(|| req.parent_node_id.clone());

    if !is_spawn_allowed(state.federation.allow_spawn_from(), &from_node)
        || !is_spawn_allowed(state.federation.allow_spawn_from(), &req.parent_node_id)
    {
        return Err(ApiError::forbidden(format!(
            "node '{}' is not allowed to spawn subagents on '{}'",
            req.parent_node_id,
            state.node.node_id()
        )));
    }
    let res = state.node.remote_spawn_subagent(req).await?;
    Ok(Json(res))
}

pub async fn internal_agent_deliver(
    State(state): State<DoorServerState>,
    ApiJson(req): ApiJson<RemoteDeliverRequest>,
) -> Result<Json<RemoteDeliverResponse>, ApiError> {
    let revived = state
        .node
        .remote_deliver_command(&req.target_session_id, req.command)
        .await?;
    Ok(Json(RemoteDeliverResponse {
        ok: true,
        queued: false,
        revived,
    }))
}

pub async fn internal_agent_list(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<AgentListQuery>,
) -> Result<Json<Vec<AgentPeer>>, ApiError> {
    let caller = parse_session_id(&query.caller)?;
    let peers = state.node.remote_list_subagents(&caller).await?;
    Ok(Json(peers))
}

pub async fn internal_agent_stop(
    State(state): State<DoorServerState>,
    ApiJson(req): ApiJson<RemoteStopRequest>,
) -> Result<Json<Vec<String>>, ApiError> {
    let stopped = state
        .node
        .remote_stop_subagents(&req.parent_session_id, req.target.as_deref())
        .await?;
    Ok(Json(stopped))
}

// --- Web Push ---

pub async fn push_vapid_key(State(state): State<DoorServerState>) -> Json<Value> {
    Json(json!({ "publicKey": state.push.public_key() }))
}

pub async fn push_subscribe(
    State(state): State<DoorServerState>,
    ApiJson(sub): ApiJson<PushSubscription>,
) -> Result<Json<Value>, ApiError> {
    state.push.subscribe(sub).await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn push_unsubscribe(
    State(state): State<DoorServerState>,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, ApiError> {
    let endpoint = body
        .get("endpoint")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("missing required field 'endpoint'"))?;
    state.push.unsubscribe(endpoint).await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn api_not_found() -> ApiError {
    ApiError::not_found("API route not found")
}

// --- Static UI asset & SPA handlers ---

pub async fn serve_index(
    State(state): State<DoorServerState>,
    req_headers: HeaderMap,
) -> Response {
    let asset = state.assets.index_html();
    asset_response(asset, &req_headers, "no-store", false)
}

fn serve_named_asset(
    state: &DoorServerState,
    key: &str,
    req_headers: &HeaderMap,
    cache_control: &'static str,
    is_sw: bool,
) -> Result<Response, ApiError> {
    let asset = state
        .assets
        .get(key)
        .ok_or_else(|| ApiError::not_found(format!("asset not found: {key}")))?;
    Ok(asset_response(asset, req_headers, cache_control, is_sw))
}

pub async fn serve_sw(
    State(state): State<DoorServerState>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_named_asset(&state, "/sw.js", &req_headers, "no-cache", true)
}

pub async fn serve_manifest(
    State(state): State<DoorServerState>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_named_asset(&state, "/manifest.json", &req_headers, "no-cache", false)
}

pub async fn serve_assets_wildcard(
    State(state): State<DoorServerState>,
    Path(path): Path<String>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_named_asset(
        &state,
        &format!("/assets/{path}"),
        &req_headers,
        "public, max-age=3600",
        false,
    )
}

pub async fn serve_icons_wildcard(
    State(state): State<DoorServerState>,
    Path(path): Path<String>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_named_asset(
        &state,
        &format!("/icons/{path}"),
        &req_headers,
        "public, max-age=3600",
        false,
    )
}

pub async fn serve_fallback_asset(
    State(state): State<DoorServerState>,
    uri: Uri,
    req_headers: HeaderMap,
) -> Response {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") {
        return ApiError::not_found("API route not found").into_response();
    }
    if let Some(asset) = state.assets.get(path) {
        return asset_response(asset, &req_headers, "no-cache", path == "/sw.js");
    }
    ApiError::not_found("not found").into_response()
}

// --- Helpers ---

fn parse_query_pairs(query: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = query else {
        return Vec::new();
    };
    if raw.is_empty() {
        return Vec::new();
    }
    match reqwest::Url::parse(&format!("http://localhost/?{raw}")) {
        Ok(url) => url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn parent_dir_of_file(file_path: &str) -> Option<String> {
    let parent = FsPath::new(file_path).parent()?;
    let s = parent.to_string_lossy();
    if s.is_empty() {
        None
    } else {
        Some(s.into_owned())
    }
}

fn build_file_watch_payload(
    ev: FileWatchEvent,
    watched_files_by_parent: &HashMap<String, Vec<String>>,
) -> FileWatchSsePayload {
    let files = if let Some(ref filename) = ev.filename {
        let full_path = if filename.starts_with('/') {
            filename.clone()
        } else {
            let base = ev.dir.trim_end_matches('/');
            if base.is_empty() {
                format!("/{filename}")
            } else {
                format!("{base}/{filename}")
            }
        };
        vec![full_path]
    } else {
        watched_files_by_parent
            .get(&ev.dir)
            .cloned()
            .unwrap_or_default()
    };

    let dirs = vec![ev.dir.clone()];
    FileWatchSsePayload {
        dir: ev.dir,
        filename: ev.filename,
        kind: ev.kind,
        dirs,
        files,
    }
}

fn parse_session_id(raw: &str) -> Result<SessionId, ApiError> {
    if !SessionId::is_valid(raw) {
        return Err(ApiError::bad_request(format!("invalid session id: {raw}")));
    }
    Ok(SessionId(raw.to_string()))
}

fn require_non_empty(value: &str, name: &str) -> Result<(), ApiError> {
    if value.trim().is_empty() {
        return Err(ApiError::bad_request(format!(
            "query parameter '{name}' is required"
        )));
    }
    Ok(())
}

fn parse_bool_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some("1" | "true" | "TRUE" | "True" | "yes")
    )
}

fn sse_stream_response<S>(events: S) -> Response
where
    S: Stream<Item = Result<Event, Infallible>> + Send + 'static,
{
    let keep_alive = KeepAlive::new()
        .interval(SSE_KEEPALIVE_INTERVAL)
        .event(Event::default().event("ping").data("1"));
    let mut resp = Sse::new(events).keep_alive(keep_alive).into_response();
    let headers = resp.headers_mut();
    headers.insert(X_ACCEL_BUFFERING.clone(), HeaderValue::from_static("no"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn sse_with_initial<T, S>(
    initial: Event,
    live: S,
    map_event: impl Fn(T) -> Option<Event> + Send + 'static,
) -> Response
where
    T: Send + 'static,
    S: Stream<Item = T> + Send + 'static,
{
    let updates = live.filter_map(move |item| {
        let ev = map_event(item).map(Ok::<Event, Infallible>);
        async move { ev }
    });
    sse_stream_response(
        stream::once(async move { Ok::<Event, Infallible>(initial) }).chain(updates),
    )
}

fn etag_or_304(
    req_headers: &HeaderMap,
    etag: &str,
    cache_control: &'static str,
    is_sw: bool,
) -> Result<HeaderMap, Response> {
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if let Ok(val) = HeaderValue::from_str(etag) {
        headers.insert(ETAG, val);
    }
    if is_sw {
        headers.insert(
            SERVICE_WORKER_ALLOWED.clone(),
            HeaderValue::from_static("/"),
        );
    }
    let matched = req_headers
        .get(IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',').any(|candidate| {
                let trimmed = candidate.trim();
                let unweak = trimmed.strip_prefix("W/").unwrap_or(trimmed);
                unweak == etag || trimmed == "*"
            })
        });
    if matched {
        return Err((StatusCode::NOT_MODIFIED, headers).into_response());
    }
    Ok(headers)
}

fn asset_response(
    asset: CachedAsset,
    req_headers: &HeaderMap,
    cache_control: &'static str,
    is_sw: bool,
) -> Response {
    let mut headers = match etag_or_304(req_headers, &asset.etag, cache_control, is_sw) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(asset.content_type));
    (StatusCode::OK, headers, asset.bytes).into_response()
}

fn is_sandboxed_mime(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or(mime).trim();
    base.eq_ignore_ascii_case("image/svg+xml")
        || base.eq_ignore_ascii_case("text/html")
        || base.eq_ignore_ascii_case("application/xhtml+xml")
}

fn safe_inline_disposition(filename: &str) -> Option<HeaderValue> {
    let sanitized: String = filename
        .chars()
        .filter(|c| c.is_ascii_graphic() && !matches!(c, '"' | '\\' | ';' | '/'))
        .collect();
    if sanitized.is_empty() {
        return None;
    }
    HeaderValue::from_str(&format!("inline; filename=\"{sanitized}\"")).ok()
}
