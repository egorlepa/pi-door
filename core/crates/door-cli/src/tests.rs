use crate::cli::{Cli, Commands, ExportFormat, McpCommand, resolve_paths};
use crate::commands::export::{export_session, render_jsonl};
use crate::commands::import_pi::{ImportSummary, decode_base64, import_pi_directory};
use crate::commands::init::{WriteOutcome, execute_init};
use crate::commands::run::{resolve_model_selection, resolve_prompt_text};
use crate::commands::sessions::{render_sessions_list, render_sessions_search};
use crate::config::{self, resolve_ui_dist_dir};
use clap::Parser;
use door_ext::DEFAULT_RTK_HOOK_LUA;
use door_proto::{
    ContentBlock, DoorConfig, DoorPaths, Entry, EntryId, EntryPayload, McpServerConfig, NodeId,
    SessionId, SessionLifecycle, StopReason, WireProtocol,
};
use door_store::{DoorStore, NewSessionRecord};
use serde_json::json;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("door-cli-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn temp_paths(root: &Path) -> DoorPaths {
    DoorPaths::from_dirs(root.join("config"), root.join("data"), root.join("run"))
}

#[test]
fn clap_parses_all_subcommands_and_global_flags() {
    let cli = Cli::try_parse_from([
        "door",
        "--config-dir",
        "/tmp/door-cfg",
        "--data-dir",
        "/tmp/door-data",
        "--log-level",
        "debug",
        "serve",
        "--host",
        "0.0.0.0",
        "--port",
        "8080",
        "--lan-host",
        "192.0.2.10",
        "--ui-dir",
        "/tmp/dist-ui",
        "--no-discover",
        "--no-mcp",
    ])
    .expect("parse serve");

    assert_eq!(cli.config_dir, Some(PathBuf::from("/tmp/door-cfg")));
    assert_eq!(cli.data_dir, Some(PathBuf::from("/tmp/door-data")));
    assert_eq!(cli.log_level, "debug");
    match cli.command {
        Commands::Serve(args) => {
            assert_eq!(args.host.as_deref(), Some("0.0.0.0"));
            assert_eq!(args.port, Some(8080));
            assert_eq!(args.lan_host.as_deref(), Some("192.0.2.10"));
            assert_eq!(args.ui_dir, Some(PathBuf::from("/tmp/dist-ui")));
            assert!(args.no_discover);
            assert!(args.no_mcp);
        }
        other => panic!("expected Serve, got {other:?}"),
    }

    let cli = Cli::try_parse_from([
        "door",
        "run",
        "-p",
        "hello world",
        "--cwd",
        "/tmp/work",
        "--provider",
        "magpie",
        "--model",
        "neon",
        "--thinking",
        "low",
        "--session",
        "sess-123",
        "--json",
        "--detach",
        "--host",
        "127.0.0.1",
        "--port",
        "3737",
    ])
    .expect("parse run");

    match cli.command {
        Commands::Run(args) => {
            assert_eq!(args.prompt.as_deref(), Some("hello world"));
            assert_eq!(args.cwd, Some(PathBuf::from("/tmp/work")));
            assert_eq!(args.provider.as_deref(), Some("magpie"));
            assert_eq!(args.model.as_deref(), Some("neon"));
            assert_eq!(args.thinking.as_deref(), Some("low"));
            assert_eq!(args.session.as_deref(), Some("sess-123"));
            assert!(args.json);
            assert!(args.detach);
            assert_eq!(args.host.as_deref(), Some("127.0.0.1"));
            assert_eq!(args.port, Some(3737));
        }
        other => panic!("expected Run, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "mcp", "list"]).expect("parse mcp list");
    assert!(matches!(
        cli.command,
        Commands::Mcp {
            command: McpCommand::List
        }
    ));

    let cli = Cli::try_parse_from(["door", "mcp", "login", "remote-srv", "--port", "19001"])
        .expect("parse mcp login");
    match cli.command {
        Commands::Mcp {
            command: McpCommand::Login { server, port },
        } => {
            assert_eq!(server, "remote-srv");
            assert_eq!(port, Some(19001));
        }
        other => panic!("expected Mcp Login, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "mcp", "logout", "remote-srv"])
        .expect("parse mcp logout");
    match cli.command {
        Commands::Mcp {
            command: McpCommand::Logout { server },
        } => assert_eq!(server, "remote-srv"),
        other => panic!("expected Mcp Logout, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "export", "abc-123", "--format", "jsonl"])
        .expect("parse export jsonl");
    match cli.command {
        Commands::Export(args) => {
            assert_eq!(args.session_id, "abc-123");
            assert_eq!(args.format, ExportFormat::Jsonl);
        }
        other => panic!("expected Export, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "export", "abc-123"]).expect("parse export default");
    match cli.command {
        Commands::Export(args) => {
            assert_eq!(args.format, ExportFormat::Markdown);
        }
        other => panic!("expected Export, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "sessions", "--archived", "--search", "rust"])
        .expect("parse sessions");
    match cli.command {
        Commands::Sessions(args) => {
            assert!(args.archived);
            assert_eq!(args.search.as_deref(), Some("rust"));
        }
        other => panic!("expected Sessions, got {other:?}"),
    }

    let cli = Cli::try_parse_from(["door", "init", "--force"]).expect("parse init");
    match cli.command {
        Commands::Init(args) => assert!(args.force),
        other => panic!("expected Init, got {other:?}"),
    }
}

#[test]
fn resolve_paths_uses_overrides_and_never_touches_pi_agent() {
    let dir = TempDir::new("paths");
    let cfg = dir.path().join("custom-cfg");
    let data = dir.path().join("custom-data");
    let paths = resolve_paths(Some(&cfg), Some(&data));

    assert_eq!(paths.config_dir, cfg);
    assert_eq!(paths.data_dir, data);
    assert_eq!(paths.db_path(), data.join("door.db"));
    assert_eq!(paths.blobs_dir(), data.join("blobs"));
    assert!(!paths.config_dir.to_string_lossy().contains(".pi/agent"));
    assert!(!paths.data_dir.to_string_lossy().contains(".pi/agent"));
}

#[test]
fn init_creates_valid_configs_respects_force_and_loads_cleanly() {
    let dir = TempDir::new("init");
    let paths = temp_paths(dir.path());

    let first = execute_init(&paths, false).expect("first init");
    assert_eq!(first.len(), 5);
    assert!(first.iter().all(|r| r.outcome == WriteOutcome::Created));

    let rtk_path = paths.hooks_dir().join("rtk.lua");
    let rtk_content = fs::read_to_string(&rtk_path).expect("read rtk.lua");
    assert_eq!(rtk_content, DEFAULT_RTK_HOOK_LUA);

    // Every generated file must parse and load cleanly via config::load_all.
    let loaded = config::load_all(&paths).expect("load_all on starter config");
    assert_eq!(loaded.config.default_provider, "magpie");
    assert_eq!(loaded.config.server.port, 7700);
    assert_eq!(loaded.scopes.scopes.len(), 1);
    assert!(loaded.mcp_servers.is_empty());
    assert_eq!(loaded.ext_catalog.list_scripts(), vec!["rtk.lua"]);

    // Verify protocol routing from starter providers.toml.
    let agy = loaded
        .catalog
        .resolve("magpie", "remote/agy-cli/gemini-4-neon")
        .expect("resolve agy-cli");
    assert_eq!(agy.protocol, WireProtocol::AnthropicMessages);

    let claude = loaded
        .catalog
        .resolve("magpie", "remote/claude/claude-opus-4-6")
        .expect("resolve claude");
    assert_eq!(claude.protocol, WireProtocol::AnthropicMessages);

    let codex = loaded
        .catalog
        .resolve("magpie", "remote/codex/gpt-5.3")
        .expect("resolve codex");
    assert_eq!(codex.protocol, WireProtocol::OpenaiResponses);

    let local = loaded
        .catalog
        .resolve("magpie", "local/llama/qwen3-8b")
        .expect("resolve fallback");
    assert_eq!(local.protocol, WireProtocol::OpenaiCompletions);

    // Modify config.toml and ensure init without --force does NOT overwrite it.
    let sentinel = "node_id = \"custom-node\"\n";
    fs::write(paths.config_file(), sentinel).expect("write custom config");

    let second = execute_init(&paths, false).expect("second init");
    assert!(second.iter().all(|r| r.outcome == WriteOutcome::Skipped));
    assert_eq!(
        fs::read_to_string(paths.config_file()).expect("read sentinel"),
        sentinel
    );

    // Re-running with --force overwrites all files.
    let third = execute_init(&paths, true).expect("forced init");
    assert!(third.iter().all(|r| r.outcome == WriteOutcome::Overwritten));
    assert_ne!(
        fs::read_to_string(paths.config_file()).expect("read overwritten"),
        sentinel
    );
}

#[test]
fn config_loading_defaults_and_mcp_dropins_merge() {
    let dir = TempDir::new("config");
    let paths = temp_paths(dir.path());

    // Missing files fall back cleanly to defaults and default_magpie().
    let empty_loaded = config::load_all(&paths).expect("load missing configs");
    assert_eq!(empty_loaded.config.default_provider, "magpie");
    assert!(empty_loaded.catalog.config().providers.contains_key("magpie"));
    assert!(empty_loaded.mcp_servers.is_empty());

    // Write mcp.toml + mcp.d/*.toml and verify sorted merge precedence.
    fs::create_dir_all(paths.mcp_dir()).expect("create mcp.d");
    fs::write(
        paths.mcp_file(),
        r#"
[servers.alpha]
transport = "stdio"
command = "alpha-base"

[servers.beta]
transport = "http"
url = "https://beta.example.com/mcp"
oauth = true
"#,
    )
    .expect("write mcp.toml");

    fs::write(
        paths.mcp_dir().join("10-override.toml"),
        r#"
[servers.alpha]
transport = "stdio"
command = "alpha-override"
args = ["--flag"]

[servers.gamma]
transport = "stdio"
command = "gamma-bin"
"#,
    )
    .expect("write 10-override.toml");

    let merged = config::load_mcp_configs(&paths.mcp_file(), &paths.mcp_dir()).expect("merge mcp");
    assert_eq!(merged.len(), 3);
    match merged.get("alpha").expect("alpha server") {
        McpServerConfig::Stdio { command, args, .. } => {
            assert_eq!(command, "alpha-override");
            assert_eq!(args, &vec!["--flag".to_string()]);
        }
        other => panic!("expected stdio, got {other:?}"),
    }
    assert!(matches!(
        merged.get("beta"),
        Some(McpServerConfig::Http { oauth: true, .. })
    ));
    assert!(merged.contains_key("gamma"));
}

#[test]
fn ui_dist_dir_resolution_precedence() {
    let dir = TempDir::new("ui-dir");
    let auto_ui = dir.path().join("core").join("dist-ui");
    fs::create_dir_all(&auto_ui).expect("create auto dist-ui");
    fs::write(auto_ui.join("index.html"), "<html></html>").expect("write index.html");

    let cli_ui = dir.path().join("cli-ui");
    let cfg_ui = dir.path().join("cfg-ui");

    // 1. CLI override wins over config and auto-detect.
    assert_eq!(
        resolve_ui_dist_dir(Some(&cli_ui), Some(&cfg_ui), dir.path(), None),
        Some(cli_ui.clone())
    );

    // 2. Config value wins over auto-detect.
    assert_eq!(
        resolve_ui_dist_dir(None, Some(&cfg_ui), dir.path(), None),
        Some(cfg_ui.clone())
    );

    // 3. Auto-detect finds ./core/dist-ui when neither CLI nor config is set.
    let detected = resolve_ui_dist_dir(None, None, dir.path(), None).expect("auto-detected");
    assert_eq!(
        detected,
        fs::canonicalize(&auto_ui).expect("canonical auto_ui")
    );
}

#[test]
fn export_jsonl_and_markdown_render_active_branch() {
    let dir = TempDir::new("export");
    let store = DoorStore::open(dir.path().join("door.db"), dir.path().join("blobs"))
        .expect("open store");

    let mut rec = NewSessionRecord::new("/tmp/project", "magpie", "remote/agy-cli/gemini-4-neon");
    rec.title = "Refactor CLI".to_string();
    rec.thinking_level = "high".to_string();
    let session = store.create_session(rec).expect("create session");

    store
        .append_entry(
            &session.id,
            None,
            None,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Check Cargo.toml".to_string(),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
        )
        .expect("append user");

    store
        .append_entry(
            &session.id,
            None,
            None,
            EntryPayload::Assistant {
                content: vec![
                    ContentBlock::Thinking {
                        thinking: "Let's read the file.".to_string(),
                        signature: None,
                        redacted: false,
                        duration_ms: Some(120),
                    },
                    ContentBlock::ToolCall {
                        id: "tc_1".to_string(),
                        name: "read".to_string(),
                        arguments: json!({ "path": "Cargo.toml" }),
                    },
                ],
                model: Some("remote/agy-cli/gemini-4-neon".to_string()),
                provider: Some("magpie".to_string()),
                stop_reason: Some(StopReason::ToolUse),
                error_message: None,
                usage: None,
            },
        )
        .expect("append assistant tool call");

    store
        .append_entry(
            &session.id,
            None,
            None,
            EntryPayload::ToolResult {
                tool_call_id: "tc_1".to_string(),
                tool_name: "read".to_string(),
                content: vec![ContentBlock::Text {
                    text: "[workspace]\nmembers = []".to_string(),
                }],
                is_error: false,
                duration_ms: Some(15),
                details: None,
                full_output_blob: None,
                display: None,
            },
        )
        .expect("append tool result");

    store
        .append_entry(
            &session.id,
            None,
            None,
            EntryPayload::Assistant {
                content: vec![ContentBlock::Text {
                    text: "Cargo.toml looks clean.".to_string(),
                }],
                model: Some("remote/agy-cli/gemini-4-neon".to_string()),
                provider: Some("magpie".to_string()),
                stop_reason: Some(StopReason::EndTurn),
                error_message: None,
                usage: None,
            },
        )
        .expect("append assistant reply");

    // Export JSONL by exact ID.
    let jsonl = export_session(&store, session.id.as_str(), ExportFormat::Jsonl)
        .expect("export jsonl");
    let lines: Vec<&str> = jsonl.lines().collect();
    assert_eq!(lines.len(), 4);
    let parsed: Vec<Entry> = lines
        .iter()
        .map(|l| serde_json::from_str::<Entry>(l).expect("valid Entry JSON"))
        .collect();
    assert_eq!(parsed.len(), 4);
    assert_eq!(
        render_jsonl(&parsed).expect("re-render jsonl"),
        jsonl
    );

    // Export Markdown using a unique prefix of the session ID.
    let prefix = &session.id.as_str()[..8];
    let md = export_session(&store, prefix, ExportFormat::Markdown).expect("export markdown");
    assert!(md.contains("# Refactor CLI"));
    assert!(md.contains("## User"));
    assert!(md.contains("Check Cargo.toml"));
    assert!(md.contains("<summary>Thinking</summary>"));
    assert!(md.contains("### Tool Call: `read` (`tc_1`)"));
    assert!(md.contains("### Tool Result: `read` (`tc_1`) [OK, 15ms]"));
    assert!(md.contains("Cargo.toml looks clean."));
}

#[test]
fn sessions_list_and_fts5_search_filter_archived() {
    let dir = TempDir::new("sessions");
    let store = DoorStore::open(dir.path().join("door.db"), dir.path().join("blobs"))
        .expect("open store");

    let mut active_rec = NewSessionRecord::new("/tmp/alpha", "magpie", "remote/agy-cli/gemini-4-neon");
    active_rec.title = "Active Quantum Task".to_string();
    let active = store.create_session(active_rec).expect("create active");

    let mut archived_rec = NewSessionRecord::new("/tmp/beta", "magpie", "remote/codex/gpt-5.3");
    archived_rec.title = "Archived Quantum Task".to_string();
    let archived = store.create_session(archived_rec).expect("create archived");
    store
        .update_session_lifecycle(&archived.id, SessionLifecycle::Archived, Some("done"))
        .expect("archive session");

    let mut sub_rec = NewSessionRecord::new("/tmp/alpha", "magpie", "remote/agy-cli/gemini-4-neon");
    sub_rec.parent_session_id = Some(active.id.clone());
    sub_rec.title = "Child Subagent".to_string();
    let _sub = store.create_session(sub_rec).expect("create subagent");

    store
        .append_entry(
            &active.id,
            None,
            None,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Investigate quantum entanglement in scheduler".to_string(),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
        )
        .expect("append active entry");

    store
        .append_entry(
            &archived.id,
            None,
            None,
            EntryPayload::User {
                content: vec![ContentBlock::Text {
                    text: "Legacy quantum circuit notes".to_string(),
                }],
                source: None,
                skill: None,
                files: Vec::new(),
            },
        )
        .expect("append archived entry");

    // Active-only list excludes archived and subagent sessions.
    let list_active = render_sessions_list(&store, false).expect("list active");
    assert!(list_active.contains(active.id.as_str()));
    assert!(list_active.contains("Active Quantum Task"));
    assert!(!list_active.contains(archived.id.as_str()));
    assert!(!list_active.contains("Child Subagent"));

    // Including archived shows both top-level sessions, still excluding subagents.
    let list_all = render_sessions_list(&store, true).expect("list all");
    assert!(list_all.contains(active.id.as_str()));
    assert!(list_all.contains(archived.id.as_str()));
    assert!(!list_all.contains("Child Subagent"));

    // FTS5 search without --archived returns only the active session match.
    let search_active = render_sessions_search(&store, "quantum", false, 50).expect("search active");
    assert!(search_active.contains(active.id.as_str()));
    assert!(search_active.contains("entanglement"));
    assert!(!search_active.contains(archived.id.as_str()));

    // FTS5 search with --archived returns both matches.
    let search_all = render_sessions_search(&store, "quantum", true, 50).expect("search all");
    assert!(search_all.contains(active.id.as_str()));
    assert!(search_all.contains(archived.id.as_str()));
    assert!(search_all.contains("Legacy quantum circuit notes"));
}

#[test]
fn run_helpers_resolve_prompts_and_model_aliases() {
    assert_eq!(
        resolve_prompt_text(Some("hello"), true, Cursor::new("")).expect("inline prompt"),
        "hello"
    );
    assert_eq!(
        resolve_prompt_text(Some("-"), true, Cursor::new("from stdin\n")).expect("dash stdin"),
        "from stdin\n"
    );
    assert_eq!(
        resolve_prompt_text(None, false, Cursor::new("piped input")).expect("piped stdin"),
        "piped input"
    );
    assert!(resolve_prompt_text(None, true, Cursor::new("")).is_err());
    assert!(resolve_prompt_text(Some("   "), true, Cursor::new("")).is_err());

    let mut cfg = DoorConfig::default();
    cfg.model_aliases
        .insert("fast".to_string(), "magpie/remote/codex/gpt-5.3".to_string());
    let catalog = door_llm::ModelCatalog::default_magpie();

    assert_eq!(
        resolve_model_selection(&catalog, &cfg, None, Some("fast")),
        ("magpie".to_string(), "remote/codex/gpt-5.3".to_string())
    );
    assert_eq!(
        resolve_model_selection(&catalog, &cfg, Some("custom"), Some("fast")),
        ("custom".to_string(), "remote/codex/gpt-5.3".to_string())
    );
    assert_eq!(
        resolve_model_selection(&catalog, &cfg, None, None),
        (
            "magpie".to_string(),
            "agy-cli/gemini-2.5-pro".to_string()
        )
    );
}

#[test]
fn clap_parses_import_pi_subcommand() {
    let cli = Cli::try_parse_from([
        "door",
        "import-pi",
        "/tmp/pi-sessions",
        "--overwrite",
        "--dry-run",
    ])
    .expect("parse import-pi");

    match cli.command {
        Commands::ImportPi(args) => {
            assert_eq!(args.source_dir, PathBuf::from("/tmp/pi-sessions"));
            assert!(args.overwrite);
            assert!(args.dry_run);
        }
        other => panic!("expected ImportPi, got {other:?}"),
    }
}

#[test]
fn import_pi_base64_decoder_handles_variants_and_errors() {
    assert_eq!(decode_base64("SGVsbG8=").expect("padded"), b"Hello");
    assert_eq!(decode_base64("SGVsbG8").expect("unpadded"), b"Hello");
    assert_eq!(
        decode_base64("  SGVs\nbG8s\r\nIHdvcmxkIQ== ").expect("whitespace"),
        b"Hello, world!"
    );
    assert_eq!(
        decode_base64("-_8=").expect("url-safe"),
        vec![0xfb, 0xff]
    );
    assert!(decode_base64("").is_err());
    assert!(decode_base64("A").is_err());
    assert!(decode_base64("!!!!").is_err());
    assert!(decode_base64("SG=VsbG8").is_err());
}

#[test]
fn import_pi_full_migration_dag_blobs_subagents_idempotency_and_overwrite() {
    let dir = TempDir::new("import-pi-e2e");
    let sessions_root = dir.path().join("sessions");
    let project_dir = sessions_root.join("--home-user-repo--");
    let subagents_dir =
        project_dir.join("2026-12-20T10-00-00-000Z_parent-sess-01.subagents");
    fs::create_dir_all(&subagents_dir).expect("create session dirs");

    let parent_file = project_dir.join("2026-12-20T10-00-00-000Z_parent-sess-01.jsonl");
    let child_file = subagents_dir.join("sub-sess-01.jsonl");

    // Non-.jsonl decoy file that must never be read or counted.
    fs::write(sessions_root.join("auth.json"), "{\"not\": \"touched\"}")
        .expect("write decoy file");

    // Base64 payloads for two distinct images:
    // "PNG-BYTES-1" -> UE5HLUJZVEVTLTE=
    // "JPG-BYTES-2" -> SlBHLUJZVEVTLTI=
    let user_img_b64 = "UE5HLUJZVEVTLTE=";
    let tool_img_data_uri = "data:image/jpeg;base64,SlBHLUJZVEVTLTI=";

    let parent_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "parent-sess-01",
            "cwd": "/home/user/repo",
            "timestamp": "2026-12-20T10:00:00.000Z"
        })
        .to_string(),
        // Leading skipped metadata entry before root message.
        json!({
            "type": "thinking_level_change",
            "id": "tl1",
            "parentId": null,
            "timestamp": "2026-12-20T10:00:01.000Z",
            "thinkingLevel": "high"
        })
        .to_string(),
        // Root user message with text + inline base64 image.
        json!({
            "type": "message",
            "id": "e1",
            "parentId": "tl1",
            "timestamp": "2026-12-20T10:00:02.000Z",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": "Inspect the screenshot and architecture" },
                    { "type": "image", "data": user_img_b64, "mimeType": "image/png" }
                ],
                "timestamp": 1_797_760_802_000_i64
            }
        })
        .to_string(),
        // Corrupt line must be skipped with a warning, not abort import.
        "{not valid json".to_string(),
        // Duplicate entry ID must be skipped with a warning.
        json!({
            "type": "message",
            "id": "e1",
            "parentId": "tl1",
            "timestamp": "2026-12-20T10:00:02.500Z",
            "message": { "role": "user", "content": "Duplicate e1" }
        })
        .to_string(),
        // Two consecutive skipped metadata entries between e1 and e2.
        json!({
            "type": "session_info",
            "id": "si1",
            "parentId": "e1",
            "timestamp": "2026-12-20T10:00:03.000Z",
            "name": "Migrated Architecture Review"
        })
        .to_string(),
        json!({
            "type": "thinking_level_change",
            "id": "tl2",
            "parentId": "si1",
            "timestamp": "2026-12-20T10:00:04.000Z",
            "thinkingLevel": "medium"
        })
        .to_string(),
        // Assistant turn with thinkingSignature, redactedThinking, toolCall, usage, cost.
        json!({
            "type": "message",
            "id": "e2",
            "parentId": "tl2",
            "timestamp": "2026-12-20T10:00:05.000Z",
            "message": {
                "role": "assistant",
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "stopReason": "toolUse",
                "content": [
                    {
                        "type": "thinking",
                        "thinking": "Checking files first",
                        "thinkingSignature": "sig-abc-123",
                        "durationMs": 420
                    },
                    {
                        "type": "redactedThinking",
                        "data": "opaque-redacted"
                    },
                    {
                        "type": "toolCall",
                        "id": "tc1",
                        "name": "bash",
                        "arguments": { "command": "ls -la" }
                    }
                ],
                "usage": {
                    "input": 1000,
                    "output": 200,
                    "cacheRead": 4000,
                    "cacheWrite": 100,
                    "cost": { "total": 0.015 }
                },
                "timestamp": 1_797_760_805_000_i64
            }
        })
        .to_string(),
        // Tool result with text + data-URI image.
        json!({
            "type": "message",
            "id": "e3",
            "parentId": "e2",
            "timestamp": "2026-12-20T10:00:06.000Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc1",
                "toolName": "bash",
                "isError": false,
                "durationMs": 85,
                "details": { "exitCode": 0 },
                "content": [
                    { "type": "text", "text": "README.md\nCargo.toml" },
                    { "type": "image", "data": tool_img_data_uri }
                ],
                "timestamp": 1_797_760_806_000_i64
            }
        })
        .to_string(),
        // Model change entry (persisted).
        json!({
            "type": "model_change",
            "id": "mc1",
            "parentId": "e3",
            "timestamp": "2026-12-20T10:00:07.000Z",
            "provider": "openai",
            "modelId": "gpt-5"
        })
        .to_string(),
        // Branch A (non-active sibling branch).
        json!({
            "type": "message",
            "id": "e4a",
            "parentId": "mc1",
            "timestamp": "2026-12-20T10:00:08.000Z",
            "message": {
                "role": "assistant",
                "stopReason": "stop",
                "content": [{ "type": "text", "text": "Abandoned sibling branch answer" }],
                "usage": {
                    "input": 500,
                    "output": 100,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "cost": { "total": 0.005 }
                },
                "timestamp": 1_797_760_808_000_i64
            }
        })
        .to_string(),
        // Branch B (active branch forked from mc1, starting with skipped subagent-registry).
        json!({
            "type": "custom",
            "customType": "subagent-registry",
            "id": "sr1",
            "parentId": "mc1",
            "timestamp": "2026-12-20T10:00:09.000Z",
            "data": {
                "id": "sub-sess-01",
                "ref": "r42abc",
                "name": "code-auditor",
                "type": "research",
                "cwd": "/home/user/repo",
                "sessionFile": child_file.to_string_lossy(),
                "turns": 1,
                "tokens": 250,
                "startedAt": 1_797_760_809_000_i64,
                "activeMs": 500
            }
        })
        .to_string(),
        json!({
            "type": "compaction",
            "id": "cmp1",
            "parentId": "sr1",
            "timestamp": "2026-12-20T10:00:10.000Z",
            "summary": "Compacted earlier architectural turns",
            "tokensBefore": 12000,
            "firstKeptEntryId": "e3"
        })
        .to_string(),
        json!({
            "type": "branch_summary",
            "id": "bs1",
            "parentId": "cmp1",
            "timestamp": "2026-12-20T10:00:11.000Z",
            "summary": "Switched to alternate branch"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "be1",
            "parentId": "bs1",
            "timestamp": "2026-12-20T10:00:12.000Z",
            "message": {
                "role": "bashExecution",
                "command": "cargo test",
                "output": "test result: ok",
                "exitCode": 0,
                "timestamp": 1_797_760_812_000_i64
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "sys1",
            "parentId": "be1",
            "timestamp": "2026-12-20T10:00:13.000Z",
            "message": {
                "role": "system",
                "content": "Environment refreshed",
                "timestamp": 1_797_760_813_000_i64
            }
        })
        .to_string(),
        json!({
            "type": "custom_message",
            "id": "cm1",
            "parentId": "sys1",
            "timestamp": "2026-12-20T10:00:14.000Z",
            "customType": "audit_note",
            "content": "Custom audit note searchable",
            "display": true,
            "details": { "severity": "info" }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "e4b",
            "parentId": "cm1",
            "timestamp": "2026-12-20T10:00:15.000Z",
            "message": {
                "role": "assistant",
                "stopReason": "length",
                "content": [{ "type": "text", "text": "Final active branch answer" }],
                "timestamp": 1_797_760_815_000_i64
            }
        })
        .to_string(),
        // Trailing skipped lifecycle entry archives the session while keeping head at e4b.
        json!({
            "type": "custom",
            "customType": "pi-door:lifecycle",
            "id": "lc1",
            "parentId": "e4b",
            "timestamp": "2026-12-20T10:00:16.000Z",
            "data": { "state": "archived", "reason": "done" }
        })
        .to_string(),
    ];
    fs::write(&parent_file, format!("{}\n", parent_lines.join("\n"))).expect("write parent");

    // Child subagent session: unnamed so title derives from first user message truncated to 60 chars.
    let long_prompt = "Audit every single module in the storage crate for transaction isolation and race conditions";
    let child_lines = [
        json!({
            "type": "session",
            "version": 3,
            "id": "sub-sess-01",
            "cwd": "/home/user/repo",
            "timestamp": "2026-12-20T10:00:09.000Z"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "sub-e1",
            "parentId": null,
            "timestamp": "2026-12-20T10:00:09.500Z",
            "message": {
                "role": "user",
                "content": long_prompt,
                "timestamp": 1_797_760_809_500_i64
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "sub-e2",
            "parentId": "sub-e1",
            "timestamp": "2026-12-20T10:00:10.000Z",
            "message": {
                "role": "assistant",
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "stopReason": "end_turn",
                "content": [{ "type": "text", "text": "Subagent audit complete" }],
                "timestamp": 1_797_760_810_000_i64
            }
        })
        .to_string(),
    ];
    fs::write(&child_file, format!("{}\n", child_lines.join("\n"))).expect("write child");

    // 1. Dry-run writes nothing to disk or store.
    let dry_summary = import_pi_directory(None, &sessions_root, false, true).expect("dry-run");
    assert_eq!(
        dry_summary,
        ImportSummary {
            imported: 2,
            skipped: 0,
            subagents_linked: 1,
            blobs_stored: 2,
            warnings: 2,
        }
    );
    assert_eq!(
        dry_summary.format_line(true),
        "[dry-run] Imported: 2, Skipped: 0, Subagents linked: 1, Blobs stored: 2, Warnings: 2"
    );

    // 2. Real import into SQLite + blobs/.
    let db_path = dir.path().join("door.db");
    let blobs_dir = dir.path().join("blobs");
    let store = DoorStore::open(db_path, blobs_dir).expect("open store");

    let summary = import_pi_directory(Some(&store), &sessions_root, false, false).expect("import");
    assert_eq!(
        summary,
        ImportSummary {
            imported: 2,
            skipped: 0,
            subagents_linked: 1,
            blobs_stored: 2,
            warnings: 2,
        }
    );
    assert_eq!(
        summary.format_line(false),
        "Imported: 2, Skipped: 0, Subagents linked: 1, Blobs stored: 2, Warnings: 2"
    );

    // Verify parent session metadata.
    let parent = store
        .get_session(&SessionId::from("parent-sess-01"))
        .expect("get parent")
        .expect("parent exists");
    assert_eq!(parent.title, "Migrated Architecture Review");
    assert_eq!(parent.cwd, "/home/user/repo");
    assert_eq!(parent.lifecycle, SessionLifecycle::Archived);
    assert_eq!(parent.archive_reason.as_deref(), Some("done"));
    assert_eq!(parent.model_provider, "openai");
    assert_eq!(parent.model_id, "gpt-5");
    assert_eq!(parent.thinking_level, "medium");
    assert_eq!(parent.created_at, 1_797_760_800_000);
    assert_eq!(parent.updated_at, 1_797_760_816_000);
    assert_eq!(parent.last_seq, 11);
    assert_eq!(parent.last_seen_seq, 11);
    assert_eq!(parent.head_entry_id, Some(EntryId::from("e4b".to_string())));
    assert_eq!(parent.usage.input, 1500);
    assert_eq!(parent.usage.output, 300);
    assert_eq!(parent.usage.cache_read, 4000);
    assert_eq!(parent.usage.cache_write, 100);
    assert!((parent.cost_usd - 0.020).abs() < 1e-9);

    // Verify DAG parent rewiring across skipped entries and branching.
    let active_branch = store
        .get_active_branch(&parent.id)
        .expect("parent active branch");
    let active_ids: Vec<&str> = active_branch.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        active_ids,
        vec![
            "e1", "e2", "e3", "mc1", "cmp1", "bs1", "be1", "sys1", "cm1", "e4b"
        ]
    );
    assert_eq!(active_branch[0].parent_entry_id, None);
    assert_eq!(
        active_branch[1].parent_entry_id,
        Some(EntryId::from("e1".to_string()))
    );
    assert_eq!(
        active_branch[4].parent_entry_id,
        Some(EntryId::from("mc1".to_string()))
    );

    // Non-active branch entry e4a is still stored in entries with parent mc1.
    let all_parent_entries = store.get_entries_since(&parent.id, 0).expect("all entries");
    assert_eq!(all_parent_entries.len(), 11);
    let e4a = all_parent_entries
        .iter()
        .find(|e| e.id.as_str() == "e4a")
        .expect("e4a present");
    assert_eq!(
        e4a.parent_entry_id,
        Some(EntryId::from("mc1".to_string()))
    );

    // Verify user inline image was offloaded to blobs/.
    match &active_branch[0].payload {
        EntryPayload::User { content, .. } => match &content[1] {
            ContentBlock::Image {
                data,
                mime_type,
                blob_hash,
                url,
            } => {
                assert!(data.is_none());
                assert_eq!(mime_type, "image/png");
                let hash = blob_hash.as_ref().expect("blob_hash");
                assert_eq!(url.as_deref(), Some(format!("/api/blobs/{hash}").as_str()));
                let (bytes, stored_mime) = store.get_blob(hash).expect("get user image blob");
                assert_eq!(bytes, b"PNG-BYTES-1");
                assert_eq!(stored_mime, "image/png");
            }
            other => panic!("expected image block, got {other:?}"),
        },
        other => panic!("expected User payload, got {other:?}"),
    }

    // Verify assistant thinkingSignature -> signature, redactedThinking, toolCall, stopReason.
    match &active_branch[1].payload {
        EntryPayload::Assistant {
            content,
            stop_reason,
            ..
        } => {
            assert_eq!(*stop_reason, Some(StopReason::ToolUse));
            assert_eq!(
                content[0],
                ContentBlock::Thinking {
                    thinking: "Checking files first".to_string(),
                    signature: Some("sig-abc-123".to_string()),
                    redacted: false,
                    duration_ms: Some(420),
                }
            );
            assert_eq!(
                content[1],
                ContentBlock::Thinking {
                    thinking: String::new(),
                    signature: Some("opaque-redacted".to_string()),
                    redacted: true,
                    duration_ms: None,
                }
            );
            assert_eq!(
                content[2],
                ContentBlock::ToolCall {
                    id: "tc1".to_string(),
                    name: "bash".to_string(),
                    arguments: json!({ "command": "ls -la" }),
                }
            );
        }
        other => panic!("expected Assistant payload, got {other:?}"),
    }

    // Verify toolResult data-URI image was offloaded to blobs/ with MIME extracted from data URI.
    match &active_branch[2].payload {
        EntryPayload::ToolResult {
            tool_call_id,
            tool_name,
            content,
            is_error,
            duration_ms,
            ..
        } => {
            assert_eq!(tool_call_id, "tc1");
            assert_eq!(tool_name, "bash");
            assert!(!is_error);
            assert_eq!(*duration_ms, Some(85));
            match &content[1] {
                ContentBlock::Image {
                    data,
                    mime_type,
                    blob_hash,
                    url,
                } => {
                    assert!(data.is_none());
                    assert_eq!(mime_type, "image/jpeg");
                    let hash = blob_hash.as_ref().expect("tool blob hash");
                    assert_eq!(url.as_deref(), Some(format!("/api/blobs/{hash}").as_str()));
                    let (bytes, stored_mime) = store.get_blob(hash).expect("get tool image blob");
                    assert_eq!(bytes, b"JPG-BYTES-2");
                    assert_eq!(stored_mime, "image/jpeg");
                }
                other => panic!("expected image block in toolResult, got {other:?}"),
            }
        }
        other => panic!("expected ToolResult payload, got {other:?}"),
    }

    // Verify model_change previous model fields.
    match &active_branch[3].payload {
        EntryPayload::ModelChange {
            provider,
            model_id,
            previous_provider,
            previous_model_id,
            ..
        } => {
            assert_eq!(provider, "openai");
            assert_eq!(model_id, "gpt-5");
            assert_eq!(previous_provider.as_deref(), Some("anthropic"));
            assert_eq!(previous_model_id.as_deref(), Some("claude-sonnet-4-6"));
        }
        other => panic!("expected ModelChange payload, got {other:?}"),
    }

    // Verify compaction entry.
    match &active_branch[4].payload {
        EntryPayload::Compaction {
            summary,
            tokens_before,
            kept_from_entry_id,
        } => {
            assert_eq!(summary, "Compacted earlier architectural turns");
            assert_eq!(*tokens_before, 12000);
            assert_eq!(*kept_from_entry_id, Some(EntryId::from("e3".to_string())));
        }
        other => panic!("expected Compaction payload, got {other:?}"),
    }

    // Verify branch_summary, bashExecution, system, custom_message, and final assistant stopReason.
    assert!(matches!(
        &active_branch[5].payload,
        EntryPayload::BranchSummary { summary } if summary == "Switched to alternate branch"
    ));
    assert!(matches!(
        &active_branch[6].payload,
        EntryPayload::Custom { custom_type, display: true, .. } if custom_type == "bash_execution"
    ));
    assert!(matches!(
        &active_branch[7].payload,
        EntryPayload::SystemUpdate { section, content }
            if section == "system" && content == "Environment refreshed"
    ));
    assert!(matches!(
        &active_branch[8].payload,
        EntryPayload::Custom { custom_type, display: true, .. } if custom_type == "audit_note"
    ));
    assert!(matches!(
        &active_branch[9].payload,
        EntryPayload::Assistant { stop_reason: Some(StopReason::MaxTokens), .. }
    ));

    // Verify FTS5 search indexes Q&A dialogue entries and skips non-dialogue entries.
    let fts_hits = store
        .search_entries("Final active branch answer", 10)
        .expect("fts search imported");
    assert_eq!(fts_hits.len(), 1);
    assert_eq!(fts_hits[0].id.as_str(), "e4b");
    assert!(
        store
            .search_entries("searchable", 10)
            .expect("custom entry not indexed")
            .is_empty()
    );

    // Verify subagent linking and derived 60-char title.
    let child = store
        .get_session(&SessionId::from("sub-sess-01"))
        .expect("get child")
        .expect("child exists");
    assert_eq!(
        child.parent_session_id,
        Some(SessionId::from("parent-sess-01"))
    );
    assert_eq!(child.parent_node_id, Some(NodeId::local()));
    assert_eq!(child.subagent_ref.as_deref(), Some("r42abc"));
    assert_eq!(child.subagent_name.as_deref(), Some("code-auditor"));
    assert_eq!(child.subagent_type.as_deref(), Some("research"));
    assert_eq!(child.title.chars().count(), 60);
    assert!(child.title.ends_with("..."));
    assert_eq!(child.last_seq, 2);
    assert_eq!(child.last_seen_seq, 2);

    let subagents = store
        .list_subagents(&parent.id)
        .expect("list subagents");
    assert_eq!(subagents.len(), 1);
    assert_eq!(subagents[0].id, child.id);

    // 3. Idempotent re-import skips existing sessions and writes 0 blobs.
    let rerun = import_pi_directory(Some(&store), &sessions_root, false, false).expect("rerun");
    assert_eq!(
        rerun,
        ImportSummary {
            imported: 0,
            skipped: 2,
            subagents_linked: 0,
            blobs_stored: 0,
            warnings: 2,
        }
    );

    // 4. --overwrite replaces sessions with updated contents and refreshes FTS5.
    let updated_parent = fs::read_to_string(&parent_file)
        .expect("read parent")
        .replace("Migrated Architecture Review", "Updated Review Title")
        .replace("Final active branch answer", "Overwritten sphinx marker");
    fs::write(&parent_file, updated_parent).expect("rewrite parent");

    let overwrite_summary =
        import_pi_directory(Some(&store), &sessions_root, true, false).expect("overwrite");
    assert_eq!(
        overwrite_summary,
        ImportSummary {
            imported: 2,
            skipped: 0,
            subagents_linked: 1,
            blobs_stored: 2,
            warnings: 2,
        }
    );
    let refreshed = store
        .get_session(&parent.id)
        .expect("get refreshed")
        .expect("exists");
    assert_eq!(refreshed.title, "Updated Review Title");
    assert!(
        store
            .search_entries("Final active branch answer", 10)
            .expect("old fts cleared")
            .is_empty()
    );
    assert_eq!(
        store
            .search_entries("sphinx", 10)
            .expect("new fts present")
            .len(),
        1
    );
}


#[test]
fn clap_parses_restart_subcommand_flags() {
    let cli = Cli::try_parse_from(["door", "restart", "--kill-bg", "--wait", "--timeout", "60"])
        .expect("parse restart");
    match cli.command {
        Commands::Restart(args) => {
            assert!(!args.status);
            assert!(!args.cancel);
            assert!(args.kill_bg);
            assert!(args.wait);
            assert_eq!(args.timeout, 60);
        }
        other => panic!("expected Restart, got {other:?}"),
    }

    let cli_status = Cli::try_parse_from(["door", "restart", "--status"]).expect("parse status");
    assert!(matches!(cli_status.command, Commands::Restart(a) if a.status));

    let cli_cancel = Cli::try_parse_from(["door", "restart", "--cancel"]).expect("parse cancel");
    assert!(matches!(cli_cancel.command, Commands::Restart(a) if a.cancel));

    // Conflicting flags are rejected.
    assert!(Cli::try_parse_from(["door", "restart", "--status", "--cancel"]).is_err());
    assert!(Cli::try_parse_from(["door", "restart", "--cancel", "--wait"]).is_err());
}

#[tokio::test]
async fn run_proxies_through_live_daemon_for_stream_resume_detach_and_offline_error() {
    use crate::cli::RunArgs;
    use crate::commands::run::run_against_daemon;
    use async_trait::async_trait;
    use door_ext::LuaExtCatalog;
    use door_llm::ModelCatalog;
    use door_mcp::McpManager;
    use door_proto::{
        DoorResult, LlmRequest, LlmStreamEvent, LlmTransport, NodePort, ScopesConfig, StopReason,
        TokenUsage,
    };
    use door_runtime::{NodeRuntime, StoreMcpPersistence};
    use door_proto::ServerConfig;
    use door_server::{DoorServerState, build_router};
    use futures::StreamExt;
    use futures::stream::{self, BoxStream};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio_util::sync::CancellationToken;

    struct StaticMockLlm {
        calls: AtomicUsize,
    }

    #[async_trait]
    impl LlmTransport for StaticMockLlm {
        async fn stream(
            &self,
            _req: LlmRequest,
            _cancel: CancellationToken,
        ) -> DoorResult<BoxStream<'static, DoorResult<LlmStreamEvent>>> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            let events = vec![
                Ok(LlmStreamEvent::TextDelta(format!(
                    "Reply #{n} from daemon"
                ))),
                Ok(LlmStreamEvent::Done {
                    stop_reason: StopReason::EndTurn,
                    usage: TokenUsage {
                        input: 100,
                        output: 10,
                        cache_read: 0,
                        cache_write: 0,
                    },
                }),
            ];
            Ok(stream::iter(events).boxed())
        }
    }

    let dir = TempDir::new("run-daemon-proxy");
    let paths = DoorPaths {
        config_dir: dir.path().join("config"),
        data_dir: dir.path().join("data"),
        runtime_dir: dir.path().join("run"),
    };
    std::fs::create_dir_all(&paths.config_dir).unwrap();
    std::fs::create_dir_all(&paths.data_dir).unwrap();
    std::fs::create_dir_all(&paths.runtime_dir).unwrap();

    let store = DoorStore::open(paths.db_path(), paths.blobs_dir()).unwrap();
    let mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(store.clone())));
    let mut cfg = DoorConfig::default();
    cfg.auto_title.enabled = false;
    let catalog = ModelCatalog::default_magpie();

    let runtime = NodeRuntime::new(
        cfg,
        paths,
        store.clone(),
        catalog,
        Arc::new(StaticMockLlm {
            calls: AtomicUsize::new(0),
        }),
        mcp,
        Arc::new(LuaExtCatalog::empty()),
        ScopesConfig::default(),
    );
    let node: Arc<dyn NodePort> = runtime.clone();
    let state = DoorServerState::new(node, store.clone(), ServerConfig::default()).unwrap();
    let router = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    // 1. Streaming new session via daemon
    let mut out1 = Vec::new();
    let sid = run_against_daemon(
        &base_url,
        &RunArgs {
            node: None,
            prompt: None,
            cwd: Some(dir.path().to_path_buf()),
            provider: None,
            model: None,
            thinking: None,
            session: None,
            json: false,
            detach: false,
            host: None,
            port: None,
        },
        "First prompt".to_string(),
        None,
        &mut out1,
    )
    .await
    .expect("streaming run");
    assert_eq!(String::from_utf8(out1).unwrap(), "Reply #1 from daemon\n");

    // 2. Resume via unique session ID prefix + NDJSON output
    let prefix = sid.as_str()[..8].to_string();
    let mut out2 = Vec::new();
    let sid2 = run_against_daemon(
        &base_url,
        &RunArgs {
            node: None,
            prompt: None,
            cwd: None,
            provider: None,
            model: None,
            thinking: None,
            session: Some(prefix),
            json: true,
            detach: false,
            host: None,
            port: None,
        },
        "Second prompt".to_string(),
        None,
        &mut out2,
    )
    .await
    .expect("resumed json run");
    assert_eq!(sid2, sid);
    let out2_text = String::from_utf8(out2).unwrap();
    assert!(out2_text.contains("Reply #2 from daemon"));

    // 3. Detach mode submits prompt and prints session ID immediately
    let mut out3 = Vec::new();
    let sid3 = run_against_daemon(
        &base_url,
        &RunArgs {
            node: None,
            prompt: None,
            cwd: Some(dir.path().to_path_buf()),
            provider: None,
            model: None,
            thinking: None,
            session: None,
            json: false,
            detach: true,
            host: None,
            port: None,
        },
        "Detached prompt".to_string(),
        None,
        &mut out3,
    )
    .await
    .expect("detached run");
    assert_eq!(String::from_utf8(out3).unwrap().trim(), sid3.as_str());
    assert_ne!(sid3, sid);

    // Wait briefly so detached turn settles before shutdown
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let stored3 = store.get_active_branch(&sid3).unwrap();
    assert!(
        stored3.len() >= 2,
        "expected detached session to execute on daemon"
    );

    server_task.abort();
    runtime.shutdown().await;

    // 4. Offline daemon returns a clear error
    let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_addr = closed_listener.local_addr().unwrap();
    drop(closed_listener);
    let mut out4 = Vec::new();
    let err = run_against_daemon(
        &format!("http://{closed_addr}"),
        &RunArgs {
            node: None,
            prompt: None,
            cwd: None,
            provider: None,
            model: None,
            thinking: None,
            session: None,
            json: false,
            detach: false,
            host: None,
            port: None,
        },
        "Should fail".to_string(),
        None,
        &mut out4,
    )
    .await
    .unwrap_err();
    assert!(
        err.to_string().contains("door serve is not running"),
        "unexpected error: {err}"
    );
}

#[tokio::test]
async fn federation_hub_spoke_proxy_blobs_cross_node_spawn_and_outbox() {
    use door_ext::LuaExtCatalog;
    use door_llm::ModelCatalog;
    use door_mcp::McpManager;
    use door_proto::{
        AgentSpawnRequest, CreateSessionRequest, DoorConfig, DoorResult, FederationConfig,
        FederationPeerConfig, LlmRequest, LlmStreamEvent, LlmTransport, MsgId, NodeId, NodePort,
        RemoteDeliverRequest, ScopesConfig, ServerConfig, SessionCommand, StopReason, TokenUsage,
    };
    use door_runtime::{NodeRuntime, StoreMcpPersistence};
    use door_server::{DoorServerState, FederatedAgentBus, FederationManager, build_router};
    use futures::stream;
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    struct StaticReplyLlm(String);
    #[async_trait::async_trait]
    impl LlmTransport for StaticReplyLlm {
        async fn stream(
            &self,
            _req: LlmRequest,
            _cancel: CancellationToken,
        ) -> DoorResult<door_proto::LlmEventStream> {
            let reply = self.0.clone();
            let evs = vec![
                Ok(LlmStreamEvent::TextDelta(reply)),
                Ok(LlmStreamEvent::Done {
                    stop_reason: StopReason::EndTurn,
                    usage: TokenUsage {
                        input: 5,
                        output: 3,
                        cache_read: 0,
                        cache_write: 0,
                    },
                }),
            ];
            Ok(Box::pin(stream::iter(evs)))
        }
    }

    let tmp_hub = TempDir::new("fed-hub");
    let tmp_spoke = TempDir::new("fed-spoke");
    let spoke_work = tmp_spoke.path().join("workspace");
    std::fs::create_dir_all(&spoke_work).unwrap();
    std::fs::write(spoke_work.join("hello.txt"), "from spoke").unwrap();

    // Pre-bind listeners so hub and spoke know each other's URLs upfront.
    let hub_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub_addr = hub_listener.local_addr().unwrap();
    let hub_url = format!("http://{hub_addr}");

    let spoke_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let spoke_addr = spoke_listener.local_addr().unwrap();
    let spoke_url = format!("http://{spoke_addr}");

    let secret = "test-fed-secret-123".to_string();

    // --- Build Spoke ---
    let spoke_paths = DoorPaths::from_dirs(
        tmp_spoke.path().join("cfg"),
        tmp_spoke.path().join("data"),
        tmp_spoke.path().join("run"),
    );
    let mut spoke_cfg = DoorConfig {
        node_id: "spoke".to_string(),
        federation: FederationConfig {
        label: Some("Spoke Node".to_string()),
        auth_token: Some(secret.clone()),
        hub_url: Some(hub_url.clone()),
            allow_spawn_from: vec!["hub".to_string()],
            ..FederationConfig::default()
        },
        ..DoorConfig::default()
    };
    spoke_cfg.auto_title.enabled = false;

    let spoke_store = DoorStore::open(spoke_paths.db_path(), spoke_paths.blobs_dir()).unwrap();
    let spoke_mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(spoke_store.clone())));
    let spoke_rt = NodeRuntime::new(
        spoke_cfg.clone(),
        spoke_paths.clone(),
        spoke_store.clone(),
        ModelCatalog::default_magpie(),
        Arc::new(StaticReplyLlm("spoke subagent finished!".to_string())),
        spoke_mcp,
        Arc::new(LuaExtCatalog::new(spoke_paths.hooks_dir())),
        ScopesConfig::default(),
    );
    let spoke_fed = FederationManager::new(
        spoke_rt.clone(),
        spoke_store.clone(),
        spoke_cfg.federation.clone(),
        Some(spoke_paths.config_dir.clone()),
    )
    .unwrap();
    spoke_rt.set_agent_bus(FederatedAgentBus::new(
        spoke_rt.local_agent_bus(),
        spoke_fed.clone(),
    ));

    let spoke_cancel = CancellationToken::new();
    let spoke_state = DoorServerState::with_federation(
        spoke_rt.clone(),
        spoke_store.clone(),
        ServerConfig::default(),
        spoke_fed.clone(),
    )
    .unwrap();
    let spoke_router = build_router(spoke_state);
    spoke_fed.start_background_tasks(spoke_cancel.clone());
    let spoke_server_cancel = spoke_cancel.clone();
    let spoke_task = tokio::spawn(async move {
        let _ = axum::serve(spoke_listener, spoke_router)
            .with_graceful_shutdown(spoke_server_cancel.cancelled_owned())
            .await;
    });

    // --- Build Hub ---
    let hub_paths = DoorPaths::from_dirs(
        tmp_hub.path().join("cfg"),
        tmp_hub.path().join("data"),
        tmp_hub.path().join("run"),
    );
    let mut hub_cfg = DoorConfig {
        node_id: "hub".to_string(),
        ..DoorConfig::default()
    };
    hub_cfg.auto_title.enabled = false;
    hub_cfg.federation.label = Some("Hub Node".to_string());
    hub_cfg.federation.allow_spawn_from = vec!["spoke".to_string()];
    hub_cfg.federation.peers.insert(
        "spoke".to_string(),
        FederationPeerConfig {
            label: Some("Spoke Node".to_string()),
            urls: vec![spoke_url.clone()],
            token: Some(secret.clone()),
            allow_spawn_from: vec!["hub".to_string()],
            ..FederationPeerConfig::default()
        },
    );

    let hub_store = DoorStore::open(hub_paths.db_path(), hub_paths.blobs_dir()).unwrap();
    let hub_mcp = McpManager::new(Arc::new(StoreMcpPersistence::new(hub_store.clone())));
    let hub_rt = NodeRuntime::new(
        hub_cfg.clone(),
        hub_paths.clone(),
        hub_store.clone(),
        ModelCatalog::default_magpie(),
        Arc::new(StaticReplyLlm("hub parent reply".to_string())),
        hub_mcp,
        Arc::new(LuaExtCatalog::new(hub_paths.hooks_dir())),
        ScopesConfig::default(),
    );
    let hub_fed = FederationManager::new(
        hub_rt.clone(),
        hub_store.clone(),
        hub_cfg.federation.clone(),
        Some(hub_paths.config_dir.clone()),
    )
    .unwrap();
    hub_rt.set_agent_bus(FederatedAgentBus::new(
        hub_rt.local_agent_bus(),
        hub_fed.clone(),
    ));

    let hub_cancel = CancellationToken::new();
    let hub_state = DoorServerState::with_federation(
        hub_rt.clone(),
        hub_store.clone(),
        ServerConfig::default(),
        hub_fed.clone(),
    )
    .unwrap();
    let hub_router = build_router(hub_state);
    hub_fed.start_background_tasks(hub_cancel.clone());
    let hub_server_cancel = hub_cancel.clone();
    let hub_task = tokio::spawn(async move {
        let _ = axum::serve(hub_listener, hub_router)
            .with_graceful_shutdown(hub_server_cancel.cancelled_owned())
            .await;
    });

    let client = reqwest::Client::new();

    // 1. Auth enforcement checks on /api/internal/* and /api/fed/*
    let unauth_internal = client
        .post(format!("{spoke_url}/api/internal/agent/stop"))
        .json(&serde_json::json!({
            "parentSessionId": "s1",
            "parentNodeId": "hub"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_internal.status(), reqwest::StatusCode::UNAUTHORIZED);

    let bad_fed = client
        .get(format!("{hub_url}/api/fed/nodes"))
        .header("x-door-from-node", "spoke")
        .bearer_auth("wrong-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_fed.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. Wait for hub to connect to spoke via SSE watcher
    let mut spoke_online = false;
    for _ in 0..40 {
        let nodes: serde_json::Value = client
            .get(format!("{hub_url}/api/nodes"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if nodes["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "spoke" && n["online"] == true)
        {
            spoke_online = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(spoke_online, "hub should mark spoke online");

    // 3. Create session on spoke through hub, verify merged catalog and proxied files_tree
    let create_resp: serde_json::Value = client
        .post(format!("{hub_url}/api/sessions"))
        .json(&CreateSessionRequest {
            node_id: Some(NodeId("spoke".to_string())),
            cwd: spoke_work.display().to_string(),
            title: Some("Remote Session".to_string()),
            provider: None,
            model_id: None,
            thinking_level: None,
            initial_message: Some("Hello remote spoke".to_string()),
            initial_images: Vec::new(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let remote_sid = create_resp["session"]["id"].as_str().unwrap().to_string();
    assert_eq!(create_resp["session"]["nodeId"], "spoke");

    // Proxied snapshot works immediately after creation (no race condition)
    let snap_resp: serde_json::Value = client
        .get(format!("{hub_url}/api/sessions/{remote_sid}/snapshot"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snap_resp["meta"]["id"], remote_sid);
    assert_eq!(snap_resp["meta"]["nodeId"], "spoke");

    // Proxied files_tree with ?node=spoke sees spoke's hello.txt
    let tree_url = reqwest::Url::parse_with_params(
        &format!("{hub_url}/api/files/tree"),
        &[
            ("dir", spoke_work.to_string_lossy().as_ref()),
            ("node", "spoke"),
        ],
    )
    .unwrap();
    let tree_resp: serde_json::Value = client
        .get(tree_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        tree_resp["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "hello.txt")
    );

    // 4. Read-through blob cache on hub
    let blob_hash = spoke_store
        .put_blob(&NodeId("spoke".to_string()), b"remote-blob-payload", "text/plain")
        .unwrap();
    let blob_bytes = client
        .get(format!("{hub_url}/api/blobs/{blob_hash}?node=spoke"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(blob_bytes.as_ref(), b"remote-blob-payload");
    // Now cached locally on hub
    let (cached_bytes, _) = hub_store.get_blob(&blob_hash).expect("cached blob");
    assert_eq!(cached_bytes, b"remote-blob-payload");

    // 5. Cross-node agent_spawn (hub parent -> spoke child) + automatic result delivery + catalog stitch
    let parent = hub_rt
        .create_session(CreateSessionRequest {
            node_id: None,
            cwd: tmp_hub.path().display().to_string(),
            title: Some("Hub Parent".to_string()),
            ..CreateSessionRequest::default()
        })
        .await
        .unwrap();

    let spawned = hub_rt
        .agent_bus()
        .spawn(AgentSpawnRequest {
            parent_session_id: parent.id.clone(),
            name: "remote-worker".to_string(),
            prompt: "Do work on spoke".to_string(),
            cwd: Some(spoke_work.display().to_string()),
            template: None,
            provider: None,
            model_id: None,
            thinking_level: None,
            node_id: Some(NodeId("spoke".to_string())),
        })
        .await
        .expect("cross-node spawn");
    assert_eq!(spawned.node_id, NodeId("spoke".to_string()));

    // Wait for spoke subagent to finish and deliver result back to hub parent!
    let mut delivered_to_parent = false;
    for _ in 0..50 {
        let entries = hub_store.get_active_branch(&parent.id).unwrap();
        if entries
            .iter()
            .any(|e| e.payload.searchable_text().contains("spoke subagent finished!"))
        {
            delivered_to_parent = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        delivered_to_parent,
        "spoke subagent result should be delivered back to hub parent session"
    );

    // Wait for merged catalog to stitch remote subagent under hub parent
    let mut stitched = false;
    for _ in 0..30 {
        let sessions = hub_fed.list_merged_sessions().await.unwrap();
        if let Some(p) = sessions.iter().find(|s| s.id == parent.id)
            && p.subagents
                .iter()
                .any(|sub| sub.id == spawned.session_id && sub.node_id == NodeId("spoke".to_string()))
        {
            stitched = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(stitched, "hub merged catalog should stitch remote subagent onto parent");

    // 6. Shut down spoke -> verify hub marks spoke offline, preserves cached session, and queues outbox
    spoke_cancel.cancel();
    spoke_task.abort();

    let mut marked_offline = false;
    for _ in 0..40 {
        let sessions = hub_fed.list_merged_sessions().await.unwrap();
        if let Some(rs) = sessions.iter().find(|s| s.id.as_str() == remote_sid)
            && rs.node_offline
        {
            marked_offline = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        marked_offline,
        "hub should preserve cached spoke session with nodeOffline=true when spoke stops"
    );

    let deliver_resp = hub_fed
        .hub_deliver_command(RemoteDeliverRequest {
            target_node_id: NodeId("spoke".to_string()),
            target_session_id: door_proto::SessionId(remote_sid.clone()),
            command: SessionCommand::DeliverSubagentResult {
                msg_id: MsgId::new(),
                subagent_id: door_proto::SessionId("sub-x".to_string()),
                subagent_ref: "subx".to_string(),
                subagent_name: "late".to_string(),
                status: "done".to_string(),
                output: "queued while offline".to_string(),
                template: None,
                model: None,
                turns: Some(1),
                tokens: Some(10),
            },
        })
        .await
        .expect("deliver while offline queues in outbox");
    assert!(deliver_resp.queued);
    assert_eq!(
        hub_store
            .list_due_outbox(Some(&NodeId("spoke".to_string())), i64::MAX, 10)
            .unwrap()
            .len(),
        1
    );

    hub_cancel.cancel();
    hub_task.abort();
    hub_rt.shutdown().await;
    spoke_rt.shutdown().await;
}
