use clap::{Args, Parser, Subcommand, ValueEnum};
use door_proto::DoorPaths;
use std::path::{Path, PathBuf};

#[derive(Debug, Parser)]
#[command(
    name = "door",
    version,
    about = "Door agent runtime and HTTP/SSE server"
)]
pub struct Cli {
    /// Override configuration directory (default: $XDG_CONFIG_HOME/door or ~/.config/door)
    #[arg(long, global = true, env = "DOOR_CONFIG_DIR", value_name = "PATH")]
    pub config_dir: Option<PathBuf>,

    /// Override data directory (default: $XDG_DATA_HOME/door or ~/.local/share/door)
    #[arg(long, global = true, env = "DOOR_DATA_DIR", value_name = "PATH")]
    pub data_dir: Option<PathBuf>,

    /// Tracing log level filter (e.g. error, warn, info, debug, trace)
    #[arg(
        long,
        global = true,
        env = "DOOR_LOG_LEVEL",
        default_value = "info",
        value_name = "LEVEL"
    )]
    pub log_level: String,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Start the Door HTTP/SSE daemon and session runtime
    Serve(ServeArgs),
    /// Schedule, inspect, or cancel a checkpointed graceful restart of a running `door serve` daemon
    Restart(RestartArgs),
    /// Run a single headless agent turn and stream output to stdout
    Run(RunArgs),
    /// List local and federated peer nodes reported by the running daemon
    Nodes(NodesArgs),
    /// Manage global and project MCP servers and OAuth credentials
    Mcp {
        #[command(subcommand)]
        command: McpCommand,
    },
    /// Export a session's active branch as JSONL or Markdown
    Export(ExportArgs),
    /// List sessions or run FTS5 full-text search across entries
    Sessions(SessionsArgs),
    /// Initialize starter Door configuration files and default hooks
    Init(InitArgs),
    /// Import historical pi JSONL sessions into the Door SQLite store
    ImportPi(ImportPiArgs),
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// Primary listen host override
    #[arg(long)]
    pub host: Option<String>,

    /// Listen port override
    #[arg(long)]
    pub port: Option<u16>,

    /// Optional secondary LAN/VPN listen host override (pass empty string to disable)
    #[arg(long)]
    pub lan_host: Option<String>,

    /// Optional TLS certificate PEM path for the LAN listener
    #[arg(long, value_name = "PATH")]
    pub tls_cert: Option<PathBuf>,

    /// Optional TLS private key PEM path for the LAN listener
    #[arg(long, value_name = "PATH")]
    pub tls_key: Option<PathBuf>,

    /// Path to static UI bundle directory (dist-ui)
    #[arg(long, value_name = "DIR")]
    pub ui_dir: Option<PathBuf>,

    /// Skip startup /v1/models discovery
    #[arg(long)]
    pub no_discover: bool,

    /// Skip connecting global MCP servers at startup
    #[arg(long)]
    pub no_mcp: bool,
}

#[derive(Debug, Args)]
pub struct RestartArgs {
    /// Show current restart drain status and active blockers without scheduling a restart
    #[arg(long, conflicts_with_all = ["cancel", "kill_bg", "wait"])]
    pub status: bool,

    /// Cancel a scheduled restart drain and resume paused sessions in-place
    #[arg(long, conflicts_with_all = ["status", "kill_bg", "wait"])]
    pub cancel: bool,

    /// Stop running background tasks and monitors so they do not hold the restart barrier
    #[arg(long)]
    pub kill_bg: bool,

    /// Wait until the daemon restarts and responds with a new PID (for interactive terminal use)
    #[arg(long)]
    pub wait: bool,

    /// Timeout in seconds for --wait
    #[arg(long, default_value_t = 300)]
    pub timeout: u64,

    /// Override server host (default: server.host from config.toml)
    #[arg(long)]
    pub host: Option<String>,

    /// Target federated node ID (defaults to local daemon)
    #[arg(long)]
    pub node: Option<String>,

    /// Override server port (default: server.port from config.toml)
    #[arg(long)]
    pub port: Option<u16>,
}

#[derive(Debug, Args)]
pub struct NodesArgs {
    /// Output raw JSON response from /api/nodes
    #[arg(long)]
    pub json: bool,

    /// Override server host (default: server.host from config.toml)
    #[arg(long)]
    pub host: Option<String>,

    /// Override server port (default: server.port from config.toml)
    #[arg(long)]
    pub port: Option<u16>,
}

#[derive(Debug, Args)]
pub struct RunArgs {
    /// Prompt text to send (pass '-' or omit with piped stdin to read from stdin)
    #[arg(short = 'p', long = "prompt", value_name = "PROMPT")]
    pub prompt: Option<String>,

    /// Target federated node ID for a newly created session (defaults to local daemon)
    #[arg(long, value_name = "NODE")]
    pub node: Option<String>,

    /// Working directory for a newly created session (default: current directory)
    #[arg(long, value_name = "DIR")]
    pub cwd: Option<PathBuf>,

    /// LLM provider override
    #[arg(long)]
    pub provider: Option<String>,

    /// Model ID or alias override
    #[arg(long)]
    pub model: Option<String>,

    /// Thinking level override (e.g. off, low, medium, high, xhigh, max)
    #[arg(long)]
    pub thinking: Option<String>,

    /// Resume an existing session by ID (or unique prefix)
    #[arg(long, value_name = "ID")]
    pub session: Option<String>,

    /// Emit raw SessionEvent objects as NDJSON lines on stdout
    #[arg(long)]
    pub json: bool,

    /// Submit prompt to the running daemon and exit immediately (prints session ID)
    #[arg(short = 'd', long)]
    pub detach: bool,

    /// Target daemon host (defaults to server.host in config.toml)
    #[arg(long)]
    pub host: Option<String>,

    /// Target daemon port (defaults to server.port in config.toml)
    #[arg(long)]
    pub port: Option<u16>,
}

#[derive(Debug, Subcommand)]
pub enum McpCommand {
    /// List configured MCP servers and their live connection status
    List,
    /// Authenticate an OAuth 2.1 HTTP MCP server via browser callback
    Login {
        /// Configured MCP server name
        server: String,
        /// Localhost redirect port (default: server's oauth_redirect_port or ephemeral)
        #[arg(long)]
        port: Option<u16>,
    },
    /// Remove stored OAuth credentials for an MCP server
    Logout {
        /// Configured MCP server name
        server: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ExportFormat {
    Jsonl,
    Markdown,
}

#[derive(Debug, Args)]
pub struct ExportArgs {
    /// Session ID (or unique prefix) to export
    pub session_id: String,

    /// Output format
    #[arg(long, value_enum, default_value_t = ExportFormat::Markdown)]
    pub format: ExportFormat,
}

#[derive(Debug, Args)]
pub struct SessionsArgs {
    /// Include archived sessions
    #[arg(long)]
    pub archived: bool,

    /// Run FTS5 full-text search across session entries
    #[arg(long, value_name = "QUERY")]
    pub search: Option<String>,

    /// Maximum number of search matches to display
    #[arg(long, default_value_t = 50)]
    pub limit: usize,
}

#[derive(Debug, Args)]
pub struct InitArgs {
    /// Overwrite existing configuration files
    #[arg(long)]
    pub force: bool,
}

#[derive(Debug, Args)]
pub struct ImportPiArgs {
    /// Directory containing pi JSONL session files (scanned recursively)
    #[arg(value_name = "SOURCE_DIR")]
    pub source_dir: PathBuf,

    /// Overwrite sessions that already exist in Door's SQLite store
    #[arg(long)]
    pub overwrite: bool,

    /// Parse and validate sessions without writing to the database or blobs directory
    #[arg(long)]
    pub dry_run: bool,
}

/// Resolves XDG config, data, and runtime directories for Door.
///
/// Never reads or writes `~/.pi/agent/`.
pub fn resolve_paths(config_dir: Option<&Path>, data_dir: Option<&Path>) -> DoorPaths {
    let config = match config_dir {
        Some(p) => door_tools::expand_home(&p.to_string_lossy()),
        None => default_xdg_dir("XDG_CONFIG_HOME", dirs::config_dir(), ".config"),
    };

    let data = match data_dir {
        Some(p) => door_tools::expand_home(&p.to_string_lossy()),
        None => default_xdg_dir("XDG_DATA_HOME", dirs::data_dir(), ".local/share"),
    };

    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(|v| PathBuf::from(v).join("door"))
        .or_else(|| dirs::runtime_dir().map(|d| d.join("door")))
        .unwrap_or_else(|| data.join("run"));

    DoorPaths::from_dirs(config, data, runtime)
}

fn default_xdg_dir(env_key: &str, dirs_fallback: Option<PathBuf>, home_suffix: &str) -> PathBuf {
    std::env::var_os(env_key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or(dirs_fallback)
        .or_else(|| dirs::home_dir().map(|h| h.join(home_suffix)))
        .unwrap_or_else(|| PathBuf::from(home_suffix))
        .join("door")
}
