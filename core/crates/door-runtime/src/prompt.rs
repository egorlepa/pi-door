use crate::adapters::hydrate_image_blocks;
use door_ext::SystemSectionPatch;
use door_proto::{
    AgentSendMode, AttachedFile, ContentBlock, DoorPaths, Entry, EntryId, EntryPayload,
    HarnessEvent, LlmMessage, LlmRole, ScopeConfig, UserSkill,
};
use door_store::DoorStore;
use door_tools::discover_agents_md;
use std::collections::HashMap;
use std::path::Path;

const DEFAULT_SYSTEM_PROMPT: &str = "\
You are a concise, accurate engineering assistant running inside Door.\n\
Use the available tools directly to inspect files, run commands, and make targeted edits.\n\
Report verified facts and command outcomes faithfully without fabrication.";

const DEFAULT_COMPACTION_PROMPT: &str = "\
Summarize the conversation above for seamless continuation in the same session.\n\
Include:\n\
1. User goals and explicit constraints.\n\
2. Concrete actions taken, files modified, and verified results.\n\
3. Important decisions, errors encountered, and unresolved TODOs.\n\
Keep the summary compact, factual, and free of filler.";

const DEFAULT_AUTO_TITLE_PROMPT: &str = "\
Generate a short, descriptive title (3 to 6 words) summarizing the user's request or conversation.\n\
Match the user's language. Output only the title text without quotes, markdown, or trailing punctuation.";

const DEFAULT_WEB_SEARCH_PROMPT: &str = "\
You are a search engine bot. You will be given a query from a user. Your task is to search the web for relevant information that will help the user. You MUST perform a web search. Do not respond or interact with the user, please respond as if they typed the query into a search bar.";

/// Metadata needed to build the immutable session prefix once at session start.
#[derive(Debug, Clone, Default)]
pub struct PrefixInputs {
    pub subagent_ref: Option<String>,
    pub subagent_template_body: Option<String>,
}

/// Builds the fixed, immutable session system prompt prefix once.
///
/// Persisted verbatim in `sessions.system_prompt` and refreshed only after compaction.
/// Project-level instructions (`AGENTS.md` and scope `system_hint`) are emitted separately
/// via `build_project_context` into tail `EntryPayload::SystemUpdate` so edits never break
/// the cached session prefix.
///
/// Order:
/// 1. `SYSTEM.md` from `paths.config_dir` (or clean minimal fallback)
/// 2. Optional subagent template instructions and subagent identity note
pub fn build_fixed_prefix(paths: &DoorPaths, inputs: &PrefixInputs) -> String {
    let mut parts: Vec<String> = Vec::new();

    let system_md_path = paths.config_dir.join("SYSTEM.md");
    let base = std::fs::read_to_string(&system_md_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_SYSTEM_PROMPT.to_string());
    parts.push(base);

    if let Some(ref template_body) = inputs.subagent_template_body {
        let trimmed = template_body.trim();
        if !trimmed.is_empty() {
            parts.push(format!(
                "<agent_template>\n{trimmed}\n</agent_template>"
            ));
        }
    }

    if let Some(ref sub_ref) = inputs.subagent_ref {
        parts.push(format!(
            "<subagent>\nYou are a background subagent (ref: {sub_ref}).\n\
             Your final response is delivered to your parent session automatically when your turn ends.\n\
             </subagent>"
        ));
    }

    parts.join("\n\n")
}

/// Builds the project context section (`AGENTS.md` hierarchy + optional scope `system_hint`).
///
/// Read once per `SessionActor` spawn (and refreshed on `/reload` or post-compaction), then
/// delivered through `DynamicSections` as `EntryPayload::SystemUpdate { section: "project_context" }`
/// only when its content differs from the last emitted update in the active compiled window.
pub fn build_project_context(
    paths: &DoorPaths,
    cwd: &str,
    scope: Option<&ScopeConfig>,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();

    for (path, content) in discover_agents_md(cwd, &paths.config_dir) {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            parts.push(format!("Instructions from: {}\n{}", path.display(), trimmed));
        }
    }

    if let Some(hint) = scope.and_then(|s| s.system_hint.as_deref()) {
        let trimmed = hint.trim();
        if !trimmed.is_empty() {
            parts.push(format!(
                "<scope_instructions>\n{trimmed}\n</scope_instructions>"
            ));
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

/// Builds `PrefixInputs` from resolved session metadata and optional subagent template.
pub fn prefix_inputs_for_session(
    subagent_ref: Option<&str>,
    subagent_template_body: Option<String>,
) -> PrefixInputs {
    PrefixInputs {
        subagent_ref: subagent_ref.map(ToOwned::to_owned),
        subagent_template_body,
    }
}

/// Renders the `<deferred_tools>` dynamic tail section, or `None` if no deferred tools remain.
pub fn render_deferred_tools_section(deferred_names: &[String]) -> Option<String> {
    if deferred_names.is_empty() {
        return None;
    }
    let mut sorted = deferred_names.to_vec();
    sorted.sort();
    sorted.dedup();
    let mut out = String::from(
        "<deferred_tools>\nDeferred tools available via `tool_search({ names: [...] })` (schemas are not loaded until requested):\n",
    );
    for name in sorted {
        out.push_str(&name);
        out.push('\n');
    }
    out.push_str("</deferred_tools>");
    Some(out)
}

/// Dynamic tail sections computed right before each LLM turn.
#[derive(Debug, Clone, Default)]
pub struct DynamicSections {
    pub project_context: Option<String>,
    pub environment: String,
    pub skills: Option<String>,
    pub mcp_servers: Option<String>,
    pub deferred_tools: Option<String>,
    pub agents: Option<String>,
    pub nodes: Option<String>,
    pub lua_patches: Vec<SystemSectionPatch>,
}

/// Computes ONLY the `(section, content)` pairs whose content changed compared to
/// the last emitted `EntryPayload::SystemUpdate` for that section in the active compiled
/// window (entries kept after the latest `Compaction` plus entries following compaction).
pub fn diff_tail_sections(
    active_branch: &[Entry],
    sections: &DynamicSections,
) -> Vec<(String, String)> {
    let mut last_emitted: HashMap<String, String> = HashMap::new();
    for entry in active_compiled_entries(active_branch) {
        if let EntryPayload::SystemUpdate { section, content } = &entry.payload {
            last_emitted.insert(section.clone(), content.clone());
        }
    }

    let mut desired: Vec<(String, String)> = Vec::new();
    if let Some(ref project_ctx) = sections.project_context
        && !project_ctx.trim().is_empty()
    {
        desired.push(("project_context".to_string(), project_ctx.clone()));
    }
    if !sections.environment.trim().is_empty() {
        desired.push(("environment".to_string(), sections.environment.clone()));
    }
    if let Some(ref skills) = sections.skills
        && !skills.trim().is_empty()
    {
        desired.push(("skills".to_string(), skills.clone()));
    }
    if let Some(ref mcp) = sections.mcp_servers
        && !mcp.trim().is_empty()
    {
        desired.push(("mcp_servers".to_string(), mcp.clone()));
    }
    if let Some(ref deferred) = sections.deferred_tools
        && !deferred.trim().is_empty()
    {
        desired.push(("deferred_tools".to_string(), deferred.clone()));
    } else if last_emitted
        .get("deferred_tools")
        .is_some_and(|prev| !prev.is_empty())
    {
        desired.push((
            "deferred_tools".to_string(),
            "<deferred_tools>\nAll deferred tools are currently loaded.\n</deferred_tools>"
                .to_string(),
        ));
    }
    if let Some(ref agents) = sections.agents
        && !agents.trim().is_empty()
    {
        desired.push(("agents".to_string(), agents.clone()));
    }
    if let Some(ref nodes) = sections.nodes
        && !nodes.trim().is_empty()
    {
        desired.push(("nodes".to_string(), nodes.clone()));
    }

    for patch in &sections.lua_patches {
        let name = patch.section.trim();
        if !name.is_empty() {
            desired.push((name.to_string(), patch.content.clone()));
        }
    }

    let mut changes = Vec::new();
    for (section, content) in desired {
        let changed = match last_emitted.get(&section) {
            Some(prev) => prev != &content,
            None => !content.trim().is_empty(),
        };
        if changed {
            last_emitted.insert(section.clone(), content.clone());
            changes.push((section, content));
        }
    }
    changes
}

/// Finds the index of the latest `EntryPayload::Compaction` in the active branch.
pub fn latest_compaction_index(entries: &[Entry]) -> Option<usize> {
    entries
        .iter()
        .rposition(|e| matches!(e.payload, EntryPayload::Compaction { .. }))
}

/// Estimates token count of an entry for compaction keep-recent budgeting.
pub fn estimate_entry_tokens(entry: &Entry) -> usize {
    let mut chars = entry.payload.searchable_text().len();
    if let EntryPayload::Assistant { content, .. } = &entry.payload {
        for block in content {
            if let ContentBlock::ToolCall { name, arguments, .. } = block {
                chars += name.len() + arguments.to_string().len();
            }
        }
    }
    chars.div_ceil(4).max(16)
}

/// Walks backwards from the active branch tip accumulating estimated tokens until
/// reaching `keep_recent_tokens`, snapping cleanly to an `EntryPayload::User` boundary
/// so tool-call / tool-result pairs are never split.
///
/// Returns `Some(entry_id)` to store in `EntryPayload::Compaction.kept_from_entry_id`,
/// or `None` when `keep_recent_tokens == 0` or no valid split boundary exists.
pub fn find_compaction_keep_from(entries: &[Entry], keep_recent_tokens: usize) -> Option<EntryId> {
    if keep_recent_tokens == 0 || entries.is_empty() {
        return None;
    }

    let window_start = match latest_compaction_index(entries) {
        Some(idx) => idx + 1,
        None => 0,
    };
    if window_start >= entries.len() {
        return None;
    }

    let mut accum = 0usize;
    let mut split_idx = None;
    for idx in (window_start..entries.len()).rev() {
        accum += estimate_entry_tokens(&entries[idx]);
        if accum >= keep_recent_tokens {
            split_idx = Some(idx);
            break;
        }
    }

    let raw_idx = split_idx?;
    if raw_idx <= window_start {
        return None;
    }

    // Prefer the first User boundary at or after raw_idx so we stay within budget
    // without splitting a tool_call/tool_result pair; fall back to searching backwards
    // strictly after window_start.
    if let Some(pos) = (raw_idx..entries.len())
        .find(|&i| matches!(entries[i].payload, EntryPayload::User { .. } | EntryPayload::HarnessEvent { .. }))
        && pos > window_start
    {
        return Some(entries[pos].id.clone());
    }

    ((window_start + 1)..=raw_idx)
        .rev()
        .find(|&i| matches!(entries[i].payload, EntryPayload::User { .. } | EntryPayload::HarnessEvent { .. }))
        .map(|i| entries[i].id.clone())
}

/// Strips `<analysis>...</analysis>` scratchpads and extracts `<summary>...</summary>`
/// content when present in compaction output.
pub fn extract_compaction_summary(raw: &str) -> String {
    let without_analysis = strip_xml_blocks_ci(raw, "analysis");
    if let Some(inner) = extract_xml_block_ci(&without_analysis, "summary") {
        let trimmed = inner.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    without_analysis.trim().to_string()
}

pub(crate) fn strip_xml_blocks_ci(input: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut current = input.to_string();
    loop {
        let lower = current.to_ascii_lowercase();
        let Some(start) = lower.find(&open) else {
            break;
        };
        if let Some(rel_end) = lower[start + open.len()..].find(&close) {
            let end = start + open.len() + rel_end + close.len();
            current.replace_range(start..end, "");
        } else {
            current.truncate(start);
            break;
        }
    }
    current
}

fn extract_xml_block_ci<'a>(input: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let lower = input.to_ascii_lowercase();
    let start = lower.find(&open)? + open.len();
    let rel_end = lower[start..].find(&close)?;
    Some(&input[start..start + rel_end])
}

/// Returns the slice of active branch entries visible in wire snapshots and UI:
/// from the latest `EntryPayload::Compaction`'s `kept_from_entry_id` (or the
/// compaction entry itself when nothing prior is kept) to the tip, preserving
/// chronological `seq` order. Pre-compaction head entries are omitted so snapshots
/// and resyncs do not transfer compacted history over the wire.
pub fn visible_branch_entries(entries: &[Entry]) -> &[Entry] {
    let Some(comp_idx) = latest_compaction_index(entries) else {
        return entries;
    };
    let start_idx = match &entries[comp_idx].payload {
        EntryPayload::Compaction {
            kept_from_entry_id: Some(kept_id),
            ..
        } => entries[..comp_idx]
            .iter()
            .position(|e| &e.id == kept_id)
            .unwrap_or(comp_idx),
        _ => comp_idx,
    };
    &entries[start_idx..]
}

/// Returns the ordered sequence of active branch entries visible to the LLM:
/// if a `Compaction` entry exists with `kept_from_entry_id`, returns `[compaction]` +
/// `entries[kept_idx..comp_idx]` + `entries[comp_idx + 1..]`.
fn active_compiled_entries(entries: &[Entry]) -> Vec<&Entry> {
    let Some(comp_idx) = latest_compaction_index(entries) else {
        return entries.iter().collect();
    };
    let mut out = Vec::with_capacity(entries.len().saturating_sub(comp_idx) + 8);
    let comp_entry = &entries[comp_idx];
    out.push(comp_entry);

    if let EntryPayload::Compaction {
        kept_from_entry_id: Some(ref kept_id),
        ..
    } = comp_entry.payload
        && let Some(kept_idx) = entries[..comp_idx].iter().position(|e| &e.id == kept_id)
    {
        for e in &entries[kept_idx..comp_idx] {
            // Drop pre-compaction SystemUpdate entries from the kept suffix so the
            // post-compaction window receives one clean, fresh set of tail sections.
            if !matches!(e.payload, EntryPayload::SystemUpdate { .. }) {
                out.push(e);
            }
        }
    }

    for e in &entries[comp_idx + 1..] {
        out.push(e);
    }
    out
}

/// Compiles the active branch from the latest `EntryPayload::Compaction` entry (including
/// any `kept_from_entry_id` suffix retained before compaction) to tip into wire-ready
/// `Vec<LlmMessage>`.
///
/// Invariants:
/// 1. Prompt-cache invariant: `SystemUpdate` entries remain strictly in place as
///    `LlmRole::System` in the message tail rather than mutating the session prefix.
/// 2. Tool-pair invariant: every `Assistant` message with `ContentBlock::ToolCall` IDs is immediately
///    followed by their results in call order, whatever order they were stored in; a missing one is replaced
///    by a synthetic error `LlmRole::ToolResult`, so no session can ever be poisoned with HTTP 400.
pub fn compile_messages(entries: &[Entry], store: Option<&DoorStore>) -> Vec<LlmMessage> {
    let ordered = active_compiled_entries(entries);
    let mut raw_messages = Vec::with_capacity(ordered.len());

    for entry in ordered {
        match &entry.payload {
            EntryPayload::Compaction { summary, .. } => {
                raw_messages.push(LlmMessage {
                    role: LlmRole::User,
                    content: vec![ContentBlock::Text {
                        text: format!("<compaction_summary>\n{summary}\n</compaction_summary>"),
                    }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::BranchSummary { summary } => {
                raw_messages.push(LlmMessage {
                    role: LlmRole::User,
                    content: vec![ContentBlock::Text {
                        text: format!("<branch_summary>\n{summary}\n</branch_summary>"),
                    }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::User {
                content,
                skill,
                files,
                ..
            } => {
                let hydrated = build_user_llm_blocks(content, skill.as_ref(), files, store);
                raw_messages.push(LlmMessage {
                    role: LlmRole::User,
                    content: hydrated,
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::HarnessEvent { event } => {
                raw_messages.push(LlmMessage {
                    role: LlmRole::User,
                    content: vec![ContentBlock::Text {
                        text: render_harness_event_for_llm(event),
                    }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::Assistant { content, .. } => {
                // Preserve Thinking (with signature & redacted flag), ToolCall, and Text verbatim.
                raw_messages.push(LlmMessage {
                    role: LlmRole::Assistant,
                    content: content.clone(),
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                ..
            } => {
                let hydrated = hydrate_image_blocks(content, store);
                raw_messages.push(LlmMessage {
                    role: LlmRole::ToolResult,
                    content: hydrated,
                    tool_call_id: Some(tool_call_id.clone()),
                    tool_name: Some(tool_name.clone()),
                    is_error: *is_error,
                });
            }
            EntryPayload::SystemUpdate { content, .. } => {
                raw_messages.push(LlmMessage {
                    role: LlmRole::System,
                    content: vec![ContentBlock::Text {
                        text: content.clone(),
                    }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                });
            }
            EntryPayload::Custom {
                custom_type,
                content,
                display,
                ..
            } => {
                if !content.is_empty() && (*display || custom_type == "context") {
                    let hydrated = hydrate_image_blocks(content, store);
                    raw_messages.push(LlmMessage {
                        role: LlmRole::User,
                        content: hydrated,
                        tool_call_id: None,
                        tool_name: None,
                        is_error: false,
                    });
                }
            }
            EntryPayload::ModelChange { .. } => {}
        }
    }

    // Defensive guard: ensure every Assistant ToolCall is followed by a matching ToolResult.
    let mut messages = Vec::with_capacity(raw_messages.len());
    let mut i = 0usize;
    while i < raw_messages.len() {
        let msg = raw_messages[i].clone();
        if msg.role == LlmRole::Assistant {
            let expected_calls: Vec<(String, String)> = msg
                .content
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::ToolCall { id, name, .. } => Some((id.clone(), name.clone())),
                    _ => None,
                })
                .collect();
            messages.push(msg);
            i += 1;

            if !expected_calls.is_empty() {
                // Results are stored as they finish: put them back into call order, ahead of anything stored between.
                let mut answers: Vec<Option<LlmMessage>> = vec![None; expected_calls.len()];
                let mut extra_results = Vec::new();
                let mut between = Vec::new();
                while i < raw_messages.len() && raw_messages[i].role != LlmRole::Assistant {
                    let next = raw_messages[i].clone();
                    i += 1;
                    if next.role != LlmRole::ToolResult {
                        between.push(next);
                        continue;
                    }
                    let slot = expected_calls
                        .iter()
                        .position(|(id, _)| next.tool_call_id.as_ref() == Some(id))
                        .filter(|idx| answers[*idx].is_none());
                    match slot {
                        Some(idx) => answers[idx] = Some(next),
                        None => extra_results.push(next),
                    }
                }
                for ((id, name), answer) in expected_calls.into_iter().zip(answers) {
                    messages.push(answer.unwrap_or_else(|| LlmMessage {
                        role: LlmRole::ToolResult,
                        content: vec![ContentBlock::Text {
                            text: "Previous tool call did not complete.".to_string(),
                        }],
                        tool_call_id: Some(id),
                        tool_name: Some(name),
                        is_error: true,
                    }));
                }
                messages.append(&mut extra_results);
                messages.append(&mut between);
            }
        } else {
            messages.push(msg);
            i += 1;
        }
    }

    messages
}

pub fn load_compaction_prompt(config_dir: &Path) -> String {
    read_prompt_or_default(&config_dir.join("compaction.md"), DEFAULT_COMPACTION_PROMPT)
}

pub fn load_auto_title_prompt(config_dir: &Path) -> String {
    read_prompt_or_default(&config_dir.join("auto-title.md"), DEFAULT_AUTO_TITLE_PROMPT)
}

pub fn load_web_search_prompt(config_dir: &Path) -> String {
    read_prompt_or_default(&config_dir.join("web-search.md"), DEFAULT_WEB_SEARCH_PROMPT)
}

fn read_prompt_or_default(path: &Path, fallback: &str) -> String {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn sanitize_xml_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace(['<', '>', '\r', '\n'], "_")
}

fn build_user_llm_blocks(
    content: &[ContentBlock],
    skill: Option<&UserSkill>,
    files: &[AttachedFile],
    store: Option<&DoorStore>,
) -> Vec<ContentBlock> {
    let hydrated = hydrate_image_blocks(content, store);
    if skill.is_none() && files.is_empty() {
        return hydrated;
    }

    let mut text_parts: Vec<String> = Vec::new();
    let mut non_text: Vec<ContentBlock> = Vec::new();

    if let Some(s) = skill {
        text_parts.push(format!(
            "<skill name=\"{}\" base_dir=\"{}\">\n{}\n</skill>",
            sanitize_xml_attr(&s.name),
            sanitize_xml_attr(&s.location),
            s.content.trim()
        ));
    }

    let mut raw_texts: Vec<String> = Vec::new();
    for block in hydrated {
        match block {
            ContentBlock::Text { text } if !text.trim().is_empty() => raw_texts.push(text),
            ContentBlock::Text { .. } => {}
            other => non_text.push(other),
        }
    }
    if !raw_texts.is_empty() {
        text_parts.push(raw_texts.join("\n"));
    }

    for file in files {
        let safe_content = file.content.replace("</attached_file>", "<\\/attached_file>");
        let body = if safe_content.ends_with('\n') {
            safe_content
        } else {
            format!("{safe_content}\n")
        };
        let name = sanitize_xml_attr(&file.name);
        let name = if name.trim().is_empty() {
            "file".to_string()
        } else {
            name
        };
        text_parts.push(format!(
            "<attached_file name=\"{name}\">\n{body}</attached_file>"
        ));
    }

    let mut out = Vec::with_capacity(non_text.len() + 1);
    if !text_parts.is_empty() {
        out.push(ContentBlock::Text {
            text: text_parts.join("\n\n"),
        });
    }
    out.extend(non_text);
    out
}

pub(crate) fn render_harness_event_for_llm(event: &HarnessEvent) -> String {
    match event {
        HarnessEvent::BackgroundTask {
            id,
            task_kind,
            event: ev_kind,
            description,
            status,
            exit_code,
            output,
            ..
        } => {
            let mut attrs = format!(
                "id=\"{}\" kind=\"{}\" event=\"{}\" status=\"{}\"",
                sanitize_xml_attr(id),
                task_kind.as_str(),
                ev_kind.as_str(),
                sanitize_xml_attr(status)
            );
            if let Some(code) = exit_code {
                attrs.push_str(&format!(" exit_code=\"{code}\""));
            }
            if let Some(desc) = description.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                attrs.push_str(&format!(" description=\"{}\"", sanitize_xml_attr(desc)));
            }
            if output.trim().is_empty() {
                format!("<background_task_event {attrs} />")
            } else {
                format!("<background_task_event {attrs}>\n{output}\n</background_task_event>")
            }
        }
        HarnessEvent::SubagentResult {
            subagent_id,
            r#ref,
            name,
            status,
            text,
            ..
        } => {
            let mut attrs = format!(
                "ref=\"{}\" session_id=\"{}\" status=\"{}\"",
                sanitize_xml_attr(r#ref),
                sanitize_xml_attr(&subagent_id.0),
                sanitize_xml_attr(status)
            );
            if !name.trim().is_empty() {
                attrs.push_str(&format!(" name=\"{}\"", sanitize_xml_attr(name)));
            }
            format!("<subagent_result {attrs}>\n{text}\n</subagent_result>")
        }
        HarnessEvent::AgentMessage {
            from_session_id,
            from_ref,
            from_name,
            mode,
            text,
            ..
        } => {
            let mode_str = match mode {
                AgentSendMode::Steer => "steer",
                AgentSendMode::FollowUp => "followUp",
            };
            let mut attrs = format!(
                "from=\"{}\" session_id=\"{}\" mode=\"{mode_str}\"",
                sanitize_xml_attr(from_ref),
                sanitize_xml_attr(&from_session_id.0)
            );
            if let Some(n) = from_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                attrs.push_str(&format!(" name=\"{}\"", sanitize_xml_attr(n)));
            }
            format!("<agent_message {attrs}>\n{text}\n</agent_message>")
        }
    }
}

/// Renders conversation messages into a bounded plain-text transcript for emergency
/// compaction when the full session already exceeds the model's context window.
///
/// Drops `System` boilerplate (re-emitted after compaction), `Thinking` blocks, and
/// image payloads, caps individual blocks, and keeps the newest messages fitting
/// within `max_bytes`.
pub fn build_trimmed_compaction_transcript(messages: &[LlmMessage], max_bytes: usize) -> String {
    let max_bytes = max_bytes.max(4096);
    let max_block_bytes = (max_bytes / 4).clamp(1024, 16_384);

    let mut rendered: Vec<String> = Vec::with_capacity(messages.len());
    for msg in messages {
        if matches!(msg.role, LlmRole::System) {
            continue;
        }
        let header = match msg.role {
            LlmRole::User => "[user]".to_string(),
            LlmRole::Assistant => "[assistant]".to_string(),
            LlmRole::ToolResult => {
                let name = msg.tool_name.as_deref().unwrap_or("tool");
                if msg.is_error {
                    format!("[tool_result: {name} (error)]")
                } else {
                    format!("[tool_result: {name}]")
                }
            }
            LlmRole::System => continue,
        };

        let mut parts: Vec<String> = Vec::new();
        for block in &msg.content {
            match block {
                ContentBlock::Text { text } if !text.trim().is_empty() => {
                    parts.push(truncate_head_tail_utf8(text.trim(), max_block_bytes));
                }
                ContentBlock::Text { .. } | ContentBlock::Thinking { .. } => {}
                ContentBlock::Image { .. } => {
                    parts.push("[image omitted]".to_string());
                }
                ContentBlock::ToolCall { name, arguments, .. } => {
                    let args_str = arguments.to_string();
                    let args_capped = truncate_head_tail_utf8(&args_str, max_block_bytes.min(4096));
                    parts.push(format!("tool_call {name}({args_capped})"));
                }
            }
        }
        if !parts.is_empty() {
            rendered.push(format!("{header}
{}", parts.join("
")));
        }
    }

    if rendered.is_empty() {
        return "[empty conversation]".to_string();
    }

    let mut kept: Vec<String> = Vec::new();
    let mut used = 0usize;
    let total = rendered.len();
    for item in rendered.into_iter().rev() {
        let sep = if kept.is_empty() { 0 } else { 2 };
        if kept.is_empty() && item.len() > max_bytes {
            kept.push(truncate_head_tail_utf8(&item, max_bytes));
            break;
        }
        if used + sep + item.len() > max_bytes {
            break;
        }
        used += sep + item.len();
        kept.push(item);
    }
    kept.reverse();

    let dropped = total.saturating_sub(kept.len());
    let mut out = String::new();
    if dropped > 0 {
        out.push_str(&format!(
            "[... {dropped} earlier messages omitted due to context overflow ...]

"
        ));
    }
    out.push_str(&kept.join("

"));
    out
}

fn truncate_head_tail_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    const MARKER: &str = "
...[truncated]...
";
    if max_bytes <= MARKER.len() + 16 {
        let mut end = max_bytes.min(s.len());
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return s[..end].to_string();
    }
    let budget = max_bytes - MARKER.len();
    let head_budget = budget / 2;
    let tail_budget = budget - head_budget;

    let mut head_end = head_budget.min(s.len());
    while head_end > 0 && !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len().saturating_sub(tail_budget);
    while tail_start < s.len() && !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!("{}{MARKER}{}", &s[..head_end], &s[tail_start..])
}
