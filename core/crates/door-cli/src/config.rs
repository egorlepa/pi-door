use anyhow::{Context, Result};
use door_ext::LuaExtCatalog;
use door_llm::ModelCatalog;
use door_mcp::{merge_mcp_configs, parse_trusted_mcp_json};
use door_proto::{DoorConfig, DoorPaths, McpFileConfig, McpServerConfig, ScopesConfig};
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{debug, warn};

pub const STARTER_CONFIG_TOML: &str = include_str!("../../../examples/config.toml");
pub const STARTER_PROVIDERS_TOML: &str = include_str!("../../../examples/providers.toml");
pub const STARTER_SCOPES_TOML: &str = include_str!("../../../examples/scopes.toml");
pub const STARTER_MCP_TOML: &str = include_str!("../../../examples/mcp.toml");

pub struct LoadedConfig {
    pub config: DoorConfig,
    pub catalog: ModelCatalog,
    pub scopes: ScopesConfig,
    pub mcp_servers: HashMap<String, McpServerConfig>,
    pub ext_catalog: Arc<LuaExtCatalog>,
}

pub fn load_all(paths: &DoorPaths) -> Result<LoadedConfig> {
    let config = load_door_config(&paths.config_file())?;
    let catalog = load_model_catalog(&paths.providers_file())?;
    let scopes = load_scopes_config(&paths.scopes_file())?;
    let mcp_servers = load_mcp_configs(&paths.mcp_file(), &paths.mcp_dir())?;
    let ext_catalog = load_ext_catalog(&paths.hooks_dir(), config.hooks.enabled);

    Ok(LoadedConfig {
        config,
        catalog,
        scopes,
        mcp_servers,
        ext_catalog,
    })
}

fn load_toml_or_default<T: DeserializeOwned + Default>(
    path: &Path,
    missing_msg: &str,
) -> Result<T> {
    if !path.exists() {
        debug!(path = %path.display(), "{missing_msg}");
        return Ok(T::default());
    }
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read {}", path.display()))?;
    toml::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
}

fn ext_lower(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
}

pub fn load_door_config(path: &Path) -> Result<DoorConfig> {
    load_toml_or_default(path, "config.toml not found; using defaults")
}

pub fn load_model_catalog(path: &Path) -> Result<ModelCatalog> {
    if !path.exists() {
        debug!(
            path = %path.display(),
            "providers.toml not found; using default magpie catalog"
        );
        return Ok(ModelCatalog::default_magpie());
    }
    ModelCatalog::from_toml_file(path)
        .with_context(|| format!("failed to load {}", path.display()))
}

pub fn load_scopes_config(path: &Path) -> Result<ScopesConfig> {
    load_toml_or_default(path, "scopes.toml not found; using empty scopes")
}

pub fn load_mcp_configs(
    mcp_file: &Path,
    mcp_dir: &Path,
) -> Result<HashMap<String, McpServerConfig>> {
    let base: McpFileConfig =
        load_toml_or_default(mcp_file, "mcp.toml not found; using empty MCP config")?;

    let mut extras = Vec::new();
    if mcp_dir.is_dir() {
        let mut files = Vec::new();
        for entry in fs::read_dir(mcp_dir)
            .with_context(|| format!("failed to read directory {}", mcp_dir.display()))?
        {
            let path = entry?.path();
            if path.is_file() && matches!(ext_lower(&path).as_deref(), Some("toml" | "json")) {
                files.push(path);
            }
        }
        files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));

        for path in files {
            extras.push(load_single_mcp_file(&path)?);
        }
    }

    Ok(merge_mcp_configs(base, extras))
}

pub fn load_single_mcp_file(path: &Path) -> Result<McpFileConfig> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read {}", path.display()))?;
    if ext_lower(path).as_deref() == Some("json") {
        let servers = parse_trusted_mcp_json(&raw)
            .with_context(|| format!("failed to parse {}", path.display()))?;
        Ok(McpFileConfig { servers })
    } else {
        toml::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
    }
}

pub fn load_scope_mcp_configs(
    config_dir: &Path,
    scopes: &ScopesConfig,
) -> Result<HashMap<String, McpServerConfig>> {
    let mut merged = HashMap::new();
    for scope in &scopes.scopes {
        for raw_file in &scope.mcp_files {
            let trimmed = raw_file.trim();
            if trimmed.is_empty() {
                continue;
            }
            let expanded = door_tools::expand_home(trimmed);
            let path = if expanded.is_relative() {
                config_dir.join(expanded)
            } else {
                expanded
            };
            if path.is_file() {
                merged.extend(load_single_mcp_file(&path)?.servers);
            }
        }
    }
    Ok(merged)
}

pub fn load_ext_catalog(hooks_dir: &Path, enabled: bool) -> Arc<LuaExtCatalog> {
    let catalog = Arc::new(LuaExtCatalog::new(hooks_dir));
    if !enabled {
        debug!("Lua hooks disabled in config.toml");
        return catalog;
    }
    match catalog.reload() {
        Ok(count) if count > 0 => {
            debug!(count, dir = %hooks_dir.display(), "loaded Lua hooks");
        }
        Ok(_) => {}
        Err(err) => {
            warn!(
                dir = %hooks_dir.display(),
                error = %err,
                "failed to load Lua hooks; continuing without hooks"
            );
        }
    }
    catalog
}

/// Resolves the static UI bundle directory with precedence:
/// 1. CLI `--ui-dir` override
/// 2. `config.server.ui_dist_dir`
/// 3. Auto-detected `./core/dist-ui`, `./dist-ui`, or `<exe_dir>/../../dist-ui`
pub fn resolve_ui_dist_dir(
    cli_override: Option<&Path>,
    config_value: Option<&Path>,
    cwd: &Path,
    exe_path: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(path) = cli_override.or(config_value) {
        return Some(door_tools::expand_home(&path.to_string_lossy()));
    }

    let mut candidates = vec![cwd.join("core").join("dist-ui"), cwd.join("dist-ui")];
    if let Some(exe_dir) = exe_path.and_then(Path::parent) {
        candidates.push(exe_dir.join("..").join("..").join("dist-ui"));
        candidates.push(exe_dir.join("..").join("dist-ui"));
    }

    candidates
        .iter()
        .find(|c| c.is_dir() && (c.join("index.html").is_file() || c.join("workspace.html").is_file()))
        .or_else(|| candidates.iter().find(|c| c.is_dir()))
        .map(|c| fs::canonicalize(c).unwrap_or_else(|_| c.clone()))
}
