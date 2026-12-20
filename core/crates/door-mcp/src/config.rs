use door_proto::{DoorError, DoorResult, McpFileConfig, McpServerConfig};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

/// Normalizes an MCP tool name into `mcp__<server>__<tool>`.
pub fn format_mcp_tool_name(server: &str, tool: &str) -> String {
    format!("mcp__{server}__{tool}")
}

/// Parses a normalized MCP tool name `mcp__<server>__<tool>` into `(server, tool)`.
pub fn parse_mcp_tool_name(full_name: &str) -> Option<(&str, &str)> {
    let rest = full_name.strip_prefix("mcp__")?;
    let (server, tool) = rest.split_once("__")?;
    if server.is_empty() || tool.is_empty() {
        return None;
    }
    Some((server, tool))
}

/// Canonicalizes a project working directory path for consistent trust and map keys.
pub fn normalize_project_path(cwd: &str) -> String {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(canon) = std::fs::canonicalize(trimmed) {
        return canon.to_string_lossy().into_owned();
    }
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_string()
    } else {
        stripped.to_string()
    }
}

/// Merges a base [`McpFileConfig`] with additional configs (e.g. `mcp.d/*.toml`).
/// Later entries with the same server name override earlier ones.
pub fn merge_mcp_configs(
    base: McpFileConfig,
    extras: impl IntoIterator<Item = McpFileConfig>,
) -> HashMap<String, McpServerConfig> {
    let mut merged = base.servers;
    for extra in extras {
        merged.extend(extra.servers);
    }
    merged
}

/// Raw JSON representation accepted in project `.mcp.json` files.
/// Supports standard `mcpServers` as well as Door's `servers` key.
#[derive(Debug, Deserialize)]
struct RawProjectMcpFile {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: HashMap<String, RawProjectServerEntry>,
    #[serde(default)]
    servers: HashMap<String, RawProjectServerEntry>,
}

#[derive(Debug, Deserialize)]
struct RawProjectServerEntry {
    #[serde(default, alias = "type")]
    transport: Option<String>,
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    cwd: Option<String>,
    url: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    oauth: bool,
    #[serde(default, alias = "oauthRedirectPort")]
    oauth_redirect_port: Option<u16>,
    #[serde(default, alias = "eagerTools")]
    eager_tools: Vec<String>,
    #[serde(default)]
    disabled: bool,
}

impl RawProjectServerEntry {
    fn into_config(self, server_name: &str) -> DoorResult<McpServerConfig> {
        let inferred_kind = match self.transport.as_deref() {
            Some("stdio") => "stdio",
            Some("http" | "streamable-http" | "streamableHttp" | "streamable_http") => "http",
            Some(other) => {
                return Err(DoorError::InvalidArgument(format!(
                    "unsupported MCP transport '{other}' for server '{server_name}'"
                )));
            }
            None => {
                if self.url.is_some() {
                    "http"
                } else if self.command.is_some() {
                    "stdio"
                } else {
                    return Err(DoorError::InvalidArgument(format!(
                        "MCP server '{server_name}' must specify either 'command' (stdio) or 'url' (http)"
                    )));
                }
            }
        };

        match inferred_kind {
            "stdio" => {
                let command = self.command.ok_or_else(|| {
                    DoorError::InvalidArgument(format!(
                        "stdio MCP server '{server_name}' is missing required field 'command'"
                    ))
                })?;
                Ok(McpServerConfig::Stdio {
                    command,
                    args: self.args,
                    env: self.env,
                    cwd: self.cwd,
                    eager_tools: self.eager_tools,
                    disabled: self.disabled,
                })
            }
            "http" => {
                let url = self.url.ok_or_else(|| {
                    DoorError::InvalidArgument(format!(
                        "http MCP server '{server_name}' is missing required field 'url'"
                    ))
                })?;
                Ok(McpServerConfig::Http {
                    url,
                    headers: self.headers,
                    oauth: self.oauth,
                    oauth_redirect_port: self.oauth_redirect_port,
                    eager_tools: self.eager_tools,
                    disabled: self.disabled,
                })
            }
            _ => unreachable!(),
        }
    }
}

/// Parses a project `.mcp.json` file body into normalized [`McpServerConfig`] entries.
pub fn parse_project_mcp_json(raw: &str) -> DoorResult<HashMap<String, McpServerConfig>> {
    let parsed: RawProjectMcpFile = serde_json::from_str(raw)?;
    let mut combined = parsed.mcp_servers;
    combined.extend(parsed.servers);

    let mut out = HashMap::with_capacity(combined.len());
    for (name, entry) in combined {
        if name.trim().is_empty() {
            return Err(DoorError::InvalidArgument(
                "MCP server name in .mcp.json cannot be empty".to_string(),
            ));
        }
        let cfg = entry.into_config(&name)?;
        out.insert(name, cfg);
    }
    Ok(out)
}

/// Loads `<cwd>/.mcp.json` if present. Returns `Ok(None)` when the file does not exist.
pub fn load_project_mcp_json(cwd: &Path) -> DoorResult<Option<HashMap<String, McpServerConfig>>> {
    let path = cwd.join(".mcp.json");
    match std::fs::read_to_string(&path) {
        Ok(raw) => parse_project_mcp_json(&raw).map(Some),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(DoorError::Io(err)),
    }
}

/// Returns the short transport label used in [`door_proto::McpServerStatus`].
pub fn transport_label(config: &McpServerConfig) -> &'static str {
    match config {
        McpServerConfig::Stdio { .. } => "stdio",
        McpServerConfig::Http { .. } => "http",
    }
}

/// Normalizes an HTTP MCP server URL for deterministic OAuth credential keying.
pub fn normalize_server_url(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed) {
        parsed.set_fragment(None);
        let path = parsed.path().trim_end_matches('/').to_string();
        parsed.set_path(&path);
        return parsed.to_string().trim_end_matches('/').to_string();
    }
    trimmed.trim_end_matches('/').to_string()
}

/// Builds a scope- and URL-namespaced OAuth credential key so a project server can
/// never inherit or overwrite tokens belonging to a global server or another project/URL.
///
/// Format:
/// - Global: `global::<server_name>::<normalized_url>`
/// - Project: `project::<normalized_cwd>::<server_name>::<normalized_url>`
pub fn oauth_credential_key(
    scope: &str,
    project_cwd: Option<&str>,
    server_name: &str,
    server_url: &str,
) -> String {
    let norm_url = normalize_server_url(server_url);
    if scope == "project" {
        let norm_cwd = project_cwd.map(normalize_project_path).unwrap_or_default();
        format!("project::{norm_cwd}::{server_name}::{norm_url}")
    } else {
        format!("global::{server_name}::{norm_url}")
    }
}
