use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WireProtocol {
    AnthropicMessages,
    OpenaiResponses,
    OpenaiCompletions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DoorConfig {
    pub node_id: String,
    pub default_provider: String,
    pub default_model: String,
    pub default_thinking_level: String,
    pub enabled_models: Vec<String>,
    pub per_model_thinking: HashMap<String, String>,
    pub model_aliases: HashMap<String, String>,
    pub session_eviction_secs: u64,
    pub server: ServerConfig,
    pub output_guard: OutputGuardConfig,
    pub compaction: CompactionConfig,
    pub auto_title: AutoTitleConfig,
    pub web_search: WebSearchConfig,
    pub subagent: SubagentConfig,
    pub background: BackgroundConfig,
    pub hooks: HooksConfig,
    pub mcp: McpConfig,
}

impl Default for DoorConfig {
    fn default() -> Self {
        Self {
            node_id: "local".to_string(),
            default_provider: "magpie".to_string(),
            default_model: "agy-cli/gemini-2.5-pro".to_string(),
            default_thinking_level: "high".to_string(),
            enabled_models: Vec::new(),
            per_model_thinking: HashMap::new(),
            model_aliases: HashMap::new(),
            session_eviction_secs: 1800,
            server: ServerConfig::default(),
            output_guard: OutputGuardConfig::default(),
            compaction: CompactionConfig::default(),
            auto_title: AutoTitleConfig::default(),
            web_search: WebSearchConfig::default(),
            subagent: SubagentConfig::default(),
            background: BackgroundConfig::default(),
            hooks: HooksConfig::default(),
            mcp: McpConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub lan_host: Option<String>,
    pub allowed_hosts: Vec<String>,
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    pub ui_dist_dir: Option<PathBuf>,
    pub vapid_subject: String,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 7700,
            lan_host: None,
            allowed_hosts: Vec::new(),
            tls_cert: None,
            tls_key: None,
            ui_dist_dir: None,
            vapid_subject: "https://github.com/egorlepa/pi-door".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct OutputGuardConfig {
    pub max_bytes: usize,
    pub max_lines: usize,
    pub mcp_max_bytes: usize,
    pub exempt_tools: Vec<String>,
}

impl Default for OutputGuardConfig {
    fn default() -> Self {
        Self {
            max_bytes: 32 * 1024,
            max_lines: 600,
            mcp_max_bytes: 20 * 1024,
            exempt_tools: vec![
                "agent_spawn".to_string(),
                "agent_send".to_string(),
                "agent_list".to_string(),
                "skill".to_string(),
                "tool_search".to_string(),
            ],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CompactionConfig {
    pub enabled: bool,
    pub reserve_tokens: usize,
    pub keep_recent_tokens: usize,
    pub auto_trigger_percent: f64,
}

impl Default for CompactionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            reserve_tokens: 16_384,
            keep_recent_tokens: 20_000,
            auto_trigger_percent: 85.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AutoTitleConfig {
    pub enabled: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub max_input_chars: usize,
    pub max_transcript_chars: usize,
    pub max_tokens: u32,
    pub timeout_ms: u64,
}

impl Default for AutoTitleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: None,
            model: None,
            max_input_chars: 1000,
            max_transcript_chars: 8000,
            max_tokens: 256,
            timeout_ms: 15_000,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct WebSearchConfig {
    pub enabled: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SubagentConfig {
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_thinking_level: Option<String>,
    pub max_result_bytes: usize,
    pub max_concurrent: usize,
}

impl Default for SubagentConfig {
    fn default() -> Self {
        Self {
            default_provider: None,
            default_model: None,
            default_thinking_level: None,
            max_result_bytes: 0,
            max_concurrent: 16,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct BackgroundConfig {
    pub auto_background_secs: u64,
    pub default_timeout_secs: u64,
    pub monitor_batch_ms: u64,
    pub monitor_max_events_per_min: usize,
}

impl Default for BackgroundConfig {
    fn default() -> Self {
        Self {
            auto_background_secs: 60,
            default_timeout_secs: 1800,
            monitor_batch_ms: 500,
            monitor_max_events_per_min: 30,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct HooksConfig {
    pub enabled: bool,
    pub timeout_ms: u64,
}

impl Default for HooksConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            timeout_ms: 5000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct McpConfig {
    /// Expose deferred MCP resource tools (`list_mcp_resources`,
    /// `list_mcp_resource_templates`, `read_mcp_resource`) to sessions.
    pub expose_resources: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ProvidersConfig {
    pub providers: HashMap<String, ProviderConfig>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProviderConfig {
    pub base_url: String,
    pub default_protocol: WireProtocol,
    pub api_key_env: Option<String>,
    pub api_key_cmd: Option<Vec<String>>,
    pub headers: HashMap<String, String>,
    pub supports_mid_convo_system_messages: bool,
    pub discover_models: bool,
    pub protocol_routes: Vec<ProtocolRoute>,
    pub models: Vec<ModelConfig>,
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            base_url: "http://127.0.0.1:3425".to_string(),
            default_protocol: WireProtocol::OpenaiCompletions,
            api_key_env: None,
            api_key_cmd: None,
            headers: HashMap::new(),
            supports_mid_convo_system_messages: true,
            discover_models: true,
            protocol_routes: Vec::new(),
            models: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtocolRoute {
    pub pattern: String,
    pub protocol: WireProtocol,
    pub base_url: Option<String>,
    pub reasoning: Option<bool>,
    pub thinking_levels: Option<Vec<String>>,
    pub context_window: Option<usize>,
    pub max_tokens: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelConfig {
    pub id: String,
    pub name: Option<String>,
    pub protocol: Option<WireProtocol>,
    pub base_url: Option<String>,
    #[serde(default)]
    pub reasoning: bool,
    pub thinking_levels: Option<Vec<String>>,
    pub context_window: Option<usize>,
    pub max_tokens: Option<u32>,
    pub input_cost_per_million: Option<f64>,
    pub output_cost_per_million: Option<f64>,
    pub cache_read_cost_per_million: Option<f64>,
    pub cache_write_cost_per_million: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ScopesConfig {
    pub scopes: Vec<ScopeConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScopeConfig {
    pub id: String,
    pub label: String,
    pub roots: Vec<String>,
    #[serde(default)]
    pub is_general: bool,
    #[serde(default)]
    pub skills_dirs: Vec<String>,
    #[serde(default)]
    pub agents_dirs: Vec<String>,
    #[serde(default)]
    pub mcp_files: Vec<String>,
    pub system_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct McpFileConfig {
    pub servers: HashMap<String, McpServerConfig>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "transport", rename_all = "kebab-case")]
pub enum McpServerConfig {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
        cwd: Option<String>,
        #[serde(default)]
        eager_tools: Vec<String>,
        #[serde(default)]
        disabled: bool,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
        #[serde(default)]
        oauth: bool,
        oauth_redirect_port: Option<u16>,
        #[serde(default)]
        oauth_client_id: Option<String>,
        #[serde(default)]
        oauth_client_secret: Option<String>,
        #[serde(default)]
        eager_tools: Vec<String>,
        #[serde(default)]
        disabled: bool,
    },
}

impl McpServerConfig {
    pub fn is_disabled(&self) -> bool {
        match self {
            McpServerConfig::Stdio { disabled, .. } => *disabled,
            McpServerConfig::Http { disabled, .. } => *disabled,
        }
    }

    pub fn eager_tools(&self) -> &[String] {
        match self {
            McpServerConfig::Stdio { eager_tools, .. } => eager_tools,
            McpServerConfig::Http { eager_tools, .. } => eager_tools,
        }
    }
}

#[derive(Debug, Clone)]
pub struct DoorPaths {
    pub config_dir: PathBuf,
    pub data_dir: PathBuf,
    pub runtime_dir: PathBuf,
}

impl DoorPaths {
    pub fn from_dirs(config_dir: PathBuf, data_dir: PathBuf, runtime_dir: PathBuf) -> Self {
        Self {
            config_dir,
            data_dir,
            runtime_dir,
        }
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("door.db")
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.data_dir.join("blobs")
    }

    pub fn config_file(&self) -> PathBuf {
        self.config_dir.join("config.toml")
    }

    pub fn providers_file(&self) -> PathBuf {
        self.config_dir.join("providers.toml")
    }

    pub fn scopes_file(&self) -> PathBuf {
        self.config_dir.join("scopes.toml")
    }

    pub fn mcp_file(&self) -> PathBuf {
        self.config_dir.join("mcp.toml")
    }

    pub fn mcp_dir(&self) -> PathBuf {
        self.config_dir.join("mcp.d")
    }

    pub fn hooks_dir(&self) -> PathBuf {
        self.config_dir.join("hooks")
    }


    pub fn agents_dir(&self) -> PathBuf {
        self.config_dir.join("agents")
    }

}

impl std::fmt::Debug for ProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderConfig")
            .field("base_url", &self.base_url)
            .field("default_protocol", &self.default_protocol)
            .field("api_key_env", &self.api_key_env)
            .field("api_key_cmd_set", &self.api_key_cmd.is_some())
            .field("headers_count", &self.headers.len())
            .field("supports_mid_convo_system_messages", &self.supports_mid_convo_system_messages)
            .field("discover_models", &self.discover_models)
            .field("protocol_routes_count", &self.protocol_routes.len())
            .field("models_count", &self.models.len())
            .finish()
    }
}

impl std::fmt::Debug for McpServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            McpServerConfig::Stdio { command, args, env, cwd, eager_tools, disabled } => f
                .debug_struct("McpServerConfig::Stdio")
                .field("command", command)
                .field("args", args)
                .field("env_keys", &env.keys().collect::<Vec<_>>())
                .field("cwd", cwd)
                .field("eager_tools", eager_tools)
                .field("disabled", disabled)
                .finish(),
            McpServerConfig::Http {
                url,
                headers,
                oauth,
                oauth_redirect_port,
                oauth_client_id,
                oauth_client_secret,
                eager_tools,
                disabled,
            } => f
                .debug_struct("McpServerConfig::Http")
                .field("url", url)
                .field("headers_count", &headers.len())
                .field("oauth", oauth)
                .field("oauth_redirect_port", oauth_redirect_port)
                .field("oauth_client_id", oauth_client_id)
                .field("has_oauth_client_secret", &oauth_client_secret.is_some())
                .field("eager_tools", eager_tools)
                .field("disabled", disabled)
                .finish(),
        }
    }
}
