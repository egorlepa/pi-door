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
#[derive(Deserialize)]
struct RawProjectMcpFile {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: HashMap<String, RawProjectServerEntry>,
    #[serde(default)]
    servers: HashMap<String, RawProjectServerEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum DirectToolsField {
    Flag(bool),
    List(Vec<String>),
}

#[derive(Deserialize)]
struct RawOAuthObject {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default, alias = "redirectPort", alias = "callbackPort", alias = "port")]
    redirect_port: Option<u16>,
    #[serde(default, alias = "clientId")]
    client_id: Option<String>,
    #[serde(default, alias = "clientSecret")]
    client_secret: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OAuthField {
    Flag(bool),
    Object(RawOAuthObject),
}

#[derive(Deserialize)]
struct RawProjectServerEntry {
    #[serde(default, alias = "type")]
    transport: Option<String>,
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    cwd: Option<String>,
    #[serde(default, alias = "httpUrl")]
    url: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    oauth: Option<OAuthField>,
    #[serde(default)]
    auth: Option<String>,
    #[serde(default, alias = "bearerToken", alias = "bearer_token")]
    bearer_token: Option<String>,
    #[serde(default, alias = "bearerTokenEnv", alias = "bearer_token_env")]
    bearer_token_env: Option<String>,
    #[serde(default, alias = "oauthRedirectPort")]
    oauth_redirect_port: Option<u16>,
    #[serde(default, alias = "oauthClientId")]
    oauth_client_id: Option<String>,
    #[serde(default, alias = "oauthClientSecret")]
    oauth_client_secret: Option<String>,
    #[serde(default, alias = "eagerTools")]
    eager_tools: Vec<String>,
    #[serde(default, rename = "directTools")]
    direct_tools: Option<DirectToolsField>,
    #[serde(default)]
    disabled: bool,
}

fn run_secret_command(cmd: &str) -> Option<String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let output = std::process::Command::new("sh")
        .arg("-c")
        .arg(trimmed)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let val = text.trim().to_string();
    (!val.is_empty()).then_some(val)
}

fn resolve_config_value(input: &str, allow_commands: bool) -> String {
    if allow_commands {
        let trimmed = input.trim();
        if let Some(cmd) = trimmed.strip_prefix('!') {
            if let Some(val) = run_secret_command(cmd) {
                return val;
            }
            return String::new();
        }
        if let Some(rest) = strip_bearer_prefix(trimmed)
            && let Some(cmd) = rest.strip_prefix('!')
        {
            return run_secret_command(cmd)
                .map(|val| format!("Bearer {val}"))
                .unwrap_or_default();
        }
    }
    expand_env_placeholders(input)
}

fn expand_env_placeholders(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find('}') {
            let var_name = &after[..end];
            if !var_name.is_empty()
                && var_name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && let Ok(val) = std::env::var(var_name)
            {
                out.push_str(&val);
            } else {
                out.push_str(&rest[start..start + 2 + end + 1]);
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

pub(crate) fn strip_bearer_prefix(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        Some(trimmed[7..].trim())
    } else {
        None
    }
}

pub(crate) fn expand_tilde_str(raw: &str) -> String {
    door_proto::expand_home(raw.trim())
        .to_string_lossy()
        .into_owned()
}

impl RawProjectServerEntry {
    fn into_config(mut self, server_name: &str, allow_commands: bool) -> DoorResult<McpServerConfig> {
        if let Some(direct) = self.direct_tools.take() {
            match direct {
                DirectToolsField::Flag(true) => {
                    if !self.eager_tools.iter().any(|t| t == "*") {
                        self.eager_tools.push("*".to_string());
                    }
                }
                DirectToolsField::Flag(false) => {}
                DirectToolsField::List(items) => {
                    self.eager_tools.extend(items);
                }
            }
        }

        let inferred_kind = match self.transport.as_deref() {
            Some("stdio") => "stdio",
            Some("http" | "streamable-http" | "streamableHttp" | "streamable_http" | "sse") => {
                "http"
            }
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
                let env = self
                    .env
                    .into_iter()
                    .map(|(k, v)| (k, resolve_config_value(&v, allow_commands)))
                    .collect();
                let args = self
                    .args
                    .into_iter()
                    .map(|a| expand_tilde_str(&expand_env_placeholders(&a)))
                    .collect();
                Ok(McpServerConfig::Stdio {
                    command: expand_tilde_str(&expand_env_placeholders(&command)),
                    args,
                    env,
                    cwd: self.cwd.map(|c| expand_tilde_str(&expand_env_placeholders(&c))),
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
                let auth_mode = self
                    .auth
                    .as_deref()
                    .map(|a| a.trim().to_ascii_lowercase());
                let (oauth_enabled, oauth_obj_port, oauth_obj_client_id, oauth_obj_client_secret) =
                    match self.oauth {
                        Some(OAuthField::Flag(flag)) => (flag, None, None, None),
                        Some(OAuthField::Object(obj)) => (
                            obj.enabled.unwrap_or(true),
                            obj.redirect_port,
                            obj.client_id,
                            obj.client_secret,
                        ),
                        None => (false, None, None, None),
                    };
                let oauth = oauth_enabled || matches!(auth_mode.as_deref(), Some("oauth"));
                let oauth_redirect_port = self.oauth_redirect_port.or(oauth_obj_port);
                let oauth_client_id = self
                    .oauth_client_id
                    .or(oauth_obj_client_id)
                    .map(|v| expand_env_placeholders(&v))
                    .filter(|v| !v.trim().is_empty());
                let oauth_client_secret = self
                    .oauth_client_secret
                    .or(oauth_obj_client_secret)
                    .map(|v| resolve_config_value(&v, allow_commands))
                    .filter(|v| !v.trim().is_empty());
                let mut headers: HashMap<String, String> = self
                    .headers
                    .into_iter()
                    .filter_map(|(k, v)| {
                        let resolved = resolve_config_value(&v, allow_commands);
                        (!resolved.is_empty()).then_some((k, resolved))
                    })
                    .collect();
                let has_auth_header = headers
                    .keys()
                    .any(|k| k.eq_ignore_ascii_case("authorization"));
                if !has_auth_header {
                    let token = self
                        .bearer_token
                        .map(|t| resolve_config_value(&t, allow_commands))
                        .filter(|t| !t.trim().is_empty())
                        .or_else(|| {
                            self.bearer_token_env
                                .as_deref()
                                .and_then(|env_name| std::env::var(env_name).ok())
                                .filter(|t| !t.trim().is_empty())
                        });
                    if let Some(tok) = token {
                        let header_val = if strip_bearer_prefix(&tok).is_some() {
                            tok
                        } else {
                            format!("Bearer {tok}")
                        };
                        headers.insert("Authorization".to_string(), header_val);
                    }
                }
                Ok(McpServerConfig::Http {
                    url: expand_env_placeholders(&url),
                    headers,
                    oauth,
                    oauth_redirect_port,
                    oauth_client_id,
                    oauth_client_secret,
                    eager_tools: self.eager_tools,
                    disabled: self.disabled,
                })
            }
            _ => unreachable!(),
        }
    }
}

fn parse_mcp_json_inner(
    raw: &str,
    allow_commands: bool,
) -> DoorResult<HashMap<String, McpServerConfig>> {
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
        let cfg = entry.into_config(&name, allow_commands)?;
        out.insert(name, cfg);
    }
    Ok(out)
}

/// Parses a project `.mcp.json` file body into normalized [`McpServerConfig`] entries.
/// Never executes `!command` directives since project files may be untrusted.
pub fn parse_project_mcp_json(raw: &str) -> DoorResult<HashMap<String, McpServerConfig>> {
    parse_mcp_json_inner(raw, false)
}

/// Parses a user-owned JSON MCP config (`~/.config/door/mcp.d/*.json` or scope `mcp_files`),
/// resolving `!command` secret lookups in addition to `${ENV_VAR}` placeholders.
pub fn parse_trusted_mcp_json(raw: &str) -> DoorResult<HashMap<String, McpServerConfig>> {
    parse_mcp_json_inner(raw, true)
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

/// Loads a single user-owned MCP config file (`.toml` or `.json`).
/// JSON files use [`parse_trusted_mcp_json`] (`!command` and `${ENV_VAR}` resolution).
pub fn load_trusted_mcp_file(path: &Path) -> DoorResult<McpFileConfig> {
    let raw = std::fs::read_to_string(path)?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase);
    if ext.as_deref() == Some("json") {
        let servers = parse_trusted_mcp_json(&raw)?;
        Ok(McpFileConfig { servers })
    } else {
        toml::from_str(&raw).map_err(|err| {
            DoorError::InvalidArgument(format!(
                "failed to parse MCP config {}: {err}",
                path.display()
            ))
        })
    }
}

/// Loads and merges global MCP server configs from `mcp.toml` and `mcp.d/*.{toml,json}`
/// in lexicographical filename order. Missing files/directories yield an empty map.
pub fn load_global_mcp_configs(
    mcp_file: &Path,
    mcp_dir: &Path,
) -> DoorResult<HashMap<String, McpServerConfig>> {
    let base = if mcp_file.exists() {
        load_trusted_mcp_file(mcp_file)?
    } else {
        McpFileConfig::default()
    };

    let mut extras = Vec::new();
    if mcp_dir.is_dir() {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(mcp_dir)? {
            let path = entry?.path();
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase);
            if path.is_file() && matches!(ext.as_deref(), Some("toml" | "json")) {
                files.push(path);
            }
        }
        files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));

        for path in files {
            extras.push(load_trusted_mcp_file(&path)?);
        }
    }

    Ok(merge_mcp_configs(base, extras))
}
