use crate::bash::BashTool;
use crate::edit::EditTool;
use crate::environment::{collect_environment_section, collect_environment_section_async};
use crate::output_guard::OutputGuard;
use crate::read::{ReadTool, DEFAULT_READ_MAX_BYTES};
use crate::scopes::{build_scopes_response, discover_agents_md, resolve_scope};
use crate::skills::{parse_frontmatter, SkillRegistry, SkillTool};
use crate::workspace::{
    get_git_diff, get_git_diff_with_old_path, get_git_status, list_file_tree, list_folders,
    read_file_preview, read_raw_file, resolve_workspace_path, search_folders,
    search_workspace_files, search_workspace_files_with_options, watch_directory,
    MAX_RAW_FILE_BYTES,
};
use crate::write::WriteTool;
use crate::TempFileBlobSink;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use door_proto::{
    BlobHash, ContentBlock, DoorError, FileContentResponse, NodeId, OutputGuardConfig, ScopeConfig,
    ScopesConfig, SessionId, Tool, ToolContext, ToolOutput, MAX_IMAGE_DIMENSION,
};
use image::{ImageBuffer, ImageFormat, Rgb};
use serde_json::json;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("door-tools-test-{prefix}-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn str(&self) -> String {
        self.path.display().to_string()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn make_ctx(cwd: &Path) -> ToolContext {
    ToolContext {
        session_id: SessionId::new(),
        node_id: NodeId::local(),
        cwd: cwd.display().to_string(),
        tool_call_id: "tc-1".to_string(),
        cancel: CancellationToken::new(),
        output_tx: None,
    }
}

fn extract_text(out: &ToolOutput) -> String {
    out.content
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn test_write_and_read_text() {
    let tmp = TempDir::new("rw");
    let write_tool = WriteTool::new();
    let read_tool = ReadTool::new();

    let content = (1..=50)
        .map(|i| format!("line-{i}"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";

    let w_out = write_tool
        .execute(
            json!({ "path": "nested/dir/sample.txt", "content": content }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(!w_out.is_error, "{}", extract_text(&w_out));
    assert!(extract_text(&w_out).contains("50 lines"));

    let r_out = read_tool
        .execute(
            json!({ "path": "nested/dir/sample.txt", "offset": 10, "limit": 5 }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(!r_out.is_error);
    let txt = extract_text(&r_out);
    assert!(txt.contains("line-10"));
    assert!(txt.contains("line-14"));
    assert!(!txt.contains("line-15"));
    assert!(txt.contains("offset=15"));

    // Byte cap truncation hint.
    let big_line = "x".repeat(200);
    let big_content = (0..400)
        .map(|_| big_line.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(big_content.len() > DEFAULT_READ_MAX_BYTES);
    std::fs::write(tmp.path().join("big.txt"), &big_content).unwrap();
    let big_out = read_tool
        .execute(json!({ "path": "big.txt" }), make_ctx(tmp.path()))
        .await
        .unwrap();
    assert!(!big_out.is_error);
    let big_txt = extract_text(&big_out);
    assert!(big_txt.contains("capped at"));
    assert!(big_txt.contains("offset="));

    // Missing file returns tool error.
    let miss = read_tool
        .execute(json!({ "path": "nope.txt" }), make_ctx(tmp.path()))
        .await
        .unwrap();
    assert!(miss.is_error);
    assert!(extract_text(&miss).contains("File not found"));

    // Binary file rejected.
    std::fs::write(tmp.path().join("bin.dat"), b"abc\0def").unwrap();
    let bin_out = read_tool
        .execute(json!({ "path": "bin.dat" }), make_ctx(tmp.path()))
        .await
        .unwrap();
    assert!(bin_out.is_error);
    assert!(extract_text(&bin_out).contains("binary"));
}

#[tokio::test]
async fn test_read_image_resizes_large_png() {
    let tmp = TempDir::new("img");
    let blob_sink = Arc::new(TempFileBlobSink::new(tmp.path().join("blobs")));
    let read_tool = ReadTool::new().with_blob_sink(blob_sink.clone());

    let img: ImageBuffer<Rgb<u8>, Vec<u8>> =
        ImageBuffer::from_fn(2400, 1200, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 128]));
    let mut png_bytes = Vec::new();
    img.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .unwrap();
    let img_path = tmp.path().join("wide.png");
    std::fs::write(&img_path, &png_bytes).unwrap();

    let out = read_tool
        .execute(json!({ "path": "wide.png" }), make_ctx(tmp.path()))
        .await
        .unwrap();
    assert!(!out.is_error, "{}", extract_text(&out));

    let img_block = out.content.iter().find_map(|b| match b {
        ContentBlock::Image {
            data,
            mime_type,
            blob_hash,
            ..
        } => Some((data, mime_type, blob_hash)),
        _ => None,
    });
    let (data_opt, mime, hash_opt) = img_block.expect("expected Image block");
    assert_eq!(mime, "image/png");
    let hash = hash_opt.as_ref().expect("expected blob hash");
    assert!(BlobHash::is_valid(hash.as_str()));

    let decoded_bytes = BASE64
        .decode(data_opt.as_ref().expect("expected base64"))
        .unwrap();
    let decoded = image::load_from_memory(&decoded_bytes).unwrap();
    assert_eq!(decoded.width(), MAX_IMAGE_DIMENSION);
    assert_eq!(decoded.height(), 784);
}

#[tokio::test]
async fn test_edit_single_multi_validation_and_diff() {
    let tmp = TempDir::new("edit");
    let file = tmp.path().join("code.rs");
    let orig = "fn a() {\n    let x = 1;\n}\n\nfn b() {\n    let y = 2;\n}\n\nlet dup = 0;\nlet dup = 0;\n";
    std::fs::write(&file, orig).unwrap();

    let edit = EditTool::new();

    // Missing target rejected without touching file.
    let err1 = edit
        .execute(
            json!({
                "path": "code.rs",
                "edits": [{ "oldText": "does_not_exist", "newText": "x" }]
            }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(err1.is_error);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), orig);

    // Duplicate/ambiguous target rejected without touching file.
    let err2 = edit
        .execute(
            json!({
                "path": "code.rs",
                "edits": [{ "oldText": "let dup = 0;", "newText": "let dup = 1;" }]
            }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(err2.is_error);
    assert!(extract_text(&err2).contains("matched 2 times"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), orig);

    // Overlapping edits rejected without touching file.
    let err3 = edit
        .execute(
            json!({
                "path": "code.rs",
                "edits": [
                    { "oldText": "fn a() {\n    let x = 1;", "newText": "A" },
                    { "oldText": "let x = 1;\n}", "newText": "B" }
                ]
            }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(err3.is_error);
    assert!(extract_text(&err3).contains("overlap"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), orig);

    // Multi-edit succeeds atomically and produces unified diff.
    let ok_multi = edit
        .execute(
            json!({
                "path": "code.rs",
                "edits": [
                    { "oldText": "let x = 1;", "newText": "let x = 10;" },
                    { "oldText": "let y = 2;", "newText": "let y = 20;" }
                ]
            }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(!ok_multi.is_error, "{}", extract_text(&ok_multi));
    let updated = std::fs::read_to_string(&file).unwrap();
    assert!(updated.contains("let x = 10;"));
    assert!(updated.contains("let y = 20;"));

    let details = ok_multi.details.expect("details expected");
    assert_eq!(details["editsApplied"], 2);
    assert_eq!(details["additions"], 2);
    assert_eq!(details["deletions"], 2);
    let diff = details["diff"].as_str().unwrap();
    assert!(diff.contains("-    let x = 1;"));
    assert!(diff.contains("+    let x = 10;"));

    // Convenience single-edit fallback works.
    let ok_single = edit
        .execute(
            json!({
                "path": "code.rs",
                "oldText": "let x = 10;",
                "newText": "let x = 42;"
            }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(!ok_single.is_error);
    assert!(std::fs::read_to_string(&file).unwrap().contains("let x = 42;"));
}

#[tokio::test]
async fn test_bash_output_streaming_and_exit_code() {
    let tmp = TempDir::new("bash");
    let bash = BashTool::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut ctx = make_ctx(tmp.path());
    ctx.output_tx = Some(tx);

    let out = bash
        .execute(
            json!({ "command": "echo hello-out; echo hello-err >&2" }),
            ctx,
        )
        .await
        .unwrap();
    assert!(!out.is_error);
    let txt = extract_text(&out);
    assert!(txt.contains("hello-out"));
    assert!(txt.contains("hello-err"));

    let mut streamed = String::new();
    while let Ok(chunk) = rx.try_recv() {
        streamed.push_str(&chunk);
    }
    assert!(streamed.contains("hello-out"));
    assert!(streamed.contains("hello-err"));

    let fail = bash
        .execute(json!({ "command": "echo oops; exit 7" }), make_ctx(tmp.path()))
        .await
        .unwrap();
    assert!(fail.is_error);
    assert!(extract_text(&fail).contains("Exit code: 7"));
    assert_eq!(fail.details.unwrap()["exitCode"], 7);
}

#[tokio::test]
async fn test_bash_timeout_kills_process_group() {
    let tmp = TempDir::new("bash-timeout");
    let marker = tmp.path().join("orphan-wrote");
    let bash = BashTool::new();

    let cmd = format!(
        "(sleep 0.8 && echo alive > {}) & wait",
        marker.display()
    );
    let out = bash
        .execute(
            json!({ "command": cmd, "timeout": 0.2 }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(out.is_error);
    assert!(extract_text(&out).contains("timed out"));
    assert_eq!(out.details.unwrap()["timedOut"], true);

    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert!(!marker.exists(), "orphan grandchild should have been killed with process group");
}

#[tokio::test]
async fn test_bash_cancel_aborts_and_kills_process_group() {
    let tmp = TempDir::new("bash-cancel");
    let marker = tmp.path().join("cancel-orphan");
    let bash = BashTool::new();
    let ctx = make_ctx(tmp.path());
    let cancel = ctx.cancel.clone();

    let cmd = format!(
        "(sleep 0.8 && echo alive > {}) & wait",
        marker.display()
    );

    let handle = tokio::spawn(async move {
        bash.execute(json!({ "command": cmd }), ctx).await
    });

    tokio::time::sleep(Duration::from_millis(150)).await;
    cancel.cancel();

    let res = handle.await.unwrap();
    assert!(matches!(res, Err(DoorError::Aborted)));

    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert!(!marker.exists(), "cancelled grandchild should have been killed");
}

#[tokio::test]
async fn test_output_guard_limits_blobs_and_exempt() {
    let tmp = TempDir::new("guard");
    let blob_sink = TempFileBlobSink::new(tmp.path().join("blobs"));
    let cfg = OutputGuardConfig {
        max_bytes: 256,
        max_lines: 10,
        mcp_max_bytes: 128,
        exempt_tools: vec!["skill".to_string()],
    };
    let guard = OutputGuard::new(cfg).with_fallback_dir(tmp.path().join("fallback"));

    // Within limits: untouched.
    let small = ToolOutput::text("hello\nworld");
    let (res, hash) = guard.apply("bash", small.clone(), false, Some(&blob_sink)).await;
    assert!(hash.is_none());
    assert_eq!(res, small);

    // Exempt tool: untouched even when huge.
    let huge_text = (0..100).map(|i| format!("row-{i:03} abcdefghij")).collect::<Vec<_>>().join("\n");
    let huge = ToolOutput::text(huge_text.clone());
    let (exempt_res, exempt_hash) = guard.apply("skill", huge.clone(), false, Some(&blob_sink)).await;
    assert!(exempt_hash.is_none());
    assert_eq!(exempt_res, huge);

    // Over limit with BlobSink: truncated with head + tail + blob hash.
    let with_img = ToolOutput {
        content: vec![
            ContentBlock::Text { text: huge_text.clone() },
            ContentBlock::Image {
                data: Some("AAAA".to_string()),
                mime_type: "image/png".to_string(),
                blob_hash: None,
                url: None,
            },
        ],
        is_error: false,
        details: None,
    };
    let (guarded, saved_hash) = guard.apply("bash", with_img, false, Some(&blob_sink)).await;
    let saved_hash = saved_hash.expect("expected blob hash");
    assert!(BlobHash::is_valid(saved_hash.as_str()));
    let txt = extract_text(&guarded);
    assert!(txt.contains("row-000"));
    assert!(txt.contains("row-099"));
    assert!(txt.contains(&format!("blob {}", saved_hash)));
    assert!(guarded.content.iter().any(|b| matches!(b, ContentBlock::Image { .. })));

    // Stored blob contains full original text.
    let blob_path = blob_sink.path_for(&saved_hash, "text/plain; charset=utf-8");
    assert_eq!(std::fs::read_to_string(blob_path).unwrap(), huge_text);

    // Fallback temp file when no BlobSink is provided.
    let (fb_res, fb_hash) = guard.apply("mcp_tool", ToolOutput::text("z".repeat(400)), true, None).await;
    assert!(fb_hash.is_none());
    assert!(extract_text(&fb_res).contains("[Output truncated:"));
}

#[tokio::test]
async fn test_skills_frontmatter_registry_and_tool() {
    let (fm, body) = parse_frontmatter(
        "---\nname: alpha\ndescription: >\n  First line\n  second line\n---\n\n# Alpha\nBody text.\n",
    );
    let fm = fm.unwrap();
    assert_eq!(fm.name.as_deref(), Some("alpha"));
    assert_eq!(fm.description.as_deref(), Some("First line second line"));
    assert!(body.contains("# Alpha"));

    let tmp = TempDir::new("skills");
    let global_dir = tmp.path().join("global-skills");
    let proj_dir = tmp.path().join("proj");
    let proj_skills = proj_dir.join(".door").join("skills");

    std::fs::create_dir_all(global_dir.join("alpha")).unwrap();
    std::fs::write(
        global_dir.join("alpha").join("SKILL.md"),
        "---\nname: alpha\ndescription: \"Global alpha\"\n---\nGlobal body\n",
    )
    .unwrap();

    std::fs::create_dir_all(global_dir.join("beta")).unwrap();
    std::fs::write(
        global_dir.join("beta").join("SKILL.md"),
        "---\nname: beta\ndescription: 'Beta skill'\n---\nBeta body\n",
    )
    .unwrap();

    std::fs::create_dir_all(proj_skills.join("alpha")).unwrap();
    std::fs::write(
        proj_skills.join("alpha").join("SKILL.md"),
        "---\nname: alpha\ndescription: Project alpha override\n---\nProject body\n",
    )
    .unwrap();

    let cfg_dir = tmp.path().join("cfg");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let reg = Arc::new(SkillRegistry::scan(
        &[proj_skills.clone(), global_dir.clone()],
    ));
    assert_eq!(reg.len(), 2);
    assert_eq!(reg.get("alpha").unwrap().description, "Project alpha override");

    let section = reg.render_system_section().unwrap();
    assert!(section.starts_with("<skills>"));
    assert!(section.contains("- alpha: Project alpha override"));
    assert!(section.contains("- beta: Beta skill"));
    assert!(section.ends_with("</skills>"));

    let tool = SkillTool::new(reg);
    let out = tool
        .execute(json!({ "name": "alpha" }), make_ctx(&proj_dir))
        .await
        .unwrap();
    assert!(!out.is_error);
    let txt = extract_text(&out);
    assert!(txt.contains("Project body"));
    assert!(txt.contains("References are relative to"));

    let miss = tool
        .execute(json!({ "name": "nonexistent" }), make_ctx(&proj_dir))
        .await
        .unwrap();
    assert!(miss.is_error);
    assert!(extract_text(&miss).contains("Unknown skill"));
}

#[test]
fn test_scopes_and_agents_md_discovery() {
    let tmp = TempDir::new("scopes");
    let cfg_dir = tmp.path().join("config");
    let projects_root = tmp.path().join("projects");
    let app_dir = projects_root.join("my-app");
    let sub_dir = app_dir.join("src");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::create_dir_all(&sub_dir).unwrap();

    let scopes = ScopesConfig {
        scopes: vec![
            ScopeConfig {
                id: "projects".to_string(),
                label: "Projects".to_string(),
                roots: vec![projects_root.display().to_string()],
                is_general: false,
                skills_dirs: vec![],
                agents_dirs: vec![],
                mcp_files: vec![],
                system_hint: None,
            },
            ScopeConfig {
                id: "my-app".to_string(),
                label: "My App".to_string(),
                roots: vec![app_dir.display().to_string()],
                is_general: false,
                skills_dirs: vec![],
                agents_dirs: vec![],
                mcp_files: vec![],
                system_hint: None,
            },
        ],
    };

    let matched = resolve_scope(&scopes, &sub_dir.display().to_string()).unwrap();
    assert_eq!(matched.id, "my-app");

    let resp = build_scopes_response(&scopes);
    assert!(resp.scopes.iter().any(|s| s.is_general == Some(true)));
    assert!(resp.scopes.iter().any(|s| s.id == "my-app"));

    std::fs::write(cfg_dir.join("AGENTS.md"), "global").unwrap();
    std::fs::write(projects_root.join("AGENTS.md"), "parent-agents").unwrap();
    std::fs::write(app_dir.join("CLAUDE.md"), "app-claude").unwrap();
    std::fs::write(app_dir.join("AGENTS.md"), "app-agents").unwrap();
    std::fs::write(app_dir.join("AGENTS.override.md"), "app-override").unwrap();
    std::fs::write(sub_dir.join("CLAUDE.md"), "sub-claude").unwrap();

    let found = discover_agents_md(&sub_dir.display().to_string(), &cfg_dir);
    let contents: Vec<&str> = found.iter().map(|(_, c)| c.as_str()).collect();
    assert_eq!(contents, vec!["global", "parent-agents", "app-override", "sub-claude"]);
}

#[tokio::test]
async fn test_workspace_files_watch_and_folders() {
    let tmp = TempDir::new("ws");
    std::fs::create_dir_all(tmp.path().join("src")).unwrap();
    std::fs::create_dir_all(tmp.path().join("docs")).unwrap();
    std::fs::write(tmp.path().join(".hidden"), "secret").unwrap();
    std::fs::write(tmp.path().join(".gitignore"), "ignored.log\n").unwrap();
    std::fs::write(tmp.path().join("ignored.log"), "skip me").unwrap();
    std::fs::write(tmp.path().join("src/main.rs"), "fn main() {}\n").unwrap();
    std::fs::write(tmp.path().join("logo.svg"), "<svg></svg>").unwrap();
    std::fs::write(tmp.path().join("raw.bin"), b"\x00\x01\x02").unwrap();

    // Init git dir so .gitignore is honored by Ignore walker.
    let _ = Command::new("git").args(["init", "-q"]).current_dir(tmp.path()).status();

    let tree_no_hidden = list_file_tree(&tmp.str(), false).await.unwrap();
    assert!(!tree_no_hidden.entries.iter().any(|e| e.name == ".hidden"));
    assert_eq!(tree_no_hidden.entries[0].kind, "dir");

    let tree_hidden = list_file_tree(&tmp.str(), true).await.unwrap();
    assert!(tree_hidden.entries.iter().any(|e| e.name == ".hidden"));

    let search = search_workspace_files(&tmp.str(), "main").await.unwrap();
    assert!(search.results.iter().any(|r| r.relative_path == "src/main.rs"));
    let ignored_search = search_workspace_files(&tmp.str(), "ignored").await.unwrap();
    assert!(ignored_search.results.is_empty());

    assert!(matches!(
        read_file_preview("src", Some(&tmp.str())).await.unwrap(),
        FileContentResponse::Dir { .. }
    ));
    assert!(matches!(
        read_file_preview("src/main.rs", Some(&tmp.str())).await.unwrap(),
        FileContentResponse::Text { .. }
    ));
    assert!(matches!(
        read_file_preview("logo.svg", Some(&tmp.str())).await.unwrap(),
        FileContentResponse::Svg { .. }
    ));
    assert!(matches!(
        read_file_preview("raw.bin", Some(&tmp.str())).await.unwrap(),
        FileContentResponse::Binary { .. }
    ));

    let raw = read_raw_file("src/main.rs", Some(&tmp.str())).await.unwrap();
    assert_eq!(raw.filename, "main.rs");
    assert_eq!(raw.bytes, b"fn main() {}\n");

    // Watch directory receives create event.
    let mut rx = watch_directory(&tmp.str()).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    std::fs::write(tmp.path().join("watched.txt"), "hi").unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("watch event timeout")
        .expect("watch channel closed");
    assert_eq!(ev.dir, std::fs::canonicalize(tmp.path()).unwrap().display().to_string());
    drop(rx);

    // Folders listing and search.
    let scopes = ScopesConfig {
        scopes: vec![ScopeConfig {
            id: "ws".to_string(),
            label: "Workspace".to_string(),
            roots: vec![tmp.str()],
            is_general: false,
            skills_dirs: vec![],
            agents_dirs: vec![],
            mcp_files: vec![],
            system_hint: None,
        }],
    };
    let listing = list_folders(Some(&tmp.str()), &scopes).await.unwrap();
    assert!(listing.directories.iter().any(|d| d.name == "src"));
    let fsearch = search_folders("doc", &scopes).await.unwrap();
    assert!(fsearch.directories.iter().any(|d| d.name == "docs"));
}

#[tokio::test]
async fn test_git_status_diff_and_environment() {
    let tmp = TempDir::new("git");

    // Non-repo directory.
    let non_repo = get_git_status(&tmp.str()).await.unwrap();
    assert!(!non_repo.is_repo);
    assert_eq!(non_repo.total_count, 0);

    // Init repo and commit baseline files.
    let run = |args: &[&str]| {
        let st = Command::new("git")
            .args(args)
            .current_dir(tmp.path())
            .status()
            .expect("git command");
        assert!(st.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main", "-q"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test"]);

    std::fs::write(tmp.path().join("hello.txt"), "line1\nline2\n").unwrap();
    std::fs::write(tmp.path().join("old.txt"), "move me\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "init", "-q"]);

    // Modify, rename (staged), and add untracked file.
    std::fs::write(tmp.path().join("hello.txt"), "line1\nline2-mod\nline3\n").unwrap();
    std::fs::write(tmp.path().join("new.txt"), "brand new\n").unwrap();
    run(&["mv", "old.txt", "renamed.txt"]);

    let status = get_git_status(&tmp.str()).await.unwrap();
    assert!(status.is_repo);
    assert_eq!(status.branch.as_deref(), Some("main"));
    assert_eq!(status.detached, Some(false));
    assert_eq!(status.total_count, 3);

    let hello = status.files.iter().find(|f| f.path == "hello.txt").unwrap();
    assert_eq!(hello.status, "M");
    assert!(hello.unstaged);

    let untracked = status.files.iter().find(|f| f.path == "new.txt").unwrap();
    assert_eq!(untracked.status, "?");
    assert!(untracked.untracked);

    let renamed = status.files.iter().find(|f| f.path == "renamed.txt").unwrap();
    assert_eq!(renamed.status, "R");
    assert_eq!(renamed.old_path.as_deref(), Some("old.txt"));
    assert!(renamed.staged);

    // Diff for modified file.
    let diff = get_git_diff(&tmp.str(), "hello.txt").await.unwrap();
    assert!(!diff.empty);
    assert!(!diff.binary);
    assert_eq!(diff.additions, 2);
    assert_eq!(diff.deletions, 1);
    assert!(diff.diff.contains("+line2-mod"));

    // Diff for untracked file.
    let udiff = get_git_diff(&tmp.str(), "new.txt").await.unwrap();
    assert!(!udiff.empty);
    assert_eq!(udiff.additions, 1);
    assert_eq!(udiff.deletions, 0);
    assert!(udiff.diff.contains("+brand new"));

    // Renamed file diff via explicit old_path.
    let rdiff = get_git_diff_with_old_path(&tmp.str(), "renamed.txt", Some("old.txt"))
        .await
        .unwrap();
    assert_eq!(rdiff.old_path.as_deref(), Some("old.txt"));

    // Environment section includes git branch without clean/dirty churn, plus <file_links>.
    let env_section = collect_environment_section(&tmp.str());
    assert!(env_section.starts_with("<environment>"));
    assert!(env_section.contains("branch: main)"));
    assert!(!env_section.contains("dirty"));
    assert!(!env_section.contains("clean"));
    assert!(env_section.contains("<file_links>"));
    assert!(env_section.contains("</file_links>"));

    let env_async = collect_environment_section_async(tmp.str()).await;
    assert!(env_async.contains("branch: main)"));
    assert!(env_async.contains("<file_links>"));
}

#[tokio::test]
async fn test_credential_file_denial() {
    let tmp = TempDir::new("creds");
    let protected_rel = [
        "door.db",
        "door.db-wal",
        "door.db-shm",
        ".local/share/door/door.db.bak",
        ".pi/agent/auth.json",
        ".pi/agent/mcp-auth.json",
        ".pi/agent/models-store.json",
        ".ssh/id_ed25519",
        ".ssh/deploy_key",
        ".gnupg/private-keys-v1.d/abcd.key",
        ".netrc",
        ".aws/credentials",
    ];

    let read_tool = ReadTool::new();
    for rel in protected_rel {
        let full = tmp.path().join(rel);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, "secret").unwrap();
        let full_str = full.display().to_string();

        let err_read = read_tool
            .execute(json!({ "path": rel }), make_ctx(tmp.path()))
            .await;
        assert!(
            matches!(err_read, Err(DoorError::PermissionDenied(_))),
            "ReadTool should deny {rel}, got {err_read:?}"
        );

        let err_preview = read_file_preview(&full_str, None).await;
        assert!(
            matches!(err_preview, Err(DoorError::PermissionDenied(_))),
            "read_file_preview should deny {rel}, got {err_preview:?}"
        );

        let err_raw = read_raw_file(&full_str, None).await;
        assert!(
            matches!(err_raw, Err(DoorError::PermissionDenied(_))),
            "read_raw_file should deny {rel}, got {err_raw:?}"
        );
    }

    // Symlink pointing to a protected credential file must also be denied.
    #[cfg(unix)]
    {
        let link = tmp.path().join("innocent.txt");
        std::os::unix::fs::symlink(tmp.path().join("door.db"), &link).unwrap();
        let link_str = link.display().to_string();
        assert!(matches!(
            read_tool
                .execute(json!({ "path": "innocent.txt" }), make_ctx(tmp.path()))
                .await,
            Err(DoorError::PermissionDenied(_))
        ));
        assert!(matches!(
            read_file_preview(&link_str, None).await,
            Err(DoorError::PermissionDenied(_))
        ));
        assert!(matches!(
            read_raw_file(&link_str, None).await,
            Err(DoorError::PermissionDenied(_))
        ));
    }
}

#[tokio::test]
async fn test_non_regular_file_and_oversized_raw_rejection() {
    let tmp = TempDir::new("nonreg");
    let read_tool = ReadTool::new();

    // /dev/zero must be rejected as non-regular without reading/hanging.
    assert!(matches!(
        read_tool
            .execute(json!({ "path": "/dev/zero" }), make_ctx(tmp.path()))
            .await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));
    assert!(matches!(
        read_file_preview("/dev/zero", None).await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));
    assert!(matches!(
        read_raw_file("/dev/zero", None).await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));

    // FIFO must be rejected as non-regular without blocking on open().
    let fifo = tmp.path().join("test.fifo");
    let st = Command::new("mkfifo").arg(&fifo).status().expect("mkfifo");
    assert!(st.success());
    let fifo_str = fifo.display().to_string();
    assert!(matches!(
        read_tool
            .execute(json!({ "path": &fifo_str }), make_ctx(tmp.path()))
            .await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));
    assert!(matches!(
        read_file_preview(&fifo_str, None).await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));
    assert!(matches!(
        read_raw_file(&fifo_str, None).await,
        Err(DoorError::InvalidArgument(ref m)) if m == "not a regular file"
    ));

    // Sparse file exceeding MAX_RAW_FILE_BYTES must be rejected before reading into RAM.
    let huge = tmp.path().join("huge.bin");
    let f = std::fs::File::create(&huge).unwrap();
    f.set_len(MAX_RAW_FILE_BYTES + 1).unwrap();
    drop(f);
    let err = read_raw_file(&huge.display().to_string(), None).await;
    assert!(matches!(err, Err(DoorError::InvalidArgument(_))));
}

#[tokio::test]
async fn test_file_url_parsing_and_base_dir_containment() {
    let tmp = TempDir::new("fileurl");
    let ws = tmp.path().join("ws");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let spaced = ws.join("hello world.txt");
    std::fs::write(&spaced, "hi").unwrap();
    let outside_file = outside.join("note.txt");
    std::fs::write(&outside_file, "outer").unwrap();

    let url = format!("file://{}/hello%20world.txt", ws.display());
    assert_eq!(resolve_workspace_path(&url, None).unwrap(), spaced);

    let local_url = format!("file://localhost{}/hello%20world.txt?x=1#L2", ws.display());
    assert_eq!(resolve_workspace_path(&local_url, None).unwrap(), spaced);

    // Remote file URL rejected.
    assert!(matches!(
        resolve_workspace_path("file://evil.example/etc/passwd", None),
        Err(DoorError::InvalidArgument(_))
    ));
    // Malformed percent encoding rejected.
    assert!(matches!(
        resolve_workspace_path("file:///tmp/bad%ZZname", None),
        Err(DoorError::InvalidArgument(_))
    ));
    // Relative escape outside base_dir rejected.
    assert!(matches!(
        resolve_workspace_path("../outside/note.txt", Some(&ws.display().to_string())),
        Err(DoorError::PermissionDenied(_))
    ));
    // Explicit absolute non-credential path allowed with base_dir.
    assert_eq!(
        resolve_workspace_path(
            &outside_file.display().to_string(),
            Some(&ws.display().to_string())
        )
        .unwrap(),
        outside_file
    );

    // Symlink escape on a relative path is rejected.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_file, ws.join("escape-link.txt")).unwrap();
        assert!(matches!(
            resolve_workspace_path("escape-link.txt", Some(&ws.display().to_string())),
            Err(DoorError::PermissionDenied(_))
        ));
    }
}

#[tokio::test]
async fn test_read_tool_streams_large_text_file() {
    let tmp = TempDir::new("stream-read");
    let big = tmp.path().join("many-lines.log");
    {
        use std::io::Write;
        let mut w = std::io::BufWriter::new(std::fs::File::create(&big).unwrap());
        for i in 1..=20_000 {
            writeln!(w, "entry-{i:05} payload-data-for-streaming-check").unwrap();
        }
        w.flush().unwrap();
    }

    let read_tool = ReadTool::new();
    let out = read_tool
        .execute(
            json!({ "path": "many-lines.log", "offset": 15_000, "limit": 5 }),
            make_ctx(tmp.path()),
        )
        .await
        .unwrap();
    assert!(!out.is_error);
    let txt = extract_text(&out);
    assert!(txt.contains("entry-15000"));
    assert!(txt.contains("entry-15004"));
    assert!(!txt.contains("entry-15005"));
    assert!(txt.contains("offset=15005"));
    assert_eq!(out.details.unwrap()["hasMore"], true);
}

#[tokio::test]
async fn test_bash_bounded_capture() {
    let tmp = TempDir::new("bash-cap");
    let bash = BashTool::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut ctx = make_ctx(tmp.path());
    ctx.output_tx = Some(tx);

    // Emit ~2.6 MiB with distinct start and end markers.
    let cmd = "echo HEAD_MARKER; head -c 2700000 /dev/zero | tr '\\0' 'A'; echo; echo TAIL_MARKER";
    let out = bash.execute(json!({ "command": cmd }), ctx).await.unwrap();
    assert!(!out.is_error, "{}", extract_text(&out));
    let details = out.details.as_ref().expect("details");
    assert_eq!(details["truncated"], true);
    let spill_path = details["spillPath"].as_str().expect("spillPath").to_string();
    assert!(Path::new(&spill_path).exists());

    let txt = extract_text(&out);
    assert!(txt.contains("HEAD_MARKER"));
    assert!(txt.contains("TAIL_MARKER"));
    assert!(txt.contains("Output truncated in memory"));
    assert!(txt.len() <= crate::bash::MAX_BASH_CAPTURE_BYTES + 1024);

    // Live stream should emit a pause notice instead of flooding unbounded channel.
    let mut saw_pause = false;
    while let Ok(chunk) = rx.try_recv() {
        if chunk.contains("Live output streaming paused") {
            saw_pause = true;
        }
    }
    assert!(saw_pause);

    let _ = std::fs::remove_file(spill_path);
}

#[tokio::test]
async fn test_search_hidden_and_folder_partial_completion() {
    let tmp = TempDir::new("hidden-folders");
    std::fs::create_dir_all(tmp.path().join("alpha")).unwrap();
    std::fs::create_dir_all(tmp.path().join("alpine")).unwrap();
    std::fs::create_dir_all(tmp.path().join("beta")).unwrap();
    std::fs::write(tmp.path().join(".secret.txt"), "hidden").unwrap();
    std::fs::write(tmp.path().join("visible.txt"), "shown").unwrap();

    // Default search excludes dotfiles.
    let default_res = search_workspace_files(&tmp.str(), "secret").await.unwrap();
    assert!(default_res.results.is_empty());

    // include_hidden = true finds dotfiles.
    let hidden_res = search_workspace_files_with_options(&tmp.str(), "secret", true)
        .await
        .unwrap();
    assert!(hidden_res.results.iter().any(|r| r.name == ".secret.txt"));

    // Partial folder completion filters children of existing parent by basename prefix.
    let scopes = ScopesConfig::default();
    let partial = format!("{}/al", tmp.str());
    let listing = list_folders(Some(&partial), &scopes).await.unwrap();
    let names: Vec<&str> = listing.directories.iter().map(|d| d.name.as_str()).collect();
    assert_eq!(names, vec!["alpha", "alpine"]);

    // Trailing slash on nonexistent dir still returns NotFound.
    let missing_dir = format!("{}/al/", tmp.str());
    assert!(matches!(
        list_folders(Some(&missing_dir), &scopes).await,
        Err(DoorError::NotFound(_))
    ));
}
