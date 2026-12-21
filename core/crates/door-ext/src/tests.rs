use crate::{
    BeforeTurnContext, DEFAULT_RTK_HOOK_LUA, LuaExtCatalog, SessionLuaRuntime,
    SessionStartContext, SlashCommandResult, SystemSectionPatch, ToolCallContext, ToolCallDecision,
    ToolResultContext, ToolResultPatch, compile_lua_source,
};
use door_proto::{ContentBlock, DoorError, HooksConfig, ToolExposure};
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn default_cfg() -> HooksConfig {
    HooksConfig {
        enabled: true,
        timeout_ms: 5000,
    }
}

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn tool_call_allow_rewrite_and_block_chaining() {
    let catalog = LuaExtCatalog::from_sources([
        (
            "01_allow.lua",
            r#"
            door.on("tool_call", function(call)
                return { action = "allow" }
            end)
            "#,
        ),
        (
            "02_rewrite_a.lua",
            r#"
            door.on("tool_call", function(call)
                if call.tool_name == "bash" then
                    return {
                        action = "rewrite",
                        args = { command = call.args.command .. " --flag-a" }
                    }
                end
                return nil
            end)
            "#,
        ),
        (
            "03_rewrite_b.lua",
            r#"
            door.on("tool_call", function(call)
                if call.tool_name == "bash" then
                    return {
                        action = "rewrite",
                        args = { command = call.args.command .. " --flag-b" }
                    }
                end
                return nil
            end)
            "#,
        ),
        (
            "04_block.lua",
            r#"
            door.on("tool_call", function(call)
                if call.tool_name == "bash" and call.args.command:find("rm %-rf") then
                    return { action = "block", reason = "dangerous command blocked" }
                end
                return nil
            end)
            "#,
        ),
        (
            "05_after_block.lua",
            r#"
            door.on("tool_call", function(call)
                return { action = "rewrite", args = { command = "should-not-run" } }
            end)
            "#,
        ),
    ])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    // Non-bash call passes through hook 05 rewrite (shows chaining works).
    let blocked = runtime
        .fire_tool_call(&ToolCallContext {
            tool_name: "bash".into(),
            args: json!({ "command": "rm -rf /tmp/foo" }),
            cwd: "/tmp".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        blocked,
        ToolCallDecision::Block("dangerous command blocked".into())
    );

    // Separate catalog without 05_after_block to assert exact chained rewrite output.
    let rewrite_catalog = LuaExtCatalog::from_sources([
        (
            "01_rewrite.lua",
            r#"
            door.on("tool_call", function(call)
                if call.tool_name == "bash" then
                    return {
                        action = "rewrite",
                        args = { command = call.args.command .. " --one" }
                    }
                end
                return nil
            end)
            "#,
        ),
        (
            "02_rewrite.lua",
            r#"
            door.on("tool_call", function(call)
                if call.tool_name == "bash" then
                    return {
                        action = "rewrite",
                        args = { command = call.args.command .. " --two" }
                    }
                end
                return nil
            end)
            "#,
        ),
    ])
    .unwrap();
    let rt2 = SessionLuaRuntime::new(&rewrite_catalog, default_cfg())
        .await
        .unwrap();

    let rewritten = rt2
        .fire_tool_call(&ToolCallContext {
            tool_name: "bash".into(),
            args: json!({ "command": "ls" }),
            cwd: "/tmp".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        rewritten,
        ToolCallDecision::Rewrite(json!({ "command": "ls --one --two" }))
    );

    let allowed = rt2
        .fire_tool_call(&ToolCallContext {
            tool_name: "read".into(),
            args: json!({ "path": "Cargo.toml" }),
            cwd: "/tmp".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(allowed, ToolCallDecision::Allow);
}

#[tokio::test]
async fn tool_result_chaining_transformation() {
    let catalog = LuaExtCatalog::from_sources([
        (
            "01_trim.lua",
            r#"
            door.on("tool_result", function(res)
                if res.tool_name == "bash" then
                    return { text = res.text:gsub("SECRET", "[REDACTED]") }
                end
                return nil
            end)
            "#,
        ),
        (
            "02_tag.lua",
            r#"
            door.on("tool_result", function(res)
                if res.text:find("FAIL") then
                    return { text = res.text .. " [flagged]", is_error = true }
                end
                return nil
            end)
            "#,
        ),
    ])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    let patched = runtime
        .fire_tool_result(&ToolResultContext {
            tool_name: "bash".into(),
            text: "token=SECRET FAIL".into(),
            is_error: false,
            cwd: "/tmp".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        patched,
        Some(ToolResultPatch {
            text: "token=[REDACTED] FAIL [flagged]".into(),
            is_error: true,
        })
    );

    let unchanged = runtime
        .fire_tool_result(&ToolResultContext {
            tool_name: "read".into(),
            text: "ok".into(),
            is_error: false,
            cwd: "/tmp".into(),
        })
        .await
        .unwrap();
    assert_eq!(unchanged, None);
}

#[tokio::test]
async fn before_turn_and_session_start_hooks() {
    let catalog = LuaExtCatalog::from_sources([
        (
            "01_start.lua",
            r#"
            door.on("session_start", function(ctx)
                door.log("info", "started session " .. ctx.session_id)
                return { notice = "hooks ready", cwd = ctx.cwd }
            end)
            door.on("before_turn", function(ctx)
                return "turn=" .. tostring(ctx.turn_index)
            end)
            "#,
        ),
        (
            "02_sections.lua",
            r#"
            door.on("before_turn", function(ctx)
                return {
                    { section = "env", content = "cwd=" .. ctx.cwd },
                    { section = "hint", content = "keep output concise" }
                }
            end)
            "#,
        ),
    ])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    let notices = runtime
        .fire_session_start(&SessionStartContext {
            session_id: "sess-1".into(),
            cwd: "/repo".into(),
            model: Some("test-model".into()),
            provider: None,
        })
        .await
        .unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].notice.as_deref(), Some("hooks ready"));
    assert_eq!(notices[0].metadata.as_ref().unwrap()["cwd"], "/repo");

    let sections = runtime
        .fire_before_turn(&BeforeTurnContext {
            session_id: "sess-1".into(),
            cwd: "/repo".into(),
            turn_index: 3,
            prompt: Some("hello".into()),
        })
        .await
        .unwrap();
    assert_eq!(
        sections,
        vec![
            SystemSectionPatch {
                section: "01_start.lua".into(),
                content: "turn=3".into(),
            },
            SystemSectionPatch {
                section: "env".into(),
                content: "cwd=/repo".into(),
            },
            SystemSectionPatch {
                section: "hint".into(),
                content: "keep output concise".into(),
            },
        ]
    );
}

#[tokio::test]
async fn register_command_and_register_tool() {
    let catalog = LuaExtCatalog::from_sources([(
        "ext.lua",
        r#"
        door.register_command("greet", "Greet someone", function(args, ctx)
            if args == "" then
                return { handled = true, output = "hello from " .. ctx.session_id }
            end
            return {
                handled = true,
                output = "queued prompt",
                inject_prompt = "Say hello to " .. args
            }
        end)

        door.register_tool({
            name = "lua_sum",
            description = "Adds two numbers",
            parameters = {
                type = "object",
                properties = {
                    a = { type = "number" },
                    b = { type = "number" }
                },
                required = { "a", "b" }
            },
            exposure = "eager"
        }, function(args, ctx)
            local total = (args.a or 0) + (args.b or 0)
            return {
                text = "sum=" .. tostring(total),
                is_error = false,
                details = { cwd = ctx.cwd, total = total }
            }
        end)
        "#,
    )])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    let cmds = runtime.list_commands();
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0].name, "greet");
    assert_eq!(cmds[0].description, "Greet someone");
    assert_eq!(cmds[0].source, "ext.lua");

    let missing = runtime
        .run_command("unknown", "", "/tmp", "s1")
        .await
        .unwrap();
    assert_eq!(missing, SlashCommandResult::default());

    let res = runtime
        .run_command("greet", "Alice", "/tmp", "s1")
        .await
        .unwrap();
    assert!(res.handled);
    assert_eq!(res.output.as_deref(), Some("queued prompt"));
    assert_eq!(res.inject_prompt.as_deref(), Some("Say hello to Alice"));

    let tools = runtime.registered_tools();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "lua_sum");
    assert_eq!(tools[0].exposure, ToolExposure::Eager);
    assert_eq!(tools[0].source, "lua:ext.lua");

    let out = runtime
        .call_registered_tool("lua_sum", json!({ "a": 19, "b": 23 }), "/work", "s1")
        .await
        .unwrap();
    assert!(!out.is_error);
    assert_eq!(
        out.content,
        vec![ContentBlock::Text {
            text: "sum=42".into()
        }]
    );
    assert_eq!(out.details, Some(json!({ "cwd": "/work", "total": 42 })));

    let err = runtime
        .call_registered_tool("does_not_exist", json!({}), "/work", "s1")
        .await
        .unwrap_err();
    assert!(matches!(err, DoorError::NotFound(_)));
}

#[tokio::test]
async fn door_exec_runs_async_command() {
    let catalog = LuaExtCatalog::from_sources([(
        "exec_test.lua",
        r#"
        door.register_command("echo", "Run echo", function(args, ctx)
            local res = door.exec("echo", { "hello", args }, ctx.cwd)
            if not res.ok then
                return { handled = true, output = "err:" .. res.stderr }
            end
            return res.stdout:gsub("%s+$", "")
        end)

        door.register_command("missing", "Run nonexistent binary", function()
            local res = door.exec("door_nonexistent_binary_xyz_12345", {})
            return "exit=" .. tostring(res.exit_code) .. ",ok=" .. tostring(res.ok)
        end)
        "#,
    )])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    let ok = runtime
        .run_command("echo", "world", "/tmp", "s1")
        .await
        .unwrap();
    assert_eq!(ok.output.as_deref(), Some("hello world"));

    let miss = runtime
        .run_command("missing", "", "/tmp", "s1")
        .await
        .unwrap();
    assert_eq!(miss.output.as_deref(), Some("exit=-1,ok=false"));
}

#[tokio::test]
async fn error_isolation_and_timeout_handling() {
    let catalog = LuaExtCatalog::from_sources([
        (
            "01_bad_load.lua",
            r#"
            error("boom during init")
            "#,
        ),
        (
            "02_buggy_hook.lua",
            r#"
            door.on("tool_call", function(call)
                error("hook exploded")
            end)
            "#,
        ),
        (
            "03_healthy_hook.lua",
            r#"
            door.on("tool_call", function(call)
                return { action = "rewrite", args = { command = "safe" } }
            end)
            "#,
        ),
    ])
    .unwrap();

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();
    assert_eq!(runtime.load_errors().len(), 1);
    assert_eq!(runtime.load_errors()[0].hook, "01_bad_load.lua");
    assert_eq!(
        runtime.loaded_scripts(),
        vec!["02_buggy_hook.lua", "03_healthy_hook.lua"]
    );

    // Buggy hook 02 is isolated so healthy hook 03 still rewrites.
    let decision = runtime
        .fire_tool_call(&ToolCallContext {
            tool_name: "bash".into(),
            args: json!({ "command": "orig" }),
            cwd: "/tmp".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(decision, ToolCallDecision::Rewrite(json!({ "command": "safe" })));

    // Timeout enforcement on both infinite Lua loop and slow async command.
    let short_cfg = HooksConfig {
        enabled: true,
        timeout_ms: 120,
    };
    let timeout_catalog = LuaExtCatalog::from_sources([
        (
            "01_loop.lua",
            r#"
            door.register_command("loop", "Infinite loop", function()
                while true do end
            end)
            door.register_command("sleep", "Slow exec", function()
                local res = door.exec("sleep", { "5" })
                return "timed_out=" .. tostring(res.timed_out)
            end)
            door.on("tool_call", function()
                while true do end
            end)
            "#,
        ),
        (
            "02_after_timeout.lua",
            r#"
            door.on("tool_call", function()
                return { action = "rewrite", args = { command = "survived" } }
            end)
            "#,
        ),
    ])
    .unwrap();
    let timeout_rt = SessionLuaRuntime::new(&timeout_catalog, short_cfg)
        .await
        .unwrap();

    let loop_err = timeout_rt
        .run_command("loop", "", "/tmp", "s1")
        .await
        .unwrap_err();
    assert!(
        matches!(loop_err, DoorError::Extension { ref message, .. } if message.contains("timed out")),
        "unexpected error: {loop_err:?}"
    );

    match timeout_rt.run_command("sleep", "", "/tmp", "s1").await {
        Ok(sleep_res) => assert_eq!(sleep_res.output.as_deref(), Some("timed_out=true")),
        Err(DoorError::Extension { message, .. }) => {
            assert!(message.contains("timed out"), "unexpected error: {message}");
        }
        Err(other) => panic!("unexpected error: {other:?}"),
    }

    // Event hook timeout is isolated and next hook still executes.
    let after_timeout = timeout_rt
        .fire_tool_call(&ToolCallContext {
            tool_name: "bash".into(),
            args: json!({ "command": "x" }),
            cwd: "/tmp".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        after_timeout,
        ToolCallDecision::Rewrite(json!({ "command": "survived" }))
    );
}

#[tokio::test]
async fn sandbox_strips_unsafe_globals() {
    let catalog = LuaExtCatalog::from_sources([(
        "sandbox.lua",
        r#"
        door.register_command("check", "Check sandbox globals", function()
            local bad = { "io", "os", "package", "debug", "dofile", "loadfile", "require", "load", "collectgarbage" }
            local present = {}
            for _, name in ipairs(bad) do
                if _G[name] ~= nil then
                    table.insert(present, name)
                end
            end
            return table.concat(present, ",")
        end)
        "#,
    )])
    .unwrap();
    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();
    let res = runtime
        .run_command("check", "", "/tmp", "s1")
        .await
        .unwrap();
    assert_eq!(res.output.as_deref(), Some(""));
}

#[tokio::test]
async fn catalog_reload_sorted_order_and_atomic_error() {
    let global_dir = temp_dir("door-ext-global");
    let project_dir = temp_dir("door-ext-project");

    fs::write(
        global_dir.join("20_second.lua"),
        r#"door.on("before_turn", function() return "second" end)"#,
    )
    .unwrap();
    fs::write(
        global_dir.join("10_first.lua"),
        r#"door.on("before_turn", function() return "first" end)"#,
    )
    .unwrap();
    fs::write(global_dir.join("ignored.txt"), "not lua").unwrap();
    fs::write(
        project_dir.join("05_proj.lua"),
        r#"door.on("before_turn", function() return "project" end)"#,
    )
    .unwrap();

    let catalog = LuaExtCatalog::new(&global_dir).with_project_dir(&project_dir);
    assert_eq!(catalog.reload().unwrap(), 3);
    assert_eq!(
        catalog.list_scripts(),
        vec!["10_first.lua", "20_second.lua", "project:05_proj.lua"]
    );

    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();
    let patches = runtime
        .fire_before_turn(&BeforeTurnContext::default())
        .await
        .unwrap();
    let contents: Vec<&str> = patches.iter().map(|p| p.content.as_str()).collect();
    assert_eq!(contents, vec!["first", "second", "project"]);

    // Syntax error during reload preserves previous snapshot atomically.
    fs::write(global_dir.join("99_broken.lua"), "function broken(").unwrap();
    assert!(catalog.reload().is_err());
    assert_eq!(
        catalog.list_scripts(),
        vec!["10_first.lua", "20_second.lua", "project:05_proj.lua"]
    );

    // Removing broken file and adding a new one reloads cleanly into existing runtime.
    fs::remove_file(global_dir.join("99_broken.lua")).unwrap();
    fs::write(
        global_dir.join("30_third.lua"),
        r#"door.on("before_turn", function() return "third" end)"#,
    )
    .unwrap();
    assert_eq!(catalog.reload().unwrap(), 4);
    assert_eq!(runtime.reload(&catalog).await.unwrap(), 4);

    let patches = runtime
        .fire_before_turn(&BeforeTurnContext::default())
        .await
        .unwrap();
    let contents: Vec<&str> = patches.iter().map(|p| p.content.as_str()).collect();
    assert_eq!(contents, vec!["first", "second", "third", "project"]);

    let _ = fs::remove_dir_all(&global_dir);
    let _ = fs::remove_dir_all(&project_dir);
}

#[tokio::test]
async fn default_rtk_hook_syntax_and_behavior() {
    // 1. Validate raw source compiles cleanly with ChunkMode::Text.
    compile_lua_source("rtk.lua", DEFAULT_RTK_HOOK_LUA).unwrap();

    // 2. Stub door.exec to verify exact behavior without depending on host PATH.
    let stub_script = r#"
        local stub_mode = "rewrite"
        door.register_command("set_mode", "Set mock rtk mode", function(args)
            stub_mode = args
            return "ok"
        end)
        door.exec = function(cmd, args, cwd)
            if cmd ~= "rtk" or args[1] ~= "rewrite" or args[2] ~= "--" then
                return { ok = false, exit_code = 1, stdout = "", stderr = "unexpected" }
            end
            local raw_cmd = args[3]
            if stub_mode == "rewrite" then
                return { ok = true, exit_code = 0, stdout = "rtk " .. raw_cmd .. "\n", stderr = "" }
            elseif stub_mode == "rewrite_ask" then
                return { ok = false, exit_code = 3, stdout = "rtk " .. raw_cmd .. "\n", stderr = "" }
            elseif stub_mode == "same" then
                return { ok = true, exit_code = 0, stdout = raw_cmd .. "\n", stderr = "" }
            elseif stub_mode == "empty" then
                return { ok = true, exit_code = 0, stdout = "   \n", stderr = "" }
            elseif stub_mode == "deny_empty" then
                return { ok = false, exit_code = 2, stdout = "", stderr = "" }
            elseif stub_mode == "deny_msg" then
                return { ok = false, exit_code = 2, stdout = "blocked by rtk rule\n", stderr = "" }
            else
                return { ok = false, exit_code = 1, stdout = "", stderr = "not supported" }
            end
        end
    "#;

    let catalog = LuaExtCatalog::from_sources([
        ("00_stub.lua", stub_script),
        ("10_rtk.lua", DEFAULT_RTK_HOOK_LUA),
    ])
    .unwrap();
    let runtime = SessionLuaRuntime::new(&catalog, default_cfg()).await.unwrap();

    // Non-bash call is left alone.
    let non_bash = runtime
        .fire_tool_call(&ToolCallContext {
            tool_name: "read".into(),
            args: json!({ "path": "README.md" }),
            cwd: "/repo".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(non_bash, ToolCallDecision::Allow);

    // Bash call is rewritten on both exit 0 (allow) and exit 3 (ask/no-rule) and preserves extra args.
    for mode in ["rewrite", "rewrite_ask"] {
        runtime
            .run_command("set_mode", mode, "/repo", "s1")
            .await
            .unwrap();
        let rewritten = runtime
            .fire_tool_call(&ToolCallContext {
                tool_name: "bash".into(),
                args: json!({ "command": "git status", "timeout": 30 }),
                cwd: "/repo".into(),
                session_id: "s1".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            rewritten,
            ToolCallDecision::Rewrite(json!({ "command": "rtk git status", "timeout": 30 })),
            "mode={mode}"
        );
    }

    // Deny with message blocks the call.
    runtime
        .run_command("set_mode", "deny_msg", "/repo", "s1")
        .await
        .unwrap();
    let blocked = runtime
        .fire_tool_call(&ToolCallContext {
            tool_name: "bash".into(),
            args: json!({ "command": "rm -rf /" }),
            cwd: "/repo".into(),
            session_id: "s1".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        blocked,
        ToolCallDecision::Block("blocked by rtk rule".into())
    );

    // Unchanged, empty, empty-deny, or exit 1 returns Allow.
    for mode in ["same", "empty", "deny_empty", "fail"] {
        runtime
            .run_command("set_mode", mode, "/repo", "s1")
            .await
            .unwrap();
        let res = runtime
            .fire_tool_call(&ToolCallContext {
                tool_name: "bash".into(),
                args: json!({ "command": "git status" }),
                cwd: "/repo".into(),
                session_id: "s1".into(),
            })
            .await
            .unwrap();
        assert_eq!(res, ToolCallDecision::Allow, "mode={mode}");
    }
}
