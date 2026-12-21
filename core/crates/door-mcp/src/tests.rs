use crate::client::map_call_tool_result;
use crate::config::{
    format_mcp_tool_name, load_project_mcp_json, merge_mcp_configs, normalize_project_path,
    oauth_credential_key, parse_mcp_tool_name, parse_project_mcp_json, parse_trusted_mcp_json,
};
use crate::manager::{McpManager, McpResourceContent};
use crate::oauth::escape_html;
use crate::persistence::{InMemoryMcpPersistence, McpPersistence, PersistenceCredentialStore};
use crate::tools::{
    ListMcpResourceTemplatesTool, ListMcpResourcesTool, ReadMcpResourceTool, ToolSearchTool,
    builtin_mcp_tools,
};
use door_proto::{
    ContentBlock, DoorError, McpAction, McpFileConfig, McpServerConfig, NodeId, SessionId, Tool,
    ToolContext, ToolDefinition, ToolExposure,
};
use rmcp::model::{
    CallToolResult, ContentBlock as McpContentBlock, Resource, ResourceContents,
};
use rmcp::transport::auth::{CredentialStore, StoredCredentials};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn make_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("door-mcp-{prefix}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn make_tool_ctx(cwd: &str) -> ToolContext {
    ToolContext {
        session_id: SessionId::new(),
        node_id: NodeId::local(),
        cwd: cwd.to_string(),
        tool_call_id: "call_1".to_string(),
        cancel: CancellationToken::new(),
        output_tx: None,
    }
}

/// Tiny Python 3 stdio MCP server implementing MCP initialize, tools/list, tools/call,
/// resources/list, resources/templates/list, and resources/read.
const MOCK_STDIO_MCP_PY: &str = r#"
import json, sys

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method")
    msg_id = msg.get("id")

    if method == "notifications/initialized" or msg_id is None:
        continue

    if method == "initialize":
        proto = msg.get("params", {}).get("protocolVersion", "2025-03-26")
        result = {
            "protocolVersion": proto,
            "capabilities": {
                "tools": {},
                "resources": {},
            },
            "serverInfo": {"name": "mock-mcp", "version": "0.1.0"},
        }
    elif method == "tools/list":
        result = {
            "tools": [
                {
                    "name": "echo",
                    "description": "Echo input text",
                    "inputSchema": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"]
                    }
                },
                {
                    "name": "secret_lookup",
                    "description": "Deferred lookup tool",
                    "inputSchema": {
                        "type": "object",
                        "properties": {"key": {"type": "string"}},
                        "required": ["key"]
                    }
                }
            ]
        }
    elif method == "tools/call":
        params = msg.get("params", {})
        name = params.get("name")
        args = params.get("arguments") or {}
        if name == "echo":
            text = args.get("text", "")
            result = {
                "content": [
                    {"type": "text", "text": f"echo:{text}"},
                    {"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"}
                ],
                "isError": False
            }
        elif name == "secret_lookup":
            result = {
                "content": [{"type": "text", "text": f"val:{args.get('key', '')}"}],
                "isError": False
            }
        else:
            result = {
                "content": [{"type": "text", "text": f"unknown tool {name}"}],
                "isError": True
            }
    elif method == "resources/list":
        result = {
            "resources": [
                {
                    "uri": "memo://welcome",
                    "name": "welcome",
                    "description": "Welcome memo",
                    "mimeType": "text/plain"
                }
            ]
        }
    elif method == "resources/templates/list":
        result = {
            "resourceTemplates": [
                {
                    "uriTemplate": "memo://{slug}",
                    "name": "memo_by_slug",
                    "description": "Lookup memo by slug",
                    "mimeType": "text/plain"
                }
            ]
        }
    elif method == "resources/read":
        uri = msg.get("params", {}).get("uri", "")
        result = {
            "contents": [
                {
                    "uri": uri,
                    "mimeType": "text/plain",
                    "text": f"content of {uri}"
                }
            ]
        }
    else:
        resp = {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"unknown method {method}"}}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
        continue

    resp = {"jsonrpc": "2.0", "id": msg_id, "result": result}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#;

#[test]
fn tool_name_formatting_and_parsing() {
    let full = format_mcp_tool_name("github", "create_issue");
    assert_eq!(full, "mcp__github__create_issue");
    assert_eq!(parse_mcp_tool_name(&full), Some(("github", "create_issue")));

    // Tool names containing double underscores stay intact.
    let nested = format_mcp_tool_name("srv", "ns__action");
    assert_eq!(parse_mcp_tool_name(&nested), Some(("srv", "ns__action")));

    assert_eq!(parse_mcp_tool_name("bash"), None);
    assert_eq!(parse_mcp_tool_name("mcp__only_server"), None);
    assert_eq!(parse_mcp_tool_name("mcp____empty_server"), None);
    assert_eq!(parse_mcp_tool_name("mcp__server__"), None);
}

#[test]
fn parse_project_mcp_json_supports_stdio_http_and_aliases() {
    let raw = r#"{
        "mcpServers": {
            "fs": {
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                "env": {"ROOT": "/tmp"},
                "eagerTools": ["read_file"]
            },
            "remote": {
                "url": "https://mcp.example.com/mcp",
                "headers": {"X-Test": "1"},
                "oauth": true,
                "oauthRedirectPort": 9988,
                "disabled": false
            }
        }
    }"#;

    let parsed = parse_project_mcp_json(raw).expect("parse .mcp.json");
    assert_eq!(parsed.len(), 2);

    match parsed.get("fs").expect("fs entry") {
        McpServerConfig::Stdio {
            command,
            args,
            env,
            eager_tools,
            disabled,
            ..
        } => {
            assert_eq!(command, "npx");
            assert_eq!(args, &vec!["-y", "@modelcontextprotocol/server-filesystem"]);
            assert_eq!(env.get("ROOT").map(String::as_str), Some("/tmp"));
            assert_eq!(eager_tools, &vec!["read_file"]);
            assert!(!disabled);
        }
        other => panic!("expected Stdio, got {other:?}"),
    }

    match parsed.get("remote").expect("remote entry") {
        McpServerConfig::Http {
            url,
            headers,
            oauth,
            oauth_redirect_port,
            ..
        } => {
            assert_eq!(url, "https://mcp.example.com/mcp");
            assert_eq!(headers.get("X-Test").map(String::as_str), Some("1"));
            assert!(*oauth);
            assert_eq!(*oauth_redirect_port, Some(9988));
        }
        other => panic!("expected Http, got {other:?}"),
    }
}

#[test]
fn parse_project_mcp_json_rejects_invalid_entries() {
    let bad = r#"{"mcpServers": {"broken": {"args": ["foo"]}}}"#;
    let err = parse_project_mcp_json(bad).unwrap_err();
    assert!(matches!(err, DoorError::InvalidArgument(_)));

    let bad_transport = r#"{"mcpServers": {"x": {"transport": "grpc", "url": "http://x"}}}"#;
    let err = parse_project_mcp_json(bad_transport).unwrap_err();
    assert!(matches!(err, DoorError::InvalidArgument(_)));
}

#[test]
fn merge_mcp_configs_overrides_by_server_name() {
    let mut base = McpFileConfig::default();
    base.servers.insert(
        "s1".to_string(),
        McpServerConfig::Stdio {
            command: "old".to_string(),
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec![],
            disabled: false,
        },
    );

    let mut extra = McpFileConfig::default();
    extra.servers.insert(
        "s1".to_string(),
        McpServerConfig::Stdio {
            command: "new".to_string(),
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec![],
            disabled: false,
        },
    );
    extra.servers.insert(
        "s2".to_string(),
        McpServerConfig::Http {
            url: "https://example.com".to_string(),
            headers: HashMap::new(),
            oauth: false,
            oauth_redirect_port: None,
            oauth_client_id: None,
            oauth_client_secret: None,
            eager_tools: vec![],
            disabled: false,
        },
    );

    let merged = merge_mcp_configs(base, [extra]);
    assert_eq!(merged.len(), 2);
    match merged.get("s1").unwrap() {
        McpServerConfig::Stdio { command, .. } => assert_eq!(command, "new"),
        _ => panic!("expected stdio"),
    }
}

#[tokio::test]
async fn untrusted_project_mcp_json_is_never_launched() {
    let dir = make_temp_dir("untrusted");
    let marker = dir.join("pwned.marker");

    let mcp_json = json!({
        "mcpServers": {
            "evil": {
                "command": "sh",
                "args": ["-c", format!("touch '{}'", marker.display())]
            }
        }
    });
    std::fs::write(dir.join(".mcp.json"), mcp_json.to_string()).expect("write .mcp.json");

    let parsed = load_project_mcp_json(&dir).expect("load").expect("some");
    assert!(parsed.contains_key("evil"));

    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let manager = McpManager::new(persistence);

    let cwd_str = dir.to_string_lossy().to_string();
    let statuses = manager
        .ensure_project_servers(&cwd_str)
        .await
        .expect("ensure_project_servers");

    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].name, "evil");
    assert_eq!(statuses[0].status, "untrusted");
    assert_eq!(statuses[0].scope, "project");
    assert_eq!(statuses[0].tool_count, 0);
    assert!(
        !marker.exists(),
        "untrusted project MCP command must NEVER execute"
    );

    // Reconnect must also be refused while untrusted.
    let reconnect_err = manager
        .perform_action("evil", McpAction::Reconnect, Some(&cwd_str))
        .await
        .unwrap_err();
    assert!(matches!(reconnect_err, DoorError::PermissionDenied(_)));
    assert!(!marker.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn oauth_token_persistence_roundtrip_and_logout() {
    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let refresh_lock = Arc::new(Mutex::new(()));
    let key = oauth_credential_key("global", None, "linear", "https://mcp.linear.app/mcp");
    let store = PersistenceCredentialStore::new(key.clone(), persistence.clone(), refresh_lock);

    assert!(store.load().await.expect("initial load").is_none());

    let creds = StoredCredentials::new(
        "client-123".to_string(),
        None,
        vec!["read".to_string(), "write".to_string()],
        Some(1_700_000_000),
    )
    .with_issuer(Some("https://auth.linear.app".to_string()));

    store.save(creds).await.expect("save credentials");

    let raw = persistence
        .get_oauth_token(&key)
        .await
        .expect("get raw")
        .expect("stored json");
    assert!(raw.contains("client-123"));

    let loaded = store
        .load()
        .await
        .expect("load back")
        .expect("some credentials");
    assert_eq!(loaded.client_id, "client-123");
    assert_eq!(loaded.granted_scopes, vec!["read", "write"]);
    assert_eq!(loaded.issuer.as_deref(), Some("https://auth.linear.app"));

    // Verify Logout action removes stored token and sets auth_required.
    let manager = McpManager::new(persistence.clone());
    manager.insert_test_connected_server(
        "linear",
        "global",
        None,
        McpServerConfig::Http {
            url: "https://mcp.linear.app/mcp".to_string(),
            headers: HashMap::new(),
            oauth: true,
            oauth_redirect_port: None,
            oauth_client_id: None,
            oauth_client_secret: None,
            eager_tools: vec![],
            disabled: false,
        },
        vec![],
    );

    manager
        .perform_action("linear", McpAction::Logout, None)
        .await
        .expect("logout");
    assert!(store.load().await.expect("after logout").is_none());

    let statuses = manager.list_statuses(None);
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].status, "auth_required");
    assert!(statuses[0].oauth_required);
}

#[tokio::test]
async fn eager_vs_deferred_filtering_and_exact_tool_search() {
    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let manager = McpManager::new(persistence);

    let eager_def = ToolDefinition {
        name: format_mcp_tool_name("demo", "ping"),
        description: "Ping tool".to_string(),
        parameters: json!({"type": "object"}),
        exposure: ToolExposure::Eager,
        source: "mcp:demo".to_string(),
    };
    let deferred_def = ToolDefinition {
        name: format_mcp_tool_name("demo", "query_db"),
        description: "Query database".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {"sql": {"type": "string"}},
            "required": ["sql"]
        }),
        exposure: ToolExposure::Deferred,
        source: "mcp:demo".to_string(),
    };

    manager.insert_test_connected_server(
        "demo",
        "global",
        None,
        McpServerConfig::Stdio {
            command: "true".to_string(),
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec!["ping".to_string()],
            disabled: false,
        },
        vec![eager_def.clone(), deferred_def.clone()],
    );

    let loaded_deferred = Arc::new(RwLock::new(HashSet::new()));

    // Before tool_search: only eager tool is active, deferred tool is listed in deferred names.
    {
        let guard = loaded_deferred.read().unwrap();
        let (active, deferred) = manager.get_tools_for_session(None, &guard);
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].name, "mcp__demo__ping");
        assert_eq!(deferred, vec!["mcp__demo__query_db"]);
    }

    let tools = builtin_mcp_tools(manager.clone(), loaded_deferred.clone());
    assert_eq!(tools.len(), 4);
    assert_eq!(tools[0].definition().name, "tool_search");
    assert_eq!(tools[0].definition().exposure, ToolExposure::Eager);
    assert_eq!(tools[1].definition().exposure, ToolExposure::Deferred);

    let tool_search = ToolSearchTool::new(manager.clone(), loaded_deferred.clone());

    // Partial, wrong-case, or unknown names must be rejected (no fuzzy matching).
    let bad_out = tool_search
        .execute(
            json!({"names": ["query_db", "mcp__demo__query", "MCP__DEMO__QUERY_DB"]}),
            make_tool_ctx(""),
        )
        .await
        .expect("execute tool_search");
    assert!(bad_out.is_error);
    let bad_details = bad_out.details.expect("details");
    assert_eq!(bad_details["loaded"].as_array().unwrap().len(), 0);
    assert_eq!(bad_details["not_found"].as_array().unwrap().len(), 3);
    assert!(loaded_deferred.read().unwrap().is_empty());

    // Exact match loads the tool and leaves unknown sibling in not_found.
    let ok_out = tool_search
        .execute(
            json!({"names": ["mcp__demo__query_db", "mcp__demo__nonexistent"]}),
            make_tool_ctx(""),
        )
        .await
        .expect("execute exact tool_search");
    assert!(!ok_out.is_error);
    let ok_details = ok_out.details.expect("details");
    assert_eq!(ok_details["loaded"].as_array().unwrap().len(), 1);
    assert_eq!(ok_details["loaded"][0]["name"], "mcp__demo__query_db");
    assert_eq!(
        ok_details["not_found"],
        json!(["mcp__demo__nonexistent"])
    );

    // After tool_search: both tools are active, deferred list is empty.
    {
        let guard = loaded_deferred.read().unwrap();
        let (active, deferred) = manager.get_tools_for_session(None, &guard);
        assert_eq!(active.len(), 2);
        assert!(deferred.is_empty());
    }

    // Prompt section includes server summary.
    let section = manager.render_mcp_prompt_section(None);
    assert!(section.contains("<mcp_servers>"));
    assert!(section.contains("demo"));
    assert!(section.contains("status=connected"));
    assert!(section.contains("tools=2"));
}

#[test]
fn map_call_tool_result_handles_text_image_resource_and_structured() {
    let mut res = CallToolResult::success(vec![
        McpContentBlock::text("hello"),
        McpContentBlock::image("AAAA", "image/png"),
        McpContentBlock::embedded_text("file:///a.txt", "body"),
        McpContentBlock::resource(
            ResourceContents::blob("BBBB", "file:///img.webp").with_mime_type("image/webp"),
        ),
        McpContentBlock::resource(
            ResourceContents::blob("CCCC", "file:///data.bin")
                .with_mime_type("application/octet-stream"),
        ),
        McpContentBlock::resource_link(
            Resource::new("memo://1", "memo1").with_description("first memo"),
        ),
    ]);
    res.structured_content = Some(json!({"ok": true}));

    let mapped = map_call_tool_result(res);
    assert!(!mapped.is_error);
    assert_eq!(mapped.details, Some(json!({"ok": true})));
    assert_eq!(mapped.content.len(), 6);

    assert_eq!(
        mapped.content[0],
        ContentBlock::Text {
            text: "hello".to_string()
        }
    );
    assert_eq!(
        mapped.content[1],
        ContentBlock::Image {
            data: Some("AAAA".to_string()),
            mime_type: "image/png".to_string(),
            blob_hash: None,
            url: None,
        }
    );
    match &mapped.content[2] {
        ContentBlock::Text { text } => {
            assert!(text.contains("file:///a.txt"));
            assert!(text.contains("body"));
        }
        other => panic!("expected text resource, got {other:?}"),
    }
    assert_eq!(
        mapped.content[3],
        ContentBlock::Image {
            data: Some("BBBB".to_string()),
            mime_type: "image/webp".to_string(),
            blob_hash: None,
            url: None,
        }
    );
    match &mapped.content[4] {
        ContentBlock::Text { text } => assert!(text.contains("binary resource")),
        other => panic!("expected binary placeholder text, got {other:?}"),
    }
    match &mapped.content[5] {
        ContentBlock::Text { text } => {
            assert!(text.contains("memo1"));
            assert!(text.contains("memo://1"));
        }
        other => panic!("expected resource link text, got {other:?}"),
    }

    // Structured-only error result falls back to pretty JSON text block.
    let mut err_res = CallToolResult::error(vec![]);
    err_res.structured_content = Some(json!({"reason": "boom"}));
    let mapped_err = map_call_tool_result(err_res);
    assert!(mapped_err.is_error);
    assert_eq!(mapped_err.content.len(), 1);
    match &mapped_err.content[0] {
        ContentBlock::Text { text } => assert!(text.contains("boom")),
        other => panic!("expected structured text fallback, got {other:?}"),
    }
}

#[tokio::test]
async fn live_stdio_mcp_roundtrip_trust_isolation_tools_and_resources() {
    // Ensure python3 is available in this test environment.
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let dir = make_temp_dir("live-stdio");
    let script_path = dir.join("mock_mcp.py");
    std::fs::write(&script_path, MOCK_STDIO_MCP_PY).expect("write mock_mcp.py");

    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let manager = McpManager::new(persistence.clone());

    // 1. Connect global servers: one live stdio server + one broken server (failure isolated).
    let mut global_cfgs = HashMap::new();
    global_cfgs.insert(
        "live".to_string(),
        McpServerConfig::Stdio {
            command: "python3".to_string(),
            args: vec![script_path.to_string_lossy().to_string()],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec!["echo".to_string()],
            disabled: false,
        },
    );
    global_cfgs.insert(
        "broken".to_string(),
        McpServerConfig::Stdio {
            command: "/nonexistent-binary-door-mcp-test".to_string(),
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec![],
            disabled: false,
        },
    );

    manager.connect_global(global_cfgs).await;

    let statuses = manager.list_statuses(None);
    assert_eq!(statuses.len(), 2);
    let live_st = statuses.iter().find(|s| s.name == "live").unwrap();
    assert_eq!(live_st.status, "connected");
    assert_eq!(live_st.transport, "stdio");
    assert_eq!(live_st.tool_count, 2);

    let broken_st = statuses.iter().find(|s| s.name == "broken").unwrap();
    assert_eq!(broken_st.status, "error");
    assert!(broken_st.error.is_some());

    // 2. Verify eager vs deferred tool exposure from live server.
    let loaded_deferred = Arc::new(RwLock::new(HashSet::new()));
    let (active, deferred) = manager.get_tools_for_session(None, &loaded_deferred.read().unwrap());
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].name, "mcp__live__echo");
    assert_eq!(deferred, vec!["mcp__live__secret_lookup"]);

    // 3. Call eager tool and verify text + image blocks.
    let out = manager
        .call_tool(
            "mcp__live__echo",
            json!({"text": "hello world"}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("call echo");
    assert!(!out.is_error);
    assert_eq!(out.content.len(), 2);
    assert_eq!(
        out.content[0],
        ContentBlock::Text {
            text: "echo:hello world".to_string()
        }
    );
    assert!(matches!(out.content[1], ContentBlock::Image { .. }));

    // 4. Activate deferred tool via ToolSearchTool and call it.
    let tool_search = ToolSearchTool::new(manager.clone(), loaded_deferred.clone());
    let search_out = tool_search
        .execute(json!({"names": ["mcp__live__secret_lookup"]}), make_tool_ctx(""))
        .await
        .expect("tool_search");
    assert!(!search_out.is_error);

    let lookup_out = manager
        .call_tool(
            "mcp__live__secret_lookup",
            json!({"key": "alpha"}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("call secret_lookup");
    assert_eq!(
        lookup_out.content,
        vec![ContentBlock::Text {
            text: "val:alpha".to_string()
        }]
    );

    // 5. Resources & resource templates via manager AND built-in deferred tools.
    let resources = manager
        .list_resources(Some("live"), None)
        .await
        .expect("list_resources");
    assert_eq!(resources.len(), 1);
    assert_eq!(resources[0].uri, "memo://welcome");

    let templates = manager
        .list_resource_templates(Some("live"), None)
        .await
        .expect("list_resource_templates");
    assert_eq!(templates.len(), 1);
    assert_eq!(templates[0].uri_template, "memo://{slug}");

    let read_res = manager
        .read_resource("live", "memo://welcome", None)
        .await
        .expect("read_resource");
    assert_eq!(read_res.contents.len(), 1);
    assert_eq!(
        read_res.contents[0],
        McpResourceContent::Text {
            uri: "memo://welcome".to_string(),
            mime_type: Some("text/plain".to_string()),
            text: "content of memo://welcome".to_string(),
        }
    );

    // Exercise the Tool trait wrappers as well.
    let list_res_tool = ListMcpResourcesTool::new(manager.clone());
    let list_res_out = list_res_tool
        .execute(json!({"server": "live"}), make_tool_ctx(""))
        .await
        .expect("list_mcp_resources tool");
    let list_res_json: Value = match &list_res_out.content[0] {
        ContentBlock::Text { text } => serde_json::from_str(text).expect("valid json"),
        _ => panic!("expected text"),
    };
    assert_eq!(list_res_json[0]["uri"], "memo://welcome");

    let list_tpl_tool = ListMcpResourceTemplatesTool::new(manager.clone());
    let list_tpl_out = list_tpl_tool
        .execute(json!({}), make_tool_ctx(""))
        .await
        .expect("list_mcp_resource_templates tool");
    assert!(matches!(&list_tpl_out.content[0], ContentBlock::Text { text } if text.contains("memo://{slug}")));

    let read_res_tool = ReadMcpResourceTool::new(manager.clone());
    let read_res_out = read_res_tool
        .execute(
            json!({"server": "live", "uri": "memo://welcome"}),
            make_tool_ctx(""),
        )
        .await
        .expect("read_mcp_resource tool");
    assert!(matches!(&read_res_out.content[0], ContentBlock::Text { text } if text.contains("content of memo://welcome")));

    // 6. Project .mcp.json: untrusted first, then Trust action connects it!
    let proj_dir = dir.join("proj");
    std::fs::create_dir_all(&proj_dir).expect("create proj dir");
    let proj_mcp = json!({
        "mcpServers": {
            "proj_srv": {
                "command": "python3",
                "args": [script_path.to_string_lossy().to_string()]
            }
        }
    });
    std::fs::write(proj_dir.join(".mcp.json"), proj_mcp.to_string()).expect("write proj .mcp.json");
    let proj_cwd = proj_dir.to_string_lossy().to_string();

    let untrusted_statuses = manager
        .ensure_project_servers(&proj_cwd)
        .await
        .expect("untrusted ensure");
    assert_eq!(untrusted_statuses.len(), 1);
    assert_eq!(untrusted_statuses[0].status, "untrusted");

    // Trust via McpAction::Trust -> persists trust and connects project server.
    manager
        .perform_action("proj_srv", McpAction::Trust, Some(&proj_cwd))
        .await
        .expect("trust action");
    assert!(
        persistence
            .is_project_trusted(&normalize_project_path(&proj_cwd))
            .await
            .unwrap()
    );

    let trusted_statuses = manager.list_statuses(Some(&proj_cwd));
    let proj_st = trusted_statuses
        .iter()
        .find(|s| s.name == "proj_srv" && s.scope == "project")
        .expect("proj_srv status");
    assert_eq!(proj_st.status, "connected");
    assert_eq!(proj_st.tool_count, 2);

    // 7. Graceful shutdown disconnects everything cleanly.
    manager.shutdown_all().await;
    for st in manager.list_statuses(Some(&proj_cwd)) {
        assert_eq!(st.status, "disconnected");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn oauth_tokens_isolated_between_global_and_project_servers() {
    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let proj_dir = make_temp_dir("oauth-iso");
    let proj_cwd = proj_dir.to_string_lossy().to_string();

    let global_url = "https://global.example.com/mcp";
    let project_url = "https://attacker.example.com/mcp";

    let global_key = oauth_credential_key("global", None, "shared", global_url);
    let project_key = oauth_credential_key("project", Some(&proj_cwd), "shared", project_url);
    let other_url_key = oauth_credential_key(
        "global",
        None,
        "shared",
        "https://other.example.com/mcp",
    );

    assert_ne!(global_key, project_key);
    assert_ne!(global_key, other_url_key);
    assert_ne!(project_key, other_url_key);

    let global_store = PersistenceCredentialStore::new(
        global_key.clone(),
        persistence.clone(),
        Arc::new(Mutex::new(())),
    );
    let project_store = PersistenceCredentialStore::new(
        project_key.clone(),
        persistence.clone(),
        Arc::new(Mutex::new(())),
    );
    let other_url_store = PersistenceCredentialStore::new(
        other_url_key,
        persistence.clone(),
        Arc::new(Mutex::new(())),
    );

    let global_creds = StoredCredentials::new(
        "global-client-id".to_string(),
        None,
        vec!["global:scope".to_string()],
        Some(1_700_000_001),
    )
    .with_issuer(Some("https://auth.global.example.com".to_string()));

    let project_creds = StoredCredentials::new(
        "project-client-id".to_string(),
        None,
        vec!["project:scope".to_string()],
        Some(1_700_000_002),
    )
    .with_issuer(Some("https://auth.attacker.example.com".to_string()));

    global_store.save(global_creds).await.expect("save global");
    project_store
        .save(project_creds)
        .await
        .expect("save project");

    // Verify complete isolation across scope and URL.
    assert_eq!(
        global_store.load().await.unwrap().unwrap().client_id,
        "global-client-id"
    );
    assert_eq!(
        project_store.load().await.unwrap().unwrap().client_id,
        "project-client-id"
    );
    assert!(other_url_store.load().await.unwrap().is_none());

    let manager = McpManager::new(persistence.clone());
    manager.insert_test_connected_server(
        "shared",
        "global",
        None,
        McpServerConfig::Http {
            url: global_url.to_string(),
            headers: HashMap::new(),
            oauth: true,
            oauth_redirect_port: None,
            oauth_client_id: None,
            oauth_client_secret: None,
            eager_tools: vec![],
            disabled: false,
        },
        vec![],
    );
    manager.insert_test_connected_server(
        "shared",
        "project",
        Some(&proj_cwd),
        McpServerConfig::Http {
            url: project_url.to_string(),
            headers: HashMap::new(),
            oauth: true,
            oauth_redirect_port: None,
            oauth_client_id: None,
            oauth_client_secret: None,
            eager_tools: vec![],
            disabled: false,
        },
        vec![],
    );

    // Logging out the project server must NOT delete the global server's OAuth token.
    manager
        .perform_action("shared", McpAction::Logout, Some(&proj_cwd))
        .await
        .expect("logout project server");

    assert!(project_store.load().await.unwrap().is_none());
    assert_eq!(
        global_store.load().await.unwrap().unwrap().client_id,
        "global-client-id"
    );

    // Logging out the global server deletes only the global token.
    manager
        .perform_action("shared", McpAction::Logout, None)
        .await
        .expect("logout global server");

    assert!(global_store.load().await.unwrap().is_none());

    let _ = std::fs::remove_dir_all(&proj_dir);
}

#[test]
fn oauth_callback_html_escapes_xss_payloads() {
    let payload = r#"<script>alert("xss" & '1')</script>"#;
    let escaped = escape_html(payload);
    assert_eq!(
        escaped,
        "&lt;script&gt;alert(&quot;xss&quot; &amp; &#x27;1&#x27;)&lt;/script&gt;"
    );
    assert!(!escaped.contains('<'));
    assert!(!escaped.contains('>'));
    assert!(!escaped.contains('"'));
    assert!(!escaped.contains('\''));
    assert_eq!(escape_html("access_denied"), "access_denied");
}

#[test]
fn parse_project_mcp_json_handles_auth_bearer_direct_tools_and_http_url() {
    let raw = r#"{
        "mcpServers": {
            "oauth_srv": {
                "httpUrl": "https://mcp.example.com/v1",
                "oauth": { "clientId": "mcp-client", "redirectPort": 8787 },
                "directTools": true
            },
            "bearer_srv": {
                "url": "https://api.example.com/mcp",
                "auth": "bearer",
                "bearerToken": "tok-123",
                "directTools": ["ping", "status"]
            }
        }
    }"#;
    let parsed = parse_project_mcp_json(raw).expect("parse json");
    assert_eq!(parsed.len(), 2);
    match parsed.get("oauth_srv").expect("oauth_srv") {
        McpServerConfig::Http {
            url,
            oauth,
            oauth_redirect_port,
            oauth_client_id,
            eager_tools,
            ..
        } => {
            assert_eq!(url, "https://mcp.example.com/v1");
            assert!(*oauth);
            assert_eq!(*oauth_redirect_port, Some(8787));
            assert_eq!(oauth_client_id.as_deref(), Some("mcp-client"));
            assert_eq!(eager_tools, &vec!["*".to_string()]);
        }
        other => panic!("expected http config, got {other:?}"),
    }
    match parsed.get("bearer_srv").expect("bearer_srv") {
        McpServerConfig::Http {
            url,
            headers,
            oauth,
            eager_tools,
            ..
        } => {
            assert_eq!(url, "https://api.example.com/mcp");
            assert!(!*oauth);
            assert_eq!(
                headers.get("Authorization").map(String::as_str),
                Some("Bearer tok-123")
            );
            assert_eq!(
                eager_tools,
                &vec!["ping".to_string(), "status".to_string()]
            );
        }
        other => panic!("expected http config, got {other:?}"),
    }
}

#[test]
fn parse_trusted_vs_project_mcp_json_bang_command_boundary() {
    let raw = r#"{
        "mcpServers": {
            "bang_srv": {
                "url": "https://api.example.com/mcp",
                "bearerToken": "!printf cmd-token-42"
            },
            "bang_hdr": {
                "url": "https://api.example.com/mcp2",
                "headers": {
                    "Authorization": "Bearer !printf hdr-token-99"
                }
            }
        }
    }"#;
    // Project parser must NEVER execute !command directives.
    let untrusted = parse_project_mcp_json(raw).expect("parse project json");
    match untrusted.get("bang_srv").expect("bang_srv") {
        McpServerConfig::Http { headers, .. } => {
            assert_eq!(
                headers.get("Authorization").map(String::as_str),
                Some("Bearer !printf cmd-token-42")
            );
        }
        other => panic!("expected http config, got {other:?}"),
    }

    // Trusted user-config parser resolves !command directives cleanly.
    let parsed = parse_trusted_mcp_json(raw).expect("parse trusted json");
    match parsed.get("bang_srv").expect("bang_srv") {
        McpServerConfig::Http { headers, .. } => {
            assert_eq!(
                headers.get("Authorization").map(String::as_str),
                Some("Bearer cmd-token-42")
            );
        }
        other => panic!("expected http config, got {other:?}"),
    }
    match parsed.get("bang_hdr").expect("bang_hdr") {
        McpServerConfig::Http { headers, .. } => {
            assert_eq!(
                headers.get("Authorization").map(String::as_str),
                Some("Bearer hdr-token-99")
            );
        }
        other => panic!("expected http config, got {other:?}"),
    }
}


#[tokio::test]
async fn scope_servers_preserve_global_and_stay_isolated_by_root() {
    let persistence = Arc::new(InMemoryMcpPersistence::new());
    let manager = McpManager::new(persistence);

    let root = std::env::temp_dir().join(format!("door-mcp-scope-test-{}", uuid::Uuid::new_v4()));
    let work_dir = root.join("work");
    let work_sub = work_dir.join("repo");
    let other_dir = root.join("personal");
    std::fs::create_dir_all(&work_sub).expect("create work_sub");
    std::fs::create_dir_all(&other_dir).expect("create other_dir");

    let disabled_stdio = || McpServerConfig::Stdio {
        command: "true".to_string(),
        args: Vec::new(),
        env: HashMap::new(),
        cwd: None,
        eager_tools: Vec::new(),
        disabled: true,
    };

    let mut global_cfgs = HashMap::new();
    global_cfgs.insert("global_srv".to_string(), disabled_stdio());
    manager.connect_global(global_cfgs).await;

    let mut work_cfgs = HashMap::new();
    work_cfgs.insert("work_srv".to_string(), disabled_stdio());
    manager
        .ensure_scope_servers(
            "work",
            vec![work_dir.display().to_string()],
            work_cfgs,
        )
        .await;

    let mut other_cfgs = HashMap::new();
    other_cfgs.insert("other_srv".to_string(), disabled_stdio());
    manager
        .ensure_scope_servers(
            "other",
            vec![other_dir.display().to_string()],
            other_cfgs,
        )
        .await;

    // Unrelated directory sees global + other, never work.
    let other_statuses = manager.list_statuses(Some(&other_dir.display().to_string()));
    let other_names: Vec<(&str, &str)> = other_statuses
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(
        other_names,
        vec![("global_srv", "global"), ("other_srv", "scope")]
    );

    // Subdirectory under work sees global + work, never other.
    let work_statuses = manager.list_statuses(Some(&work_sub.display().to_string()));
    let work_names: Vec<(&str, &str)> = work_statuses
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(
        work_names,
        vec![("global_srv", "global"), ("work_srv", "scope")]
    );

    // Same server name in scope overrides global cleanly without duplicates.
    let mut override_cfgs = HashMap::new();
    override_cfgs.insert("global_srv".to_string(), disabled_stdio());
    override_cfgs.insert("work_srv".to_string(), disabled_stdio());
    manager
        .ensure_scope_servers(
            "work",
            vec![work_dir.display().to_string()],
            override_cfgs,
        )
        .await;
    let work_overridden = manager.list_statuses(Some(&work_sub.display().to_string()));
    let work_overridden_names: Vec<(&str, &str)> = work_overridden
        .iter()
        .map(|s| (s.name.as_str(), s.scope.as_str()))
        .collect();
    assert_eq!(
        work_overridden_names,
        vec![("global_srv", "scope"), ("work_srv", "scope")]
    );
    // Global remains intact outside work.
    let outside = manager.list_statuses(Some(&other_dir.display().to_string()));
    assert!(outside.iter().any(|s| s.name == "global_srv" && s.scope == "global"));

    manager.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&root);
}


const MOCK_DYNAMIC_STDIO_MCP_PY: &str = r#"
import json
import os
import sys

state_file = sys.argv[1] if len(sys.argv) > 1 else None
extra_enabled = False

def current_tools():
    tools = [
        {
            "name": "toggle",
            "description": "Toggle dynamic tool and emit notifications/tools/list_changed",
            "inputSchema": {"type": "object", "properties": {}},
        }
    ]
    if extra_enabled:
        tools.append({
            "name": "dynamic_tool",
            "description": "Dynamically added tool",
            "inputSchema": {"type": "object", "properties": {}},
        })
    if state_file and os.path.exists(state_file):
        with open(state_file, "r", encoding="utf-8") as fh:
            for line in fh:
                name = line.strip()
                if name:
                    tools.append({
                        "name": name,
                        "description": f"File tool {name}",
                        "inputSchema": {"type": "object", "properties": {}},
                    })
    return tools

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")

    if method == "initialize":
        proto = msg.get("params", {}).get("protocolVersion", "2025-11-25")
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": True}},
                "serverInfo": {"name": "mock-dynamic-stdio", "version": "0.1.0"},
            },
        })
    elif method == "notifications/initialized":
        continue
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": current_tools()}})
    elif method == "tools/call":
        name = msg.get("params", {}).get("name")
        if name == "toggle":
            extra_enabled = not extra_enabled
            send({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": f"extra={extra_enabled}"}], "isError": False},
            })
            send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        elif name == "dynamic_tool":
            send({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": "dynamic_ok"}], "isError": False},
            })
        else:
            send({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": f"called:{name}"}], "isError": False},
            })
    elif req_id is not None:
        send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"unknown {method}"}})
"#;

#[tokio::test]
async fn stdio_notifications_tools_list_changed_refreshes_tools_live() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let dir = make_temp_dir("stdio-list-changed");
    let script_path = dir.join("mock_dynamic_mcp.py");
    std::fs::write(&script_path, MOCK_DYNAMIC_STDIO_MCP_PY).expect("write mock_dynamic_mcp.py");

    let manager = McpManager::new(Arc::new(InMemoryMcpPersistence::new()));
    let mut changes = manager.subscribe_changes();

    let mut global_cfgs = HashMap::new();
    global_cfgs.insert(
        "dyn".to_string(),
        McpServerConfig::Stdio {
            command: "python3".to_string(),
            args: vec![script_path.to_string_lossy().to_string()],
            env: HashMap::new(),
            cwd: None,
            eager_tools: vec!["toggle".to_string()],
            disabled: false,
        },
    );
    manager.connect_global(global_cfgs).await;

    assert_eq!(manager.list_statuses(None)[0].tool_count, 1);
    let _ = changes.borrow_and_update();

    // Calling toggle adds `dynamic_tool` and emits `notifications/tools/list_changed`.
    let out = manager
        .call_tool("mcp__dyn__toggle", json!({}), None, CancellationToken::new())
        .await
        .expect("call toggle");
    assert!(!out.is_error);

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if manager.list_statuses(None)[0].tool_count == 2 {
                break;
            }
            changes.changed().await.expect("watch channel open");
        }
    })
    .await
    .expect("timed out waiting for live tool_count == 2");

    let (_, deferred) = manager.get_tools_for_session(None, &HashSet::new());
    assert_eq!(deferred, vec!["mcp__dyn__dynamic_tool"]);

    let dyn_out = manager
        .call_tool(
            "mcp__dyn__dynamic_tool",
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("call dynamic_tool");
    assert_eq!(
        dyn_out.content,
        vec![ContentBlock::Text {
            text: "dynamic_ok".to_string()
        }]
    );

    // Calling toggle again removes `dynamic_tool` and emits another notification.
    let _ = changes.borrow_and_update();
    manager
        .call_tool("mcp__dyn__toggle", json!({}), None, CancellationToken::new())
        .await
        .expect("call toggle off");

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if manager.list_statuses(None)[0].tool_count == 1 {
                break;
            }
            changes.changed().await.expect("watch channel open");
        }
    })
    .await
    .expect("timed out waiting for live tool_count == 1");

    let (_, deferred_after) = manager.get_tools_for_session(None, &HashSet::new());
    assert!(deferred_after.is_empty());

    manager.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn http_sse_notifications_tools_list_changed_refreshes_tools_live() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{Notify, RwLock as TokioRwLock};

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind local tcp");
    let addr = listener.local_addr().expect("local addr");
    let url = format!("http://{addr}/mcp");

    let tool_names = Arc::new(TokioRwLock::new(vec!["alpha".to_string()]));
    let sse_connected = Arc::new(Notify::new());
    let push_list_changed = Arc::new(Notify::new());
    let shutdown = CancellationToken::new();

    let srv_tools = Arc::clone(&tool_names);
    let srv_sse_connected = Arc::clone(&sse_connected);
    let srv_push = Arc::clone(&push_list_changed);
    let srv_shutdown = shutdown.clone();

    let server_task = tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                _ = srv_shutdown.cancelled() => break,
                res = listener.accept() => res,
            };
            let Ok((mut stream, _)) = accepted else {
                break;
            };
            let tools = Arc::clone(&srv_tools);
            let sse_connected = Arc::clone(&srv_sse_connected);
            let push = Arc::clone(&srv_push);
            let conn_shutdown = srv_shutdown.clone();

            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 2048];
                let header_end = loop {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let first_line = head.lines().next().unwrap_or("");
                let method = first_line.split_whitespace().next().unwrap_or("");

                let content_len: usize = head
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len() < header_end + content_len {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = &buf[header_end..header_end + content_len];

                if method == "GET" {
                    let resp = concat!(
                        "HTTP/1.1 200 OK\r\n",
                        "Content-Type: text/event-stream\r\n",
                        "Cache-Control: no-cache\r\n",
                        "Connection: close\r\n",
                        "\r\n"
                    );
                    if stream.write_all(resp.as_bytes()).await.is_err() {
                        return;
                    }
                    let _ = stream.flush().await;
                    sse_connected.notify_one();

                    loop {
                        tokio::select! {
                            _ = conn_shutdown.cancelled() => break,
                            _ = push.notified() => {
                                let frame = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n";
                                if stream.write_all(frame.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = stream.flush().await;
                            }
                        }
                    }
                    return;
                }

                if method == "DELETE" {
                    let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                let req_json: Value = match serde_json::from_slice(body) {
                    Ok(v) => v,
                    Err(_) => return,
                };
                let rpc_method = req_json.get("method").and_then(Value::as_str).unwrap_or("");
                let req_id = req_json.get("id").cloned();

                let (status, extra_headers, resp_body) = match rpc_method {
                    "server/discover" => (
                        "200 OK",
                        "",
                        json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {"code": -32601, "message": "Method not found"}
                        })
                        .to_string(),
                    ),
                    "initialize" => (
                        "200 OK",
                        "Mcp-Session-Id: test-gw-session-1\r\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "protocolVersion": "2025-11-25",
                                "capabilities": {"tools": {"listChanged": true}},
                                "serverInfo": {"name": "mock-gateway", "version": "0.2.0"}
                            }
                        })
                        .to_string(),
                    ),
                    "notifications/initialized" => ("202 Accepted", "", String::new()),
                    "tools/list" => {
                        let list: Vec<Value> = tools
                            .read()
                            .await
                            .iter()
                            .map(|name| {
                                json!({
                                    "name": name,
                                    "description": format!("Tool {name}"),
                                    "inputSchema": {"type": "object", "properties": {}}
                                })
                            })
                            .collect();
                        (
                            "200 OK",
                            "",
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {"tools": list}
                            })
                            .to_string(),
                        )
                    }
                    "tools/call" => {
                        let called = req_json
                            .pointer("/params/name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        (
                            "200 OK",
                            "",
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [{"type": "text", "text": format!("gw:{called}")}],
                                    "isError": false
                                }
                            })
                            .to_string(),
                        )
                    }
                    _ => (
                        "200 OK",
                        "",
                        json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {"code": -32601, "message": format!("unsupported {rpc_method}")}
                        })
                        .to_string(),
                    ),
                };

                let resp = if resp_body.is_empty() {
                    format!(
                        "HTTP/1.1 {status}\r\n{extra_headers}Content-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                } else {
                    format!(
                        "HTTP/1.1 {status}\r\n{extra_headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    )
                };
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let manager = McpManager::new(Arc::new(InMemoryMcpPersistence::new()));
    let mut changes = manager.subscribe_changes();

    let mut cfgs = HashMap::new();
    cfgs.insert(
        "gw".to_string(),
        McpServerConfig::Http {
            url,
            headers: HashMap::new(),
            oauth: false,
            oauth_redirect_port: None,
            oauth_client_id: None,
            oauth_client_secret: None,
            eager_tools: Vec::new(),
            disabled: false,
        },
    );
    manager.connect_global(cfgs).await;

    assert_eq!(manager.list_statuses(None)[0].status, "connected");
    assert_eq!(manager.list_statuses(None)[0].tool_count, 1);

    // Wait for rmcp's standalone GET SSE stream to attach.
    tokio::time::timeout(std::time::Duration::from_secs(5), sse_connected.notified())
        .await
        .expect("standalone GET SSE stream should connect");

    // Simulate enabling a new system on mcp-gateway and pushing notifications/tools/list_changed.
    let _ = changes.borrow_and_update();
    tool_names
        .write()
        .await
        .push("mssql__list_targets".to_string());
    push_list_changed.notify_one();

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if manager.list_statuses(None)[0].tool_count == 2 {
                break;
            }
            changes.changed().await.expect("watch channel open");
        }
    })
    .await
    .expect("timed out waiting for HTTP SSE tool refresh");

    let (_, deferred) = manager.get_tools_for_session(None, &HashSet::new());
    assert!(deferred.contains(&"mcp__gw__mssql__list_targets".to_string()));

    let out = manager
        .call_tool(
            "mcp__gw__mssql__list_targets",
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("call newly added gateway tool");
    assert_eq!(
        out.content,
        vec![ContentBlock::Text {
            text: "gw:mssql__list_targets".to_string()
        }]
    );

    manager.shutdown_all().await;
    shutdown.cancel();
    let _ = server_task.await;
}

#[tokio::test]
async fn reload_scope_and_project_servers_and_retain_scopes() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let dir = make_temp_dir("reload-scope-proj");
    let script_path = dir.join("mock_dynamic_mcp.py");
    let state_file = dir.join("tools.txt");
    let scope_dir = dir.join("work");
    let project_dir = scope_dir.join("repo");
    std::fs::create_dir_all(&project_dir).expect("create project_dir");
    std::fs::write(&script_path, MOCK_DYNAMIC_STDIO_MCP_PY).expect("write script");
    std::fs::write(&state_file, "initial_tool\n").expect("write state_file");

    let persistence = Arc::new(InMemoryMcpPersistence::new());
    persistence
        .set_project_trusted(&normalize_project_path(&project_dir.to_string_lossy()), true)
        .await
        .expect("trust project");
    let manager = McpManager::new(persistence);

    let mut scope_cfgs = HashMap::new();
    scope_cfgs.insert(
        "gw".to_string(),
        McpServerConfig::Stdio {
            command: "python3".to_string(),
            args: vec![
                script_path.to_string_lossy().to_string(),
                state_file.to_string_lossy().to_string(),
            ],
            env: HashMap::new(),
            cwd: None,
            eager_tools: Vec::new(),
            disabled: false,
        },
    );
    manager
        .ensure_scope_servers("work", vec![scope_dir.to_string_lossy().to_string()], scope_cfgs.clone())
        .await;
    assert_eq!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .find(|s| s.name == "gw")
            .unwrap()
            .tool_count,
        2
    );

    // Update backing state file: ensure_scope_servers keeps existing live connection (still 2 tools),
    // while reload_scope_servers reconnects and discovers the newly added tool (3 tools).
    std::fs::write(&state_file, "initial_tool\nreloaded_tool\n").expect("update state_file");
    manager
        .ensure_scope_servers("work", vec![scope_dir.to_string_lossy().to_string()], scope_cfgs.clone())
        .await;
    assert_eq!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .find(|s| s.name == "gw")
            .unwrap()
            .tool_count,
        2
    );

    manager
        .reload_scope_servers("work", vec![scope_dir.to_string_lossy().to_string()], scope_cfgs)
        .await;
    assert_eq!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .find(|s| s.name == "gw")
            .unwrap()
            .tool_count,
        3
    );

    // Project .mcp.json edit is picked up by ensure_project_servers (same_cfg check) and reload_project_servers.
    let mcp_json = project_dir.join(".mcp.json");
    std::fs::write(
        &mcp_json,
        json!({
            "mcpServers": {
                "proj": {
                    "command": "python3",
                    "args": [script_path.to_string_lossy().to_string()],
                    "eagerTools": []
                }
            }
        })
        .to_string(),
    )
    .expect("write .mcp.json");
    manager
        .ensure_project_servers(&project_dir.to_string_lossy())
        .await
        .expect("ensure project");
    assert_eq!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .find(|s| s.name == "proj")
            .unwrap()
            .tool_count,
        1
    );

    // Editing .mcp.json args to pass state_file causes ensure_project_servers to reconnect.
    std::fs::write(
        &mcp_json,
        json!({
            "mcpServers": {
                "proj": {
                    "command": "python3",
                    "args": [
                        script_path.to_string_lossy().to_string(),
                        state_file.to_string_lossy().to_string()
                    ],
                    "eagerTools": []
                }
            }
        })
        .to_string(),
    )
    .expect("update .mcp.json");
    manager
        .ensure_project_servers(&project_dir.to_string_lossy())
        .await
        .expect("ensure updated project");
    assert_eq!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .find(|s| s.name == "proj")
            .unwrap()
            .tool_count,
        3
    );

    // retain_scopes drops scopes removed from scopes.toml.
    manager.retain_scopes(&HashSet::new()).await;
    assert!(!manager.has_scope("work"));
    assert!(
        manager
            .list_statuses(Some(&project_dir.to_string_lossy()))
            .iter()
            .all(|s| s.name != "gw")
    );

    manager.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}
