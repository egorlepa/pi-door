use crate::config::{expand_tilde_str, format_mcp_tool_name, oauth_credential_key};
use crate::persistence::{McpPersistence, PersistenceCredentialStore};
use door_proto::{ContentBlock, McpServerConfig, ToolDefinition, ToolExposure, ToolOutput};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::model::{
    CallToolResult, ClientCapabilities, ClientConfig, ContentBlock as McpContentBlock,
    Implementation, ResourceContents, Tool as McpTool,
};
use rmcp::service::{Peer, RoleClient, RunningService};
use rmcp::transport::auth::{AuthClient, AuthError, AuthorizationManager};
use rmcp::transport::streamable_http_client::{
    StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
};
use rmcp::transport::TokioChildProcess;
use rmcp::{ClientHandler, serve_client};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;
use tracing::{debug, warn};

const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// Minimal rmcp client handler advertising Door identity.
#[derive(Debug, Default, Clone)]
pub(crate) struct DoorMcpClientHandler;

impl ClientHandler for DoorMcpClientHandler {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new("door", env!("CARGO_PKG_VERSION")),
        )
    }
}

/// Live connection to a single MCP server.
pub(crate) struct McpConnection {
    peer: Peer<RoleClient>,
    service: Mutex<Option<RunningService<RoleClient, DoorMcpClientHandler>>>,
}

impl McpConnection {
    fn new(service: RunningService<RoleClient, DoorMcpClientHandler>) -> Self {
        let peer = service.peer().clone();
        Self {
            peer,
            service: Mutex::new(Some(service)),
        }
    }

    pub(crate) fn peer(&self) -> Peer<RoleClient> {
        self.peer.clone()
    }

    pub(crate) async fn close(&self) {
        let mut guard = self.service.lock().await;
        if let Some(mut svc) = guard.take()
            && let Err(err) = svc.close_with_timeout(CLOSE_TIMEOUT).await
        {
            warn!("failed to close MCP service cleanly: {err}");
        }
    }
}

pub(crate) enum ConnectOutcome {
    Connected {
        connection: Arc<McpConnection>,
        tools: Vec<ToolDefinition>,
    },
    AuthRequired {
        challenge: Option<String>,
        message: String,
    },
    Error(String),
}

/// Connects to an MCP server according to its transport configuration and discovers tools.
pub(crate) async fn connect_server(
    server_name: &str,
    scope: &str,
    config: &McpServerConfig,
    project_cwd: Option<&str>,
    persistence: Arc<dyn McpPersistence>,
    refresh_lock: Arc<Mutex<()>>,
) -> ConnectOutcome {
    match config {
        McpServerConfig::Stdio {
            command,
            args,
            env,
            cwd,
            eager_tools,
            ..
        } => {
            connect_stdio(
                server_name,
                command,
                args,
                env,
                cwd.as_deref().or(project_cwd),
                eager_tools,
            )
            .await
        }
        McpServerConfig::Http {
            url,
            headers,
            oauth,
            eager_tools,
            ..
        } => {
            let credential_key = oauth_credential_key(scope, project_cwd, server_name, url);
            connect_http(
                server_name,
                &credential_key,
                url,
                headers,
                *oauth,
                eager_tools,
                persistence,
                refresh_lock,
            )
            .await
        }
    }
}

async fn connect_stdio(
    server_name: &str,
    command: &str,
    args: &[String],
    env: &HashMap<String, String>,
    cwd: Option<&str>,
    eager_tools: &[String],
) -> ConnectOutcome {
    let expanded_cmd = expand_tilde_str(command);
    let mut cmd = Command::new(&expanded_cmd);
    cmd.args(args);
    cmd.envs(env);
    if let Some(dir) = cwd
        && !dir.trim().is_empty()
    {
        cmd.current_dir(expand_tilde_str(dir));
    }

    let (transport, stderr) = match TokioChildProcess::builder(cmd).stderr(Stdio::piped()).spawn() {
        Ok(pair) => pair,
        Err(err) => {
            return ConnectOutcome::Error(format!(
                "failed to spawn stdio MCP server '{server_name}' ({command}): {err}"
            ));
        }
    };

    if let Some(stderr) = stderr {
        let log_name = server_name.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                debug!(server = %log_name, "mcp stderr: {line}");
            }
        });
    }

    let service = match serve_client(DoorMcpClientHandler, transport).await {
        Ok(svc) => svc,
        Err(err) => {
            return ConnectOutcome::Error(format!(
                "failed to initialize stdio MCP server '{server_name}': {err}"
            ));
        }
    };

    finalize_connection(server_name, service, eager_tools).await
}

#[allow(clippy::too_many_arguments)]
async fn connect_http(
    server_name: &str,
    credential_key: &str,
    url: &str,
    headers: &HashMap<String, String>,
    oauth: bool,
    eager_tools: &[String],
    persistence: Arc<dyn McpPersistence>,
    refresh_lock: Arc<Mutex<()>>,
) -> ConnectOutcome {
    let mut transport_cfg = StreamableHttpClientTransportConfig::with_uri(url);
    let mut custom_headers = HashMap::new();

    for (raw_name, raw_value) in headers {
        let lower = raw_name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "accept" | "mcp-session-id" | "last-event-id"
        ) {
            warn!(
                server = %server_name,
                header = %raw_name,
                "ignoring reserved MCP HTTP header"
            );
            continue;
        }

        if lower == "authorization"
            && !oauth
            && let Some(token) = strip_bearer_prefix(raw_value)
        {
            transport_cfg = transport_cfg.auth_header(token.to_string());
            continue;
        }

        let name = match HeaderName::from_bytes(raw_name.as_bytes()) {
            Ok(n) => n,
            Err(err) => {
                return ConnectOutcome::Error(format!(
                    "invalid HTTP header name '{raw_name}' for server '{server_name}': {err}"
                ));
            }
        };
        let value = match HeaderValue::from_str(raw_value) {
            Ok(v) => v,
            Err(err) => {
                return ConnectOutcome::Error(format!(
                    "invalid HTTP header value for '{raw_name}' on server '{server_name}': {err}"
                ));
            }
        };
        custom_headers.insert(name, value);
    }

    if !custom_headers.is_empty() {
        transport_cfg = transport_cfg.custom_headers(custom_headers);
    }

    let reqwest_client = reqwest::Client::new();

    let has_saved_oauth = !oauth
        && persistence
            .get_oauth_token(credential_key)
            .await
            .ok()
            .flatten()
            .is_some();
    let init_result = if oauth || has_saved_oauth {
        let mut auth_manager = match AuthorizationManager::new_allowing_private_addresses(url).await {
            Ok(mgr) => mgr,
            Err(err) => {
                return ConnectOutcome::Error(format!(
                    "failed to initialize OAuth manager for '{server_name}': {err}"
                ));
            }
        };
        auth_manager.set_credential_store(PersistenceCredentialStore::new(
            credential_key,
            persistence,
            refresh_lock,
        ));

        match auth_manager.initialize_from_store().await {
            Ok(_) => {}
            Err(AuthError::AuthorizationRequired) => {}
            Err(AuthError::TokenRefreshRejected(msg)) => {
                return ConnectOutcome::AuthRequired {
                    challenge: None,
                    message: format!("OAuth refresh token rejected: {msg}"),
                };
            }
            Err(err) => {
                debug!(
                    server = %server_name,
                    "failed to restore cached OAuth credentials, falling back to reactive auth: {err}"
                );
            }
        }

        let auth_client = AuthClient::new(reqwest_client, auth_manager);
        let transport = StreamableHttpClientTransport::with_client(auth_client, transport_cfg);
        serve_client(DoorMcpClientHandler, transport).await
    } else {
        let transport = StreamableHttpClientTransport::with_client(reqwest_client, transport_cfg);
        serve_client(DoorMcpClientHandler, transport).await
    };

    match init_result {
        Ok(service) => finalize_connection(server_name, service, eager_tools).await,
        Err(err) if err.is_authorization_required() => ConnectOutcome::AuthRequired {
            challenge: err.auth_challenge().map(str::to_string),
            message: err.to_string(),
        },
        Err(err) => ConnectOutcome::Error(format!(
            "failed to connect HTTP MCP server '{server_name}': {err}"
        )),
    }
}

async fn finalize_connection(
    server_name: &str,
    mut service: RunningService<RoleClient, DoorMcpClientHandler>,
    eager_tools: &[String],
) -> ConnectOutcome {
    let raw_tools = match service.list_all_tools().await {
        Ok(tools) => tools,
        Err(err) => {
            let is_auth = err.is_authorization_required();
            let challenge = err.auth_challenge().map(str::to_string);
            let _ = service.close_with_timeout(CLOSE_TIMEOUT).await;
            if is_auth {
                return ConnectOutcome::AuthRequired {
                    challenge,
                    message: err.to_string(),
                };
            }
            return ConnectOutcome::Error(format!(
                "connected to MCP server '{server_name}' but tools/list failed: {err}"
            ));
        }
    };

    let eager_set: HashSet<&str> = eager_tools.iter().map(String::as_str).collect();
    let tools = raw_tools
        .iter()
        .map(|tool| {
            let full_name = format_mcp_tool_name(server_name, tool.name.as_ref());
            let is_eager = eager_set.contains("*")
                || eager_set.contains(tool.name.as_ref())
                || eager_set.contains(full_name.as_str());
            map_mcp_tool_to_definition(server_name, tool, is_eager)
        })
        .collect();

    ConnectOutcome::Connected {
        connection: Arc::new(McpConnection::new(service)),
        tools,
    }
}

fn strip_bearer_prefix(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        Some(trimmed[7..].trim())
    } else {
        None
    }
}

/// Converts an rmcp [`McpTool`] into Door's normalized [`ToolDefinition`].
pub fn map_mcp_tool_to_definition(
    server_name: &str,
    tool: &McpTool,
    is_eager: bool,
) -> ToolDefinition {
    let full_name = format_mcp_tool_name(server_name, tool.name.as_ref());
    let description = tool
        .description
        .as_deref()
        .map(str::to_string)
        .unwrap_or_default();
    let parameters = Value::Object((*tool.input_schema).clone());

    ToolDefinition {
        name: full_name,
        description,
        parameters,
        exposure: if is_eager {
            ToolExposure::Eager
        } else {
            ToolExposure::Deferred
        },
        source: format!("mcp:{server_name}"),
    }
}

/// Converts an rmcp [`CallToolResult`] into Door's [`ToolOutput`].
pub fn map_call_tool_result(result: CallToolResult) -> ToolOutput {
    let mut blocks = Vec::with_capacity(result.content.len().max(1));

    for item in result.content {
        match item {
            McpContentBlock::Text(tc) => {
                blocks.push(ContentBlock::Text { text: tc.text });
            }
            McpContentBlock::Image(ic) => {
                blocks.push(ContentBlock::Image {
                    data: Some(ic.data),
                    mime_type: ic.mime_type,
                    blob_hash: None,
                    url: None,
                });
            }
            McpContentBlock::Audio(ac) => {
                blocks.push(ContentBlock::Text {
                    text: format!(
                        "[audio content: mime={}, {} base64 chars]",
                        ac.mime_type,
                        ac.data.len()
                    ),
                });
            }
            McpContentBlock::Resource(er) => match er.resource {
                ResourceContents::TextResourceContents {
                    uri,
                    mime_type,
                    text,
                    ..
                } => {
                    let header = match mime_type {
                        Some(mt) => format!("[resource: {uri} ({mt})]\n{text}"),
                        None => format!("[resource: {uri}]\n{text}"),
                    };
                    blocks.push(ContentBlock::Text { text: header });
                }
                ResourceContents::BlobResourceContents {
                    uri,
                    mime_type,
                    blob,
                    ..
                } => {
                    if let Some(mt) = mime_type.as_deref()
                        && mt.starts_with("image/")
                    {
                        blocks.push(ContentBlock::Image {
                            data: Some(blob),
                            mime_type: mt.to_string(),
                            blob_hash: None,
                            url: None,
                        });
                        continue;
                    }
                    let mt = mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
                    blocks.push(ContentBlock::Text {
                        text: format!(
                            "[binary resource: {uri} (mime={mt}, {} base64 chars)]",
                            blob.len()
                        ),
                    });
                }
                _ => {
                    blocks.push(ContentBlock::Text {
                        text: "[unsupported embedded resource]".to_string(),
                    });
                }
            },
            McpContentBlock::ResourceLink(res) => {
                let mut desc = format!("[resource link: {} ({})", res.name, res.uri);
                if let Some(mt) = res.mime_type {
                    desc.push_str(&format!(", mime={mt}"));
                }
                desc.push(')');
                if let Some(d) = res.description {
                    desc.push_str(&format!(" - {d}"));
                }
                desc.push(']');
                blocks.push(ContentBlock::Text { text: desc });
            }
            _ => {
                blocks.push(ContentBlock::Text {
                    text: "[unsupported MCP content block]".to_string(),
                });
            }
        }
    }

    if blocks.is_empty()
        && let Some(structured) = &result.structured_content
    {
        let rendered = serde_json::to_string_pretty(structured)
            .unwrap_or_else(|_| structured.to_string());
        blocks.push(ContentBlock::Text { text: rendered });
    }

    ToolOutput {
        content: blocks,
        is_error: result.is_error.unwrap_or(false),
        details: result.structured_content,
    }
}
