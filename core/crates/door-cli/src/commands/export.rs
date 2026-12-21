use crate::cli::{ExportArgs, ExportFormat};
use crate::commands::{format_utc_millis, open_store, resolve_session};
use anyhow::Result;
use door_proto::{ContentBlock, DoorPaths, Entry, EntryPayload};
use door_store::{DoorStore, StoredSession};
use std::fmt::Write as _;

pub fn run(paths: &DoorPaths, args: ExportArgs) -> Result<()> {
    let store = open_store(paths)?;
    print!("{}", export_session(&store, &args.session_id, args.format)?);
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
        out.push_str(&serde_json::to_string(entry)?);
        out.push('\n');
    }
    Ok(out)
}

pub fn render_markdown(session: &StoredSession, entries: &[Entry]) -> String {
    let mut out = String::new();
    let title = match session.title.trim() {
        "" => "(untitled session)",
        t => t,
    };

    let _ = writeln!(out, "# {title}\n");
    let _ = writeln!(out, "- **Session ID:** `{}`", session.id);
    let _ = writeln!(out, "- **CWD:** `{}`", session.cwd);
    let _ = writeln!(
        out,
        "- **Model:** `{}/{}` (thinking: `{}`)",
        session.model_provider, session.model_id, session.thinking_level
    );
    let _ = writeln!(out, "- **Created:** {}", format_utc_millis(session.created_at));
    let _ = writeln!(out, "- **Updated:** {}\n", format_utc_millis(session.updated_at));

    for entry in entries {
        match &entry.payload {
            EntryPayload::User {
                content,
                source,
                skill,
                files,
            } => {
                match source.as_deref().filter(|s| !s.is_empty()) {
                    Some(src) => {
                        let _ = writeln!(out, "## User ({src})\n");
                    }
                    None => {
                        let _ = writeln!(out, "## User\n");
                    }
                }
                if let Some(s) = skill {
                    let _ = writeln!(out, "_Skill: `/{}` (`{}`)_\n", s.name, s.location);
                }
                write_content_blocks(&mut out, content, false);
                for f in files {
                    let fence = code_fence_for(&f.content);
                    let _ = writeln!(out, "#### File: `{}`\n\n{fence}\n{}\n{fence}\n", f.name, f.content);
                }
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
                let mut meta = Vec::new();
                if let Some(m) = model.as_deref() {
                    meta.push(match provider.as_deref() {
                        Some(p) => format!("{p}/{m}"),
                        None => m.to_string(),
                    });
                }
                if let Some(reason) = stop_reason {
                    meta.push(format!("{reason:?}"));
                }
                if meta.is_empty() {
                    let _ = writeln!(out, "## Assistant\n");
                } else {
                    let _ = writeln!(out, "## Assistant ({})\n", meta.join(", "));
                }
                write_content_blocks(&mut out, content, false);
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
                let timing = duration_ms
                    .map(|ms| format!(", {ms}ms"))
                    .unwrap_or_default();
                let _ = writeln!(
                    out,
                    "### Tool Result: `{tool_name}` (`{tool_call_id}`) [{status}{timing}]\n"
                );
                write_content_blocks(&mut out, content, true);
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
                write_content_blocks(&mut out, content, false);
                out.push('\n');
            }
            EntryPayload::HarnessEvent { event } => match event {
                door_proto::HarnessEvent::BackgroundTask {
                    id,
                    task_kind,
                    status,
                    output,
                    ..
                } => {
                    let _ = writeln!(
                        out,
                        "## Background {} (`{id}`, {status})\n",
                        task_kind.as_str()
                    );
                    if !output.is_empty() {
                        let fence = code_fence_for(output);
                        let _ = writeln!(out, "{fence}text\n{output}\n{fence}\n");
                    }
                }
                door_proto::HarnessEvent::SubagentResult {
                    r#ref,
                    name,
                    status,
                    text,
                    ..
                } => {
                    let label = if name.is_empty() { r#ref.as_str() } else { name.as_str() };
                    let _ = writeln!(out, "## Subagent `{label}` (`{ref}`, {status})\n\n{text}\n");
                }
                door_proto::HarnessEvent::AgentMessage {
                    from_ref,
                    from_name,
                    text,
                    ..
                } => {
                    let sender = from_name.as_deref().unwrap_or(from_ref.as_str());
                    let _ = writeln!(out, "## Agent message from `{sender}`\n\n{text}\n");
                }
            },
        }
    }

    out
}

fn write_content_blocks(out: &mut String, blocks: &[ContentBlock], fence_text: bool) {
    for block in blocks {
        match block {
            ContentBlock::Text { text } if fence_text => {
                let fence = code_fence_for(text);
                let _ = writeln!(out, "{fence}text\n{text}\n{fence}\n");
            }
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
                    .or(if fence_text { None } else { url.as_deref() })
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
