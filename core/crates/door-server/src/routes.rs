use crate::DoorServerState;
use crate::assets::CachedAsset;
use crate::error::{ApiError, ApiJson, ApiQuery};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG,
    IF_NONE_MATCH,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use door_proto::{
    ActionAck, BlobHash, CreateSessionRequest, DoorError, DraftModelsResponse,
    FileContentResponse, FileSearchResponse, FileTreeResponse, FileWatchEvent, GitDiffResponse,
    GitStatusResponse, PushSubscription, RestartStatus, ScopesResponse, SessionAction, SessionId,
    SessionSnapshot, SessionSummary,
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
}

#[derive(Debug, Deserialize)]
pub struct FileTreeQuery {
    pub dir: String,
    #[serde(default)]
    pub hidden: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct FoldersQuery {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileSearchQuery {
    pub root: String,
    #[serde(default)]
    pub q: String,
}

#[derive(Debug, Deserialize)]
pub struct FilePathQuery {
    pub path: String,
    #[serde(rename = "baseDir", default)]
    pub base_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct GitDiffQuery {
    pub dir: String,
    pub path: String,
}

// --- API handlers ---

pub async fn health(State(state): State<DoorServerState>) -> Json<Value> {
    Json(json!({ "ok": true, "nodeId": state.node.node_id() }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRestartBody {
    #[serde(default)]
    pub kill_bg: bool,
}

pub async fn system_restart_status(
    State(state): State<DoorServerState>,
) -> Result<Json<RestartStatus>, ApiError> {
    let status = state.node.restart_status().await?;
    Ok(Json(status))
}

pub async fn system_restart_request(
    State(state): State<DoorServerState>,
    body: Bytes,
) -> Result<Json<RestartStatus>, ApiError> {
    let req: RequestRestartBody = if body.is_empty() {
        RequestRestartBody::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::bad_request(format!("invalid restart request JSON: {e}")))?
    };
    let status = state.node.request_restart(req.kill_bg).await?;
    Ok(Json(status))
}

pub async fn system_restart_cancel(
    State(state): State<DoorServerState>,
) -> Result<Json<RestartStatus>, ApiError> {
    let status = state.node.cancel_restart().await?;
    Ok(Json(status))
}

pub async fn list_sessions(
    State(state): State<DoorServerState>,
) -> Result<Json<SessionsResponse>, ApiError> {
    let sessions = state.node.list_sessions().await?;
    Ok(Json(SessionsResponse { sessions }))
}

pub async fn create_session(
    State(state): State<DoorServerState>,
    ApiJson(req): ApiJson<CreateSessionRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let session = state.node.create_session(req).await?;
    Ok((StatusCode::CREATED, Json(json!({ "session": session }))))
}

pub async fn catalog_events(State(state): State<DoorServerState>) -> Result<Response, ApiError> {
    let live_stream = state.node.subscribe_catalog().await?;
    let sessions = state.node.list_sessions().await?;
    let initial_json =
        serde_json::to_string(&SessionsResponse { sessions }).map_err(DoorError::from)?;
    Ok(sse_with_initial(
        Event::default().event("catalog").data(initial_json),
        live_stream,
        |sessions| {
            serde_json::to_string(&SessionsResponse { sessions })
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
    let snapshot = state.node.get_snapshot(&session_id).await?;
    Ok(Json(snapshot))
}

pub async fn session_events(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    ApiQuery(query): ApiQuery<SessionEventsQuery>,
) -> Result<Response, ApiError> {
    let session_id = parse_session_id(&id)?;
    let (snapshot, live_stream) = state
        .node
        .subscribe_session(&session_id, query.from_seq)
        .await?;
    let snapshot_json = serde_json::to_string(&snapshot).map_err(DoorError::from)?;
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
    ApiJson(action): ApiJson<SessionAction>,
) -> Result<Json<ActionAck>, ApiError> {
    let session_id = parse_session_id(&id)?;
    let ack = state.node.send_action(&session_id, action).await?;
    Ok(Json(ack))
}

pub async fn session_seen(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session_id = parse_session_id(&id)?;
    state.node.mark_seen(&session_id).await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn session_archive(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let session_id = parse_session_id(&id)?;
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
    Ok(Json(json!({ "session": session })))
}

pub async fn session_reopen(
    State(state): State<DoorServerState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session_id = parse_session_id(&id)?;
    let session = state.node.reopen_session(&session_id).await?;
    Ok(Json(json!({ "session": session })))
}

pub async fn search_entries(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> Result<Json<Value>, ApiError> {
    let limit = query
        .limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);
    let entries = state.node.search_entries(&query.q, limit).await?;
    Ok(Json(json!({ "entries": entries })))
}

pub async fn get_scopes(
    State(state): State<DoorServerState>,
) -> Result<Json<ScopesResponse>, ApiError> {
    let scopes = state.node.get_scopes().await?;
    Ok(Json(scopes))
}

pub async fn get_models(
    State(state): State<DoorServerState>,
) -> Result<Json<DraftModelsResponse>, ApiError> {
    let models = state.node.get_models().await?;
    Ok(Json(models))
}

pub async fn folders(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<FoldersQuery>,
) -> Result<Response, ApiError> {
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
    ApiQuery(query): ApiQuery<FileTreeQuery>,
) -> Result<Json<FileTreeResponse>, ApiError> {
    require_non_empty(&query.dir, "dir")?;
    let include_hidden = parse_bool_flag(query.hidden.as_deref());
    let tree = state.node.files_tree(&query.dir, include_hidden).await?;
    Ok(Json(tree))
}

pub async fn files_search(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<FileSearchQuery>,
) -> Result<Json<FileSearchResponse>, ApiError> {
    require_non_empty(&query.root, "root")?;
    Ok(Json(state.node.files_search(&query.root, &query.q).await?))
}

pub async fn files_content(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<FilePathQuery>,
) -> Result<Json<FileContentResponse>, ApiError> {
    require_non_empty(&query.path, "path")?;
    let res = state
        .node
        .files_content(&query.path, query.base_dir.as_deref())
        .await?;
    Ok(Json(res))
}

pub async fn files_raw(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<FilePathQuery>,
) -> Result<Response, ApiError> {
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
    uri: Uri,
) -> Result<Response, ApiError> {
    let mut dirs_to_watch: Vec<String> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut watched_files_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen_files: HashSet<String> = HashSet::new();

    for (key, value) in parse_query_pairs(uri.query()) {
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

    let merged = stream::select_all(streams);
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
    ApiQuery(query): ApiQuery<HashMap<String, String>>,
) -> Result<Json<GitStatusResponse>, ApiError> {
    let dir = query.get("dir").map(String::as_str).unwrap_or("");
    require_non_empty(dir, "dir")?;
    Ok(Json(state.node.git_status(dir).await?))
}

pub async fn git_diff(
    State(state): State<DoorServerState>,
    ApiQuery(query): ApiQuery<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, ApiError> {
    require_non_empty(&query.dir, "dir")?;
    require_non_empty(&query.path, "path")?;
    Ok(Json(state.node.git_diff(&query.dir, &query.path).await?))
}

pub async fn read_blob(
    State(state): State<DoorServerState>,
    Path(sha256): Path<String>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    if !BlobHash::is_valid(&sha256) {
        return Err(ApiError::bad_request(format!("invalid blob hash: {sha256}")));
    }
    let normalized = sha256.to_ascii_lowercase();
    let (bytes, mime_type) = state.node.read_blob(&BlobHash(normalized.clone())).await?;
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
    serve_named_asset(&state, &format!("/assets/{path}"), &req_headers, "public, max-age=3600", false)
}

pub async fn serve_icons_wildcard(
    State(state): State<DoorServerState>,
    Path(path): Path<String>,
    req_headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve_named_asset(&state, &format!("/icons/{path}"), &req_headers, "public, max-age=3600", false)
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
        .event(Event::default().event("ping").data(""));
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
