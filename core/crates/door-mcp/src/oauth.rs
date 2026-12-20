use crate::persistence::{McpPersistence, PersistenceCredentialStore};
use door_proto::{DoorError, DoorResult};
use rmcp::transport::auth::{AuthorizationManager, AuthorizationRequest, OAuthState};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

const OAUTH_CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_CALLBACK_HTTP_BYTES: usize = 16 * 1024;

/// Active OAuth 2.1 browser login flow with a bound localhost callback listener.
pub struct OAuthLoginFlow {
    pub server_name: String,
    pub authorization_url: String,
    pub redirect_uri: String,
    pub callback_future: Pin<Box<dyn Future<Output = DoorResult<()>> + Send>>,
}

impl OAuthLoginFlow {
    pub fn authorization_url(&self) -> &str {
        &self.authorization_url
    }

    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    pub async fn wait_for_completion(self) -> DoorResult<()> {
        self.callback_future.await
    }
}

fn format_error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![err.to_string()];
    let mut current = err.source();
    while let Some(src) = current {
        let s = src.to_string();
        if !s.is_empty() && parts.last().map(String::as_str) != Some(s.as_str()) {
            parts.push(s);
        }
        current = src.source();
    }
    parts.join(": ")
}

/// Starts an OAuth 2.1 PKCE authorization flow for an HTTP MCP server and binds
/// a localhost HTTP listener to capture the redirect callback.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn start_oauth_flow<F, Fut>(
    server_name: String,
    credential_key: String,
    server_url: String,
    redirect_port: u16,
    client_id: Option<String>,
    client_secret: Option<String>,
    cached_challenge: Option<String>,
    persistence: Arc<dyn McpPersistence>,
    refresh_lock: Arc<Mutex<()>>,
    cancel: CancellationToken,
    on_authorized: F,
) -> DoorResult<OAuthLoginFlow>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = DoorResult<()>> + Send + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", redirect_port))
        .await
        .map_err(|err| DoorError::Mcp {
            server: server_name.clone(),
            message: format!(
                "failed to bind OAuth callback listener on 127.0.0.1:{redirect_port}: {err}"
            ),
        })?;
    let actual_port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{actual_port}/callback");

    let mut auth_manager =
        AuthorizationManager::new_allowing_private_addresses(server_url.as_str())
            .await
            .map_err(|err| DoorError::Mcp {
                server: server_name.clone(),
                message: format!(
                    "failed to initialize OAuth manager: {}",
                    format_error_chain(&err)
                ),
            })?;
    auth_manager.set_credential_store(PersistenceCredentialStore::new(
        credential_key,
        persistence,
        refresh_lock,
    ));

    let mut oauth_state = OAuthState::Unauthorized(auth_manager);
    let mut request = AuthorizationRequest::new(redirect_uri.clone()).with_client_name("door");
    if let Some(cid) = client_id.filter(|s| !s.trim().is_empty()) {
        request = request.with_preregistered_client(cid);
        if let Some(secret) = client_secret.filter(|s| !s.trim().is_empty()) {
            request = request.with_client_secret(secret);
        }
    }
    if let Some(challenge) = cached_challenge {
        request = request.with_challenge(challenge);
    }

    oauth_state
        .start_authorization(request)
        .await
        .map_err(|err| DoorError::Mcp {
            server: server_name.clone(),
            message: format!(
                "failed to start OAuth authorization: {}",
                format_error_chain(&err)
            ),
        })?;

    let authorization_url = oauth_state
        .get_authorization_url()
        .await
        .map_err(|err| DoorError::Mcp {
            server: server_name.clone(),
            message: format!(
                "failed to build OAuth authorization URL: {}",
                format_error_chain(&err)
            ),
        })?;

    let flow_server_name = server_name.clone();
    let callback_future: Pin<Box<dyn Future<Output = DoorResult<()>> + Send>> =
        Box::pin(async move {
            let callback_url =
                wait_for_callback_request(&listener, actual_port, &flow_server_name, cancel).await?;

            oauth_state
                .handle_callback_url(&callback_url)
                .await
                .map_err(|err| DoorError::Mcp {
                    server: flow_server_name.clone(),
                    message: format!("OAuth token exchange failed: {}", format_error_chain(&err)),
                })?;

            on_authorized().await
        });

    Ok(OAuthLoginFlow {
        server_name,
        authorization_url,
        redirect_uri,
        callback_future,
    })
}

async fn wait_for_callback_request(
    listener: &TcpListener,
    port: u16,
    server_name: &str,
    cancel: CancellationToken,
) -> DoorResult<String> {
    let deadline = tokio::time::Instant::now() + OAUTH_CALLBACK_TIMEOUT;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(DoorError::Timeout(format!(
                "timed out waiting for OAuth callback for MCP server '{server_name}'"
            )));
        }
        let remaining = deadline - now;

        let accept_res = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(DoorError::Aborted),
            res = tokio::time::timeout(remaining, listener.accept()) => res,
        };

        let (mut stream, _) = match accept_res {
            Ok(Ok(pair)) => pair,
            Ok(Err(err)) => {
                return Err(DoorError::Mcp {
                    server: server_name.to_string(),
                    message: format!("OAuth callback accept failed: {err}"),
                });
            }
            Err(_) => {
                return Err(DoorError::Timeout(format!(
                    "timed out waiting for OAuth callback for MCP server '{server_name}'"
                )));
            }
        };

        let mut buf = vec![0u8; MAX_CALLBACK_HTTP_BYTES];
        let n = match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => continue,
        };

        let request_text = String::from_utf8_lossy(&buf[..n]);
        let first_line = request_text.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");

        if !method.eq_ignore_ascii_case("GET") {
            let _ = write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "Method not allowed.",
            )
            .await;
            continue;
        }

        let path_only = target.split('?').next().unwrap_or("");
        if path_only != "/callback" {
            let _ = write_http_response(&mut stream, "404 Not Found", "Not found.").await;
            continue;
        }

        let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
        if let Some(oauth_err) = extract_query_param(query, "error") {
            let desc = extract_query_param(query, "error_description")
                .map(|d| format!(": {d}"))
                .unwrap_or_default();
            let escaped_err = escape_html(&oauth_err);
            let escaped_desc = escape_html(&desc);
            let _ = write_http_response(
                &mut stream,
                "400 Bad Request",
                &format!(
                    "<html><body><h2>Authorization failed</h2><p>{escaped_err}{escaped_desc}</p></body></html>"
                ),
            )
            .await;
            return Err(DoorError::Mcp {
                server: server_name.to_string(),
                message: format!("OAuth authorization denied ({oauth_err}{desc})"),
            });
        }

        let _ = write_http_response(
            &mut stream,
            "200 OK",
            "<html><body><h2>Authorization complete</h2><p>You can close this window and return to Door.</p></body></html>",
        )
        .await;

        return Ok(format!("http://127.0.0.1:{port}{target}"));
    }
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await
}

fn extract_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_decode_simple(v));
        }
    }
    None
}

fn percent_decode_simple(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Escapes HTML special characters to prevent reflected XSS in browser callback responses.
pub(crate) fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(ch),
        }
    }
    out
}
