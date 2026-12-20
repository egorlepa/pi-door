use crate::cli::{ExportArgs, ExportFormat};
use crate::commands::{format_utc_millis, resolve_session};
use anyhow::{Context, Result};
use door_proto::{ContentBlock, DoorPaths, Entry, EntryPayload};
use door_store::{DoorStore, StoredSession};
use std::fmt::Write as _;

pub fn run(paths: &DoorPaths, args: ExportArgs) -> Result<()> {
    let store = DoorStore::open(paths.db_path(), paths.blobs_dir())
        .with_context(|| format!("failed to open store at {}", paths.db_path().display()))?;
    let output = export_session(&store, &args.session_id, args.format)?;
    print!("{output}");
    Ok(())
}

pub fn export_session(
    store: &DoorStore,
    session_query: &str,
    format: ExportFormat,
) -> Result<String> {
    let session = resolve_session(store, session_query)?;
    let entries = store.get_active_branch(&session.id)?;

    match format {
        ExportFormat::Jsonl => render_jsonl(&entries),
        ExportFormat::Markdown => Ok(render_markdown(&session, &entries)),
    }
}

pub fn render_jsonl(entries: &[Entry]) -> Result<String> {
    let mut out = String::new();
    for entry in entries {
        let line = serde_json::to_string(entry)?;
        out.push_str(&line);
        out.push('\n');
    }
    Ok(out)
}

pub fn render_markdown(session: &StoredSession, entries: &[Entry]) -> String {
    let mut out = String::new();
    let title = if session.title.trim().is_empty() {
        "(untitled session)"
    } else {
        session.title.trim()
    };

    let _ = writeln!(out, "# {title}\n");
    let _ = writeln!(out, "- **Session ID:** `{}`", session.id);
    let _ = writeln!(out, "- **CWD:** `{}`", session.cwd);
    let _ = writeln!(
        out,
        "- **Model:** `{}/{}` (thinking: `{}`)",
        session.model_provider, session.model_id, session.thinking_level
    );
    let _ = writeln!(
        out,
        "- **Created:** {}",
        format_utc_millis(session.created_at)
    );
    let _ = writeln!(
        out,
        "- **Updated:** {}\n",
        format_utc_millis(session.updated_at)
    );

    for entry in entries {
        match &entry.payload {
            EntryPayload::User { content, source } => {
                if let Some(src) = source.as_deref().filter(|s| !s.is_empty()) {
                    let _ = writeln!(out, "## User ({src})\n");
                } else {
                    let _ = writeln!(out, "## User\n");
                }
                write_content_blocks(&mut out, content);
                out.push('\n');
            }
            EntryPayload::Assistant {
                content,
                model,
                provider,
                stop_reason,
                error_message,
                ..
            } => {
                let mut meta_parts = Vec::new();
                match (provider.as_deref(), model.as_deref()) {
                    (Some(p), Some(m)) => meta_parts.push(format!("{p}/{m}")),
                    (None, Some(m)) => meta_parts.push(m.to_string()),
                    _ => {}
                }
                if let Some(reason) = stop_reason {
                    meta_parts.push(format!("{reason:?}"));
                }
                if meta_parts.is_empty() {
                    let _ = writeln!(out, "## Assistant\n");
                } else {
                    let _ = writeln!(out, "## Assistant ({})\n", meta_parts.join(", "));
                }
                write_content_blocks(&mut out, content);
                if let Some(err) = error_message.as_deref().filter(|s| !s.is_empty()) {
                    let _ = writeln!(out, "> Error: {err}\n");
                }
                out.push('\n');
            }
            EntryPayload::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                duration_ms,
                full_output_blob,
                ..
            } => {
                let status = if *is_error { "ERROR" } else { "OK" };
                if let Some(ms) = duration_ms {
                    let _ = writeln!(
                        out,
                        "### Tool Result: `{tool_name}` (`{tool_call_id}`) [{status}, {ms}ms]\n"
                    );
                } else {
                    let _ = writeln!(
                        out,
                        "### Tool Result: `{tool_name}` (`{tool_call_id}`) [{status}]\n"
                    );
                }
                for block in content {
                    match block {
                        ContentBlock::Text { text } => {
                            let fence = code_fence_for(text);
                            let _ = writeln!(out, "{fence}text\n{text}\n{fence}\n");
                        }
                        ContentBlock::Image {
                            mime_type,
                            blob_hash,
                            ..
                        } => {
                            let ref_label = blob_hash
                                .as_ref()
                                .map(|h| h.as_str())
                                .unwrap_or("inline");
                            let _ = writeln!(out, "[Image: `{mime_type}` ({ref_label})]\n");
                        }
                        other => write_content_blocks(&mut out, std::slice::from_ref(other)),
                    }
                }
                if let Some(blob) = full_output_blob {
                    let _ = writeln!(out, "_Full output stored in blob `{blob}`._\n");
                }
            }
            EntryPayload::Compaction {
                summary,
                tokens_before,
                ..
            } => {
                let _ = writeln!(
                    out,
                    "## Compaction Summary ({tokens_before} tokens before)\n\n{summary}\n"
                );
            }
            EntryPayload::BranchSummary { summary } => {
                let _ = writeln!(out, "## Branch Summary\n\n{summary}\n");
            }
            EntryPayload::ModelChange {
                provider, model_id, ..
            } => {
                let _ = writeln!(out, "> Model changed to `{provider}/{model_id}`.\n");
            }
            EntryPayload::SystemUpdate { section, content } => {
                let _ = writeln!(out, "> System update (`{section}`)\n\n{content}\n");
            }
            EntryPayload::Custom {
                custom_type,
                content,
                ..
            } => {
                let _ = writeln!(out, "## Custom (`{custom_type}`)\n");
                write_content_blocks(&mut out, content);
                out.push('\n');
            }
        }
    }

    out
}

fn write_content_blocks(out: &mut String, blocks: &[ContentBlock]) {
    for block in blocks {
        match block {
            ContentBlock::Text { text } => {
                let _ = writeln!(out, "{text}\n");
            }
            ContentBlock::Thinking {
                thinking, redacted, ..
            } => {
                if *redacted {
                    let _ = writeln!(out, "<details>\n<summary>Thinking (redacted)</summary>\n</details>\n");
                } else {
                    let _ = writeln!(
                        out,
                        "<details>\n<summary>Thinking</summary>\n\n{thinking}\n\n</details>\n"
                    );
                }
            }
            ContentBlock::Image {
                mime_type,
                blob_hash,
                url,
                ..
            } => {
                let detail = blob_hash
                    .as_ref()
                    .map(|h| h.as_str())
                    .or(url.as_deref())
                    .unwrap_or("inline");
                let _ = writeln!(out, "[Image: `{mime_type}` ({detail})]\n");
            }
            ContentBlock::ToolCall {
                id,
                name,
                arguments,
            } => {
                let pretty = serde_json::to_string_pretty(arguments)
                    .unwrap_or_else(|_| arguments.to_string());
                let fence = code_fence_for(&pretty);
                let _ = writeln!(
                    out,
                    "### Tool Call: `{name}` (`{id}`)\n\n{fence}json\n{pretty}\n{fence}\n"
                );
            }
        }
    }
}

fn code_fence_for(body: &str) -> &'static str {
    if body.contains("```") {
        "~~~~"
    } else {
        "```"
    }
}
