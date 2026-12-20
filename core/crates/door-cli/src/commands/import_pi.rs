use crate::cli::ImportPiArgs;
use crate::commands::truncate_cell;
use anyhow::{Context, Result, bail};
use door_proto::{
    BlobHash, ContentBlock, DoorError, DoorPaths, Entry, EntryId, EntryPayload, NodeId, SessionId,
    SessionLifecycle, StopReason, TokenUsage,
};
use door_store::{DoorStore, ImportOutcome, ImportSessionData, parse_rfc3339_ms};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const LIFECYCLE_CUSTOM_TYPE: &str = "pi-door:lifecycle";
const SUBAGENT_REGISTRY_CUSTOM_TYPE: &str = "subagent-registry";
const TITLE_MAX_CHARS: usize = 60;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportSummary {
    pub imported: usize,
    pub skipped: usize,
    pub subagents_linked: usize,
    pub blobs_stored: usize,
    pub warnings: usize,
}

impl ImportSummary {
    pub fn format_line(&self, dry_run: bool) -> String {
        let core = format!(
            "Imported: {}, Skipped: {}, Subagents linked: {}, Blobs stored: {}, Warnings: {}",
            self.imported,
            self.skipped,
            self.subagents_linked,
            self.blobs_stored,
            self.warnings
        );
        if dry_run {
            format!("[dry-run] {core}")
        } else {
            core
        }
    }
}

#[derive(Debug, Clone)]
struct SubagentRegistryEntry {
    parent_session_id: SessionId,
    ref_id: Option<String>,
    name: Option<String>,
    subagent_type: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    thinking: Option<String>,
    session_file: Option<PathBuf>,
}

#[derive(Debug, Default)]
struct SubagentIndex {
    by_dir_and_id: HashMap<(PathBuf, String), SubagentRegistryEntry>,
    by_file: HashMap<PathBuf, SubagentRegistryEntry>,
    by_id: HashMap<String, SubagentRegistryEntry>,
    dir_to_parent: HashMap<PathBuf, SessionId>,
}

impl SubagentIndex {
    fn register_parent_dir(&mut self, parent_file: &Path, parent_session_id: &SessionId) {
        if let Some(sub_dir) = subagents_dir_for_session_file(parent_file) {
            self.dir_to_parent
                .insert(normalize_path(&sub_dir), parent_session_id.clone());
        }
    }

    fn register_entry(
        &mut self,
        parent_file: &Path,
        child_id: String,
        entry: SubagentRegistryEntry,
    ) {
        if let Some(sub_dir) = subagents_dir_for_session_file(parent_file) {
            self.by_dir_and_id
                .insert((normalize_path(&sub_dir), child_id.clone()), entry.clone());
        }
        if let Some(ref sf) = entry.session_file {
            self.by_file.insert(normalize_path(sf), entry.clone());
        }
        self.by_id.insert(child_id, entry);
    }

    fn lookup(&self, file_path: &Path, child_session_id: &str) -> Option<SubagentRegistryEntry> {
        let parent_dir = file_path.parent().map(normalize_path);
        let file_stem = file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string);

        if let Some(ref dir) = parent_dir {
            if let Some(rec) = self
                .by_dir_and_id
                .get(&(dir.clone(), child_session_id.to_string()))
            {
                return Some(rec.clone());
            }
            if let Some(ref stem) = file_stem
                && let Some(rec) = self.by_dir_and_id.get(&(dir.clone(), stem.clone()))
            {
                return Some(rec.clone());
            }
        }

        if let Some(rec) = self.by_file.get(&normalize_path(file_path)) {
            return Some(rec.clone());
        }

        if let Some(rec) = self.by_id.get(child_session_id) {
            return Some(rec.clone());
        }
        if let Some(ref stem) = file_stem
            && let Some(rec) = self.by_id.get(stem)
        {
            return Some(rec.clone());
        }

        if let Some(ref dir) = parent_dir
            && let Some(parent_session_id) = self.dir_to_parent.get(dir)
        {
            return Some(SubagentRegistryEntry {
                parent_session_id: parent_session_id.clone(),
                ref_id: None,
                name: None,
                subagent_type: None,
                cwd: None,
                model: None,
                thinking: None,
                session_file: None,
            });
        }

        None
    }
}

struct PendingBlob {
    hash: BlobHash,
    bytes: Vec<u8>,
    mime_type: String,
}

struct ParsedSessionFile {
    data: ImportSessionData,
    pending_blobs: Vec<PendingBlob>,
    subagents: Vec<(String, SubagentRegistryEntry)>,
    warnings: usize,
    has_explicit_thinking: bool,
}

pub fn run(paths: &DoorPaths, args: ImportPiArgs) -> Result<()> {
    if !args.source_dir.exists() {
        bail!(
            "source directory does not exist: {}",
            args.source_dir.display()
        );
    }
    if !args.source_dir.is_dir() {
        bail!(
            "source path is not a directory: {}",
            args.source_dir.display()
        );
    }

    let summary = if args.dry_run {
        let existing_store = if paths.db_path().exists() {
            Some(
                DoorStore::open(paths.db_path(), paths.blobs_dir()).with_context(|| {
                    format!("failed to open store at {}", paths.db_path().display())
                })?,
            )
        } else {
            None
        };
        import_pi_directory(
            existing_store.as_ref(),
            &args.source_dir,
            args.overwrite,
            true,
        )?
    } else {
        let store = DoorStore::open(paths.db_path(), paths.blobs_dir())
            .with_context(|| format!("failed to open store at {}", paths.db_path().display()))?;
        import_pi_directory(Some(&store), &args.source_dir, args.overwrite, false)?
    };

    println!("{}", summary.format_line(args.dry_run));
    Ok(())
}

/// Imports all `pi` JSONL sessions under `source_dir` into `store` (or simulates when `dry_run`).
pub fn import_pi_directory(
    store: Option<&DoorStore>,
    source_dir: &Path,
    overwrite: bool,
    dry_run: bool,
) -> Result<ImportSummary> {
    let mut files = Vec::new();
    let mut summary = ImportSummary::default();
    discover_jsonl_files(source_dir, &mut files, &mut summary.warnings);

    // Import top-level sessions first (subagent_depth == 0), then direct subagents (1), etc.
    files.sort_by(|a, b| {
        let da = subagent_depth(a, source_dir);
        let db = subagent_depth(b, source_dir);
        da.cmp(&db).then_with(|| a.cmp(b))
    });

    let mut subagent_index = SubagentIndex::default();
    let mut stored_blob_hashes: HashSet<BlobHash> = HashSet::new();

    for file_path in files {
        let is_subagent_path = subagent_depth(&file_path, source_dir) > 0;
        let parsed = match parse_pi_jsonl_file(&file_path) {
            Ok(Some(p)) => p,
            Ok(None) => {
                summary.warnings += 1;
                tracing::warn!(path = %file_path.display(), "skipping empty or headerless jsonl file");
                continue;
            }
            Err(err) => {
                summary.warnings += 1;
                tracing::warn!(path = %file_path.display(), error = %err, "failed to read jsonl file");
                continue;
            }
        };

        summary.warnings += parsed.warnings;

        // Always index parent -> child subagent metadata so incremental imports still link children.
        subagent_index.register_parent_dir(&file_path, &parsed.data.id);
        for (child_id, rec) in parsed.subagents {
            subagent_index.register_entry(&file_path, child_id, rec);
        }

        let mut data = parsed.data;
        if let Some(link) = subagent_index.lookup(&file_path, data.id.as_str()) {
            data.parent_session_id = Some(link.parent_session_id);
            data.parent_node_id = Some(NodeId::local());
            if data.subagent_ref.is_none() {
                data.subagent_ref = link.ref_id;
            }
            if data.subagent_name.is_none() {
                data.subagent_name = link.name;
            }
            if data.subagent_type.is_none() {
                data.subagent_type = link.subagent_type;
            }
            if data.cwd.is_empty()
                && let Some(cwd) = link.cwd
            {
                data.cwd = cwd;
            }
            if data.model_id == "unknown"
                && let Some(ref model_spec) = link.model
            {
                let (prov, mid) = split_model_spec(model_spec);
                if !prov.is_empty() {
                    data.model_provider = prov;
                }
                if !mid.is_empty() {
                    data.model_id = mid;
                }
            }
            if !parsed.has_explicit_thinking
                && let Some(thinking) = link.thinking
            {
                data.thinking_level = thinking;
            }
            if data.title.is_empty()
                && let Some(ref name) = data.subagent_name
            {
                data.title = truncate_cell(name, TITLE_MAX_CHARS);
            }
        } else if is_subagent_path {
            tracing::debug!(
                path = %file_path.display(),
                session_id = %data.id,
                "subagent jsonl file has no matching parent session in source_dir"
            );
        }

        let already_exists = match store {
            Some(s) => s.session_exists(&data.id)?,
            None => false,
        };

        if already_exists && !overwrite {
            summary.skipped += 1;
            continue;
        }

        if dry_run {
            for blob in parsed.pending_blobs {
                if stored_blob_hashes.insert(blob.hash) {
                    summary.blobs_stored += 1;
                }
            }
            summary.imported += 1;
            if data.parent_session_id.is_some() {
                summary.subagents_linked += 1;
            }
            continue;
        }

        let store = store.expect("store must be present when dry_run is false");
        let is_linked_subagent = data.parent_session_id.is_some();

        for blob in parsed.pending_blobs {
            let hash = store
                .put_blob(&NodeId::local(), &blob.bytes, &blob.mime_type)
                .with_context(|| {
                    format!(
                        "failed to store blob {} for session {}",
                        blob.hash, data.id
                    )
                })?;
            if stored_blob_hashes.insert(hash) {
                summary.blobs_stored += 1;
            }
        }

        let outcome = match store.import_session(data.clone(), overwrite) {
            Ok(outcome) => outcome,
            Err(DoorError::Storage(ref msg))
                if msg.contains("UNIQUE constraint failed: entries.id") =>
            {
                // Cross-session entry ID collision (e.g. pi session fork copying prefix IDs).
                summary.warnings += 1;
                tracing::warn!(
                    session_id = %data.id,
                    path = %file_path.display(),
                    "entry id collision across sessions; namespacing entry ids for this session"
                );
                let remapped = namespace_session_entry_ids(data);
                store.import_session(remapped, overwrite)?
            }
            Err(err) => {
                summary.warnings += 1;
                tracing::warn!(
                    session_id = %data.id,
                    path = %file_path.display(),
                    error = %err,
                    "failed to import session; skipping"
                );
                continue;
            }
        };

        match outcome {
            ImportOutcome::Imported => {
                summary.imported += 1;
                if is_linked_subagent {
                    summary.subagents_linked += 1;
                }
            }
            ImportOutcome::SkippedExisting => {
                summary.skipped += 1;
            }
        }
    }

    Ok(summary)
}

fn discover_jsonl_files(dir: &Path, out: &mut Vec<PathBuf>, warnings: &mut usize) {
    let entries = match fs::read_dir(dir) {
        Ok(it) => it,
        Err(err) => {
            *warnings += 1;
            tracing::warn!(dir = %dir.display(), error = %err, "cannot read directory");
            return;
        }
    };

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(err) => {
                *warnings += 1;
                tracing::warn!(dir = %dir.display(), error = %err, "cannot read dir entry");
                continue;
            }
        };
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(err) => {
                *warnings += 1;
                tracing::warn!(path = %path.display(), error = %err, "cannot stat path");
                continue;
            }
        };

        // Never follow symlinks and never touch non-.jsonl files (e.g. auth.json, models.json).
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            discover_jsonl_files(&path, out, warnings);
        } else if file_type.is_file() && path.extension().and_then(|e| e.to_str()) == Some("jsonl")
        {
            out.push(path);
        }
    }
}

fn subagent_depth(path: &Path, root: &Path) -> usize {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.parent()
        .map(|p| {
            p.components()
                .filter(|c| {
                    c.as_os_str()
                        .to_str()
                        .is_some_and(|s| s.ends_with(".subagents"))
                })
                .count()
        })
        .unwrap_or(0)
}

fn subagents_dir_for_session_file(session_file: &Path) -> Option<PathBuf> {
    let parent = session_file.parent()?;
    let stem = session_file.file_stem()?.to_str()?;
    Some(parent.join(format!("{stem}.subagents")))
}

fn normalize_path(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

fn fallback_session_id_from_path(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?.trim();
    if stem.is_empty() {
        return None;
    }
    // Native pi files are often named `<iso-timestamp>_<session-id>.jsonl`.
    let candidate = stem.rsplit_once('_').map(|(_, rhs)| rhs).unwrap_or(stem);
    if SessionId::is_valid(candidate) {
        Some(candidate.to_string())
    } else if SessionId::is_valid(stem) {
        Some(stem.to_string())
    } else {
        None
    }
}

fn parse_pi_jsonl_file(path: &Path) -> Result<Option<ParsedSessionFile>> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);

    let mut warnings = 0usize;
    let mut has_session_header = false;
    let mut raw_session_id: Option<String> = None;
    let mut cwd = String::new();
    let mut header_ts: Option<i64> = None;

    let mut session_name: Option<String> = None;
    let mut first_user_text: Option<String> = None;
    let mut lifecycle = SessionLifecycle::Archived;
    let mut archive_reason: Option<String> = None;
    let mut model_provider = String::new();
    let mut model_id = String::new();
    let mut thinking_level = "off".to_string();
    let mut has_explicit_thinking = false;

    let mut total_usage = TokenUsage::default();
    let mut total_cost_usd = 0.0_f64;

    let mut min_entry_ts: Option<i64> = None;
    let mut max_entry_ts: Option<i64> = None;

    let mut pending_blobs: Vec<PendingBlob> = Vec::new();
    let mut subagent_records: Vec<(String, SubagentRegistryEntry)> = Vec::new();
    let mut raw_lines_parsed = 0usize;

    // Track seen JSONL entry IDs to skip duplicate lines cleanly.
    let mut seen_ids: HashSet<String> = HashSet::new();
    // Map any original JSONL entry ID (persisted or skipped) to its nearest persisted EntryId.
    let mut resolved_ancestor: HashMap<String, Option<EntryId>> = HashMap::new();
    let mut last_resolved_head: Option<EntryId> = None;
    let mut last_persisted_id: Option<EntryId> = None;

    // Collect persisted entries first; fill session_id after reading header/fallback.
    struct DraftEntry {
        id: EntryId,
        seq: u64,
        parent_entry_id: Option<EntryId>,
        payload: EntryPayload,
        created_at: i64,
    }
    let mut draft_entries: Vec<DraftEntry> = Vec::new();

    let mut buf = Vec::new();
    loop {
        buf.clear();
        let read_bytes = reader.read_until(b'\n', &mut buf)?;
        if read_bytes == 0 {
            break;
        }
        let Ok(line_str) = std::str::from_utf8(&buf) else {
            warnings += 1;
            continue;
        };
        let trimmed = line_str.trim();
        if trimmed.is_empty() {
            continue;
        }

        let value: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                warnings += 1;
                continue;
            }
        };
        let Some(obj) = value.as_object() else {
            warnings += 1;
            continue;
        };

        let Some(entry_type) = obj.get("type").and_then(Value::as_str) else {
            warnings += 1;
            continue;
        };

        raw_lines_parsed += 1;

        if entry_type == "session" {
            has_session_header = true;
            if let Some(id) = non_empty_str(obj.get("id")) {
                raw_session_id = Some(id.to_string());
            }
            if let Some(c) = obj.get("cwd").and_then(Value::as_str) {
                cwd = c.to_string();
            }
            if let Some(ts) = parse_timestamp_value(obj.get("timestamp")) {
                header_ts = Some(ts);
            }
            continue;
        }

        let raw_id = non_empty_str(obj.get("id")).map(str::to_string);
        if let Some(ref id_str) = raw_id
            && !seen_ids.insert(id_str.clone())
        {
            warnings += 1;
            continue;
        }

        let raw_parent_id = non_empty_str(obj.get("parentId")).map(str::to_string);
        let parent_entry_id = match raw_parent_id.as_deref() {
            Some(pid) => match resolved_ancestor.get(pid) {
                Some(resolved) => resolved.clone(),
                None => {
                    // Dangling parentId (e.g. corrupt earlier line skipped).
                    warnings += 1;
                    None
                }
            },
            None => None,
        };

        let entry_ts = parse_timestamp_value(obj.get("timestamp"));
        if let Some(ts) = entry_ts {
            min_entry_ts = Some(min_entry_ts.map_or(ts, |m| m.min(ts)));
            max_entry_ts = Some(max_entry_ts.map_or(ts, |m| m.max(ts)));
        }

        let mut persisted_payload: Option<(EntryPayload, i64)> = None;

        match entry_type {
            "session_info" => {
                if let Some(name) = non_empty_str(obj.get("name")) {
                    session_name = Some(name.trim().to_string());
                }
            }
            "thinking_level_change" => {
                if let Some(level) = non_empty_str(obj.get("thinkingLevel")) {
                    thinking_level = level.to_string();
                    has_explicit_thinking = true;
                }
            }
            "model_change" => {
                let provider = obj
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let mid = obj
                    .get("modelId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let model_name = non_empty_str(obj.get("modelName")).map(str::to_string);

                let prev_provider = (!model_provider.is_empty()).then(|| model_provider.clone());
                let prev_model_id = (!model_id.is_empty()).then(|| model_id.clone());

                if !provider.is_empty() {
                    model_provider = provider.clone();
                }
                if !mid.is_empty() {
                    model_id = mid.clone();
                }

                let ts = entry_ts.or(header_ts).unwrap_or(0);
                persisted_payload = Some((
                    EntryPayload::ModelChange {
                        provider,
                        model_id: mid,
                        model_name,
                        previous_provider: prev_provider,
                        previous_model_id: prev_model_id,
                    },
                    ts,
                ));
            }
            "custom" => {
                let custom_type = obj.get("customType").and_then(Value::as_str).unwrap_or("");
                if custom_type == LIFECYCLE_CUSTOM_TYPE {
                    if let Some(data_obj) = obj.get("data").and_then(Value::as_object) {
                        match data_obj.get("state").and_then(Value::as_str) {
                            Some("active") => {
                                lifecycle = SessionLifecycle::Active;
                                archive_reason = None;
                            }
                            Some("archived") => {
                                lifecycle = SessionLifecycle::Archived;
                                archive_reason =
                                    non_empty_str(data_obj.get("reason")).map(|s| s.trim().to_string());
                            }
                            _ => {}
                        }
                    }
                } else if custom_type == SUBAGENT_REGISTRY_CUSTOM_TYPE
                    && let Some(data_obj) = obj.get("data").and_then(Value::as_object)
                    && let Some(child_id) = non_empty_str(data_obj.get("id"))
                {
                    let rec = SubagentRegistryEntry {
                        parent_session_id: SessionId::from(""), // populated once session_id finalized
                        ref_id: non_empty_str(data_obj.get("ref")).map(str::to_string),
                        name: non_empty_str(data_obj.get("name")).map(str::to_string),
                        subagent_type: non_empty_str(data_obj.get("type")).map(str::to_string),
                        cwd: non_empty_str(data_obj.get("cwd")).map(str::to_string),
                        model: non_empty_str(data_obj.get("model")).map(str::to_string),
                        thinking: non_empty_str(data_obj.get("thinking")).map(str::to_string),
                        session_file: non_empty_str(data_obj.get("sessionFile")).map(PathBuf::from),
                    };
                    subagent_records.push((child_id.to_string(), rec));
                }
            }
            "message" => {
                if let Some(msg) = obj.get("message").and_then(Value::as_object) {
                    let msg_ts = parse_timestamp_value(msg.get("timestamp"))
                        .or(entry_ts)
                        .or(header_ts)
                        .unwrap_or(0);
                    if msg_ts > 0 {
                        min_entry_ts = Some(min_entry_ts.map_or(msg_ts, |m| m.min(msg_ts)));
                        max_entry_ts = Some(max_entry_ts.map_or(msg_ts, |m| m.max(msg_ts)));
                    }

                    match msg.get("role").and_then(Value::as_str) {
                        Some("user") => {
                            let content = convert_content_blocks(
                                msg.get("content"),
                                &mut pending_blobs,
                                &mut warnings,
                            );
                            if first_user_text.is_none() {
                                let extracted = extract_first_text(&content);
                                if !extracted.is_empty() {
                                    first_user_text = Some(extracted);
                                }
                            }
                            persisted_payload =
                                Some((EntryPayload::User { content, source: None }, msg_ts));
                        }
                        Some("assistant") => {
                            let content = convert_assistant_blocks(
                                msg.get("content"),
                                &mut pending_blobs,
                                &mut warnings,
                            );
                            let provider = non_empty_str(msg.get("provider")).map(str::to_string);
                            let model = non_empty_str(msg.get("model")).map(str::to_string);

                            if let Some(ref p) = provider {
                                model_provider = p.clone();
                            }
                            if let Some(ref m) = model {
                                model_id = m.clone();
                            }

                            let stop_reason = msg
                                .get("stopReason")
                                .or_else(|| msg.get("stop_reason"))
                                .and_then(Value::as_str)
                                .and_then(map_stop_reason);

                            let error_message = msg
                                .get("errorMessage")
                                .or_else(|| msg.get("error_message"))
                                .and_then(Value::as_str)
                                .map(str::to_string);

                            let (entry_usage, entry_cost) = parse_usage(msg.get("usage"));
                            if let Some(ref u) = entry_usage {
                                total_usage.add_assign(u);
                            }
                            if let Some(cost) = entry_cost
                                && cost.is_finite()
                                && cost >= 0.0
                            {
                                total_cost_usd += cost;
                            }

                            persisted_payload = Some((
                                EntryPayload::Assistant {
                                    content,
                                    model,
                                    provider,
                                    stop_reason,
                                    error_message,
                                    usage: entry_usage,
                                },
                                msg_ts,
                            ));
                        }
                        Some("toolResult") => {
                            let tool_call_id = msg
                                .get("toolCallId")
                                .or_else(|| msg.get("tool_call_id"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let tool_name = msg
                                .get("toolName")
                                .or_else(|| msg.get("tool_name"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let content = convert_content_blocks(
                                msg.get("content"),
                                &mut pending_blobs,
                                &mut warnings,
                            );
                            let is_error = msg
                                .get("isError")
                                .or_else(|| msg.get("is_error"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let duration_ms = msg
                                .get("durationMs")
                                .or_else(|| msg.get("duration_ms"))
                                .and_then(Value::as_u64);
                            let details = msg.get("details").filter(|v| !v.is_null()).cloned();

                            persisted_payload = Some((
                                EntryPayload::ToolResult {
                                    tool_call_id,
                                    tool_name,
                                    content,
                                    is_error,
                                    duration_ms,
                                    details,
                                    full_output_blob: None,
                                },
                                msg_ts,
                            ));
                        }
                        Some("bashExecution") => {
                            let command = msg
                                .get("command")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let output = msg
                                .get("output")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let exit_code = msg.get("exitCode").and_then(Value::as_i64);
                            let cancelled = msg.get("cancelled").and_then(Value::as_bool);
                            let truncated = msg.get("truncated").and_then(Value::as_bool);

                            let mut text = format!("$ {command}");
                            if !output.is_empty() {
                                text.push('\n');
                                text.push_str(&output);
                            }
                            if let Some(code) = exit_code
                                && code != 0
                            {
                                text.push_str(&format!("\n[exit code: {code}]"));
                            }
                            if cancelled == Some(true) {
                                text.push_str("\n[cancelled]");
                            }

                            let mut details_map = Map::new();
                            details_map.insert("command".to_string(), Value::String(command));
                            details_map.insert("output".to_string(), Value::String(output));
                            if let Some(code) = exit_code {
                                details_map
                                    .insert("exitCode".to_string(), Value::Number(code.into()));
                            }
                            if let Some(c) = cancelled {
                                details_map.insert("cancelled".to_string(), Value::Bool(c));
                            }
                            if let Some(t) = truncated {
                                details_map.insert("truncated".to_string(), Value::Bool(t));
                            }

                            persisted_payload = Some((
                                EntryPayload::Custom {
                                    custom_type: "bash_execution".to_string(),
                                    content: vec![ContentBlock::Text { text }],
                                    display: true,
                                    details: Some(Value::Object(details_map)),
                                },
                                msg_ts,
                            ));
                        }
                        Some("system") => {
                            let content = extract_raw_text(msg.get("content"));
                            persisted_payload = Some((
                                EntryPayload::SystemUpdate {
                                    section: "system".to_string(),
                                    content,
                                },
                                msg_ts,
                            ));
                        }
                        _ => {
                            warnings += 1;
                        }
                    }
                } else {
                    warnings += 1;
                }
            }
            "compaction" => {
                let summary = obj
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tokens_before = obj
                    .get("tokensBefore")
                    .or_else(|| obj.get("tokens_before"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let kept_from_entry_id = obj
                    .get("firstKeptEntryId")
                    .or_else(|| obj.get("keptFromEntryId"))
                    .or_else(|| obj.get("kept_from_entry_id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|raw_kept| {
                        resolved_ancestor
                            .get(raw_kept)
                            .and_then(Clone::clone)
                            .unwrap_or_else(|| EntryId::from(raw_kept.to_string()))
                    });
                let ts = entry_ts.or(header_ts).unwrap_or(0);
                persisted_payload = Some((
                    EntryPayload::Compaction {
                        summary,
                        tokens_before,
                        kept_from_entry_id,
                    },
                    ts,
                ));
            }
            "branch_summary" => {
                let summary = obj
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ts = entry_ts.or(header_ts).unwrap_or(0);
                persisted_payload = Some((EntryPayload::BranchSummary { summary }, ts));
            }
            "custom_message" => {
                let custom_type = obj
                    .get("customType")
                    .and_then(Value::as_str)
                    .unwrap_or("custom")
                    .to_string();
                let content = convert_content_blocks(
                    obj.get("content"),
                    &mut pending_blobs,
                    &mut warnings,
                );
                let display = obj.get("display").and_then(Value::as_bool).unwrap_or(true);
                let details = obj.get("details").filter(|v| !v.is_null()).cloned();
                let ts = entry_ts.or(header_ts).unwrap_or(0);
                persisted_payload = Some((
                    EntryPayload::Custom {
                        custom_type,
                        content,
                        display,
                        details,
                    },
                    ts,
                ));
            }
            _ => {
                // Non-persisted metadata/unknown entry type (e.g. label, context_edit):
                // skip persistence while preserving DAG ancestor rewiring below.
            }
        }

        if let Some((payload, created_at)) = persisted_payload {
            let entry_id = match raw_id {
                Some(ref id_str) => EntryId::from(id_str.clone()),
                None => EntryId::new(),
            };
            let seq = (draft_entries.len() as u64) + 1;
            draft_entries.push(DraftEntry {
                id: entry_id.clone(),
                seq,
                parent_entry_id,
                payload,
                created_at,
            });
            if let Some(id_str) = raw_id {
                resolved_ancestor.insert(id_str, Some(entry_id.clone()));
            }
            last_persisted_id = Some(entry_id.clone());
            last_resolved_head = Some(entry_id);
        } else {
            if let Some(id_str) = raw_id {
                resolved_ancestor.insert(id_str, parent_entry_id.clone());
            }
            if parent_entry_id.is_some() {
                last_resolved_head = parent_entry_id;
            }
        }
    }

    if !has_session_header && raw_lines_parsed == 0 {
        return Ok(None);
    }

    let session_id_str = raw_session_id
        .or_else(|| fallback_session_id_from_path(path))
        .unwrap_or_else(|| SessionId::new().0);
    let session_id = SessionId::from(session_id_str);

    for (_, rec) in &mut subagent_records {
        rec.parent_session_id = session_id.clone();
    }

    let mtime = file_mtime_ms(path).unwrap_or(0);
    let created_at = header_ts.or(min_entry_ts).unwrap_or(mtime);
    let updated_at = max_entry_ts
        .map(|ts| ts.max(created_at))
        .unwrap_or(created_at);

    let entries: Vec<Entry> = draft_entries
        .into_iter()
        .map(|d| Entry {
            id: d.id,
            session_id: session_id.clone(),
            seq: d.seq,
            parent_entry_id: d.parent_entry_id,
            msg_id: None,
            payload: d.payload,
            created_at: if d.created_at > 0 {
                d.created_at
            } else {
                created_at
            },
        })
        .collect();

    let last_seq = entries.len() as u64;
    let head_entry_id = last_resolved_head.or(last_persisted_id);

    let title = session_name
        .filter(|s| !s.is_empty())
        .or_else(|| first_user_text.map(|t| truncate_cell(&t, TITLE_MAX_CHARS)))
        .unwrap_or_default();

    if model_provider.is_empty() {
        model_provider = "unknown".to_string();
    }
    if model_id.is_empty() {
        model_id = "unknown".to_string();
    }

    let data = ImportSessionData {
        id: session_id,
        node_id: NodeId::local(),
        parent_session_id: None,
        parent_node_id: None,
        subagent_ref: None,
        subagent_name: None,
        subagent_type: None,
        cwd,
        scope_id: None,
        title,
        lifecycle,
        archive_reason,
        model_provider,
        model_id,
        thinking_level,
        head_entry_id,
        last_seq,
        last_seen_seq: last_seq,
        usage: total_usage,
        cost_usd: total_cost_usd,
        created_at,
        updated_at,
        entries,
    };

    Ok(Some(ParsedSessionFile {
        data,
        pending_blobs,
        subagents: subagent_records,
        warnings,
        has_explicit_thinking,
    }))
}

fn namespace_session_entry_ids(mut data: ImportSessionData) -> ImportSessionData {
    let prefix = data.id.as_str().to_string();
    let mut id_map: HashMap<String, EntryId> = HashMap::with_capacity(data.entries.len());
    for entry in &data.entries {
        id_map.insert(
            entry.id.0.clone(),
            EntryId::from(format!("{prefix}:{}", entry.id.0)),
        );
    }

    for entry in &mut data.entries {
        if let Some(new_id) = id_map.get(entry.id.as_str()) {
            entry.id = new_id.clone();
        }
        if let Some(ref pid) = entry.parent_entry_id
            && let Some(new_pid) = id_map.get(pid.as_str())
        {
            entry.parent_entry_id = Some(new_pid.clone());
        }
        if let EntryPayload::Compaction {
            kept_from_entry_id: Some(ref mut kept),
            ..
        } = entry.payload
            && let Some(new_kept) = id_map.get(kept.as_str())
        {
            *kept = new_kept.clone();
        }
    }

    if let Some(ref head) = data.head_entry_id
        && let Some(new_head) = id_map.get(head.as_str())
    {
        data.head_entry_id = Some(new_head.clone());
    }

    data
}

fn convert_content_blocks(
    value: Option<&Value>,
    pending_blobs: &mut Vec<PendingBlob>,
    warnings: &mut usize,
) -> Vec<ContentBlock> {
    let Some(val) = value else {
        return Vec::new();
    };
    if let Some(s) = val.as_str() {
        return vec![ContentBlock::Text {
            text: s.to_string(),
        }];
    }
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = obj.get("text").and_then(Value::as_str) {
                    out.push(ContentBlock::Text {
                        text: text.to_string(),
                    });
                }
            }
            Some("image") => {
                out.push(convert_image_block(obj, pending_blobs, warnings));
            }
            _ => {}
        }
    }
    out
}

fn convert_assistant_blocks(
    value: Option<&Value>,
    pending_blobs: &mut Vec<PendingBlob>,
    warnings: &mut usize,
) -> Vec<ContentBlock> {
    let Some(val) = value else {
        return Vec::new();
    };
    if let Some(s) = val.as_str() {
        return vec![ContentBlock::Text {
            text: s.to_string(),
        }];
    }
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = obj.get("text").and_then(Value::as_str) {
                    out.push(ContentBlock::Text {
                        text: text.to_string(),
                    });
                }
            }
            Some("thinking") => {
                let thinking = obj
                    .get("thinking")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let signature = obj
                    .get("thinkingSignature")
                    .or_else(|| obj.get("signature"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let redacted = obj
                    .get("redacted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let duration_ms = obj
                    .get("durationMs")
                    .or_else(|| obj.get("duration_ms"))
                    .and_then(Value::as_u64);
                out.push(ContentBlock::Thinking {
                    thinking,
                    signature,
                    redacted,
                    duration_ms,
                });
            }
            Some("redactedThinking") | Some("redacted_thinking") => {
                let thinking = obj
                    .get("thinking")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let signature = obj
                    .get("data")
                    .or_else(|| obj.get("thinkingSignature"))
                    .or_else(|| obj.get("signature"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let duration_ms = obj
                    .get("durationMs")
                    .or_else(|| obj.get("duration_ms"))
                    .and_then(Value::as_u64);
                out.push(ContentBlock::Thinking {
                    thinking,
                    signature,
                    redacted: true,
                    duration_ms,
                });
            }
            Some("toolCall") | Some("tool_call") => {
                let id = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let arguments = match obj.get("arguments") {
                    Some(Value::String(raw)) => {
                        serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({ "raw": raw }))
                    }
                    Some(v) if !v.is_null() => v.clone(),
                    _ => json!({}),
                };
                out.push(ContentBlock::ToolCall {
                    id,
                    name,
                    arguments,
                });
            }
            Some("image") => {
                out.push(convert_image_block(obj, pending_blobs, warnings));
            }
            _ => {}
        }
    }
    out
}

fn convert_image_block(
    obj: &Map<String, Value>,
    pending_blobs: &mut Vec<PendingBlob>,
    warnings: &mut usize,
) -> ContentBlock {
    let mut mime_type = obj
        .get("mimeType")
        .or_else(|| obj.get("mime_type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let existing_url = non_empty_str(obj.get("url")).map(str::to_string);
    let existing_hash = obj
        .get("blobHash")
        .or_else(|| obj.get("blob_hash"))
        .and_then(Value::as_str)
        .filter(|s| BlobHash::is_valid(s))
        .map(|s| BlobHash(s.to_ascii_lowercase()));

    if let Some(raw_data) = non_empty_str(obj.get("data")) {
        let (uri_mime, b64_payload) = strip_data_uri_prefix(raw_data);
        if mime_type.is_empty() {
            mime_type = uri_mime
                .map(str::to_string)
                .unwrap_or_else(|| "application/octet-stream".to_string());
        }
        match decode_base64(b64_payload) {
            Ok(bytes) => {
                let hash = DoorStore::hash_blob(&bytes);
                let url = format!("/api/blobs/{}", hash.as_str());
                pending_blobs.push(PendingBlob {
                    hash: hash.clone(),
                    bytes,
                    mime_type: mime_type.clone(),
                });
                return ContentBlock::Image {
                    data: None,
                    mime_type,
                    blob_hash: Some(hash),
                    url: Some(url),
                };
            }
            Err(_) => {
                *warnings += 1;
                return ContentBlock::Image {
                    data: Some(raw_data.to_string()),
                    mime_type,
                    blob_hash: None,
                    url: existing_url,
                };
            }
        }
    }

    if mime_type.is_empty() {
        mime_type = "application/octet-stream".to_string();
    }
    let url = existing_url.or_else(|| {
        existing_hash
            .as_ref()
            .map(|h| format!("/api/blobs/{}", h.as_str()))
    });
    ContentBlock::Image {
        data: None,
        mime_type,
        blob_hash: existing_hash,
        url,
    }
}

fn strip_data_uri_prefix(raw: &str) -> (Option<&str>, &str) {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((meta, payload)) = rest.split_once(',')
    {
        let mime = meta.split(';').next().map(str::trim).filter(|s| !s.is_empty());
        return (mime, payload);
    }
    (None, trimmed)
}

fn map_stop_reason(raw: &str) -> Option<StopReason> {
    match raw {
        "stop" | "end_turn" | "endTurn" => Some(StopReason::EndTurn),
        "toolUse" | "tool_use" => Some(StopReason::ToolUse),
        "length" | "max_tokens" | "maxTokens" => Some(StopReason::MaxTokens),
        "stop_sequence" | "stopSequence" => Some(StopReason::StopSequence),
        "aborted" => Some(StopReason::Aborted),
        "error" => Some(StopReason::Error),
        _ => None,
    }
}

fn parse_usage(val: Option<&Value>) -> (Option<TokenUsage>, Option<f64>) {
    let Some(obj) = val.and_then(Value::as_object) else {
        return (None, None);
    };

    let input = obj.get("input").and_then(Value::as_u64).unwrap_or(0);
    let output = obj.get("output").and_then(Value::as_u64).unwrap_or(0);
    let cache_read = obj
        .get("cacheRead")
        .or_else(|| obj.get("cache_read"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = obj
        .get("cacheWrite")
        .or_else(|| obj.get("cache_write"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let cost = match obj.get("cost") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::Object(cost_obj)) => cost_obj.get("total").and_then(Value::as_f64).or_else(|| {
            let sum = ["input", "output", "cacheRead", "cacheWrite"]
                .iter()
                .filter_map(|k| cost_obj.get(*k).and_then(Value::as_f64))
                .sum::<f64>();
            (sum > 0.0).then_some(sum)
        }),
        _ => None,
    };

    let usage = TokenUsage {
        input,
        output,
        cache_read,
        cache_write,
    };
    (Some(usage), cost)
}

fn parse_timestamp_value(val: Option<&Value>) -> Option<i64> {
    match val? {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64)),
        Value::String(s) => parse_rfc3339_ms(s),
        _ => None,
    }
}

fn extract_first_text(blocks: &[ContentBlock]) -> String {
    let parts: Vec<&str> = blocks
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } if !text.trim().is_empty() => Some(text.trim()),
            _ => None,
        })
        .collect();
    parts.join(" ")
}

fn extract_raw_text(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    let Some(arr) = v.as_array() else {
        return String::new();
    };
    arr.iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            if obj.get("type").and_then(Value::as_str) == Some("text") {
                obj.get("text").and_then(Value::as_str)
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn split_model_spec(spec: &str) -> (String, String) {
    let trimmed = spec.trim();
    if let Some((provider, model_id)) = trimmed.split_once('/') {
        (provider.trim().to_string(), model_id.trim().to_string())
    } else {
        (String::new(), trimmed.to_string())
    }
}

fn non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str).filter(|s| !s.trim().is_empty())
}

/// Decodes standard or URL-safe Base64 (ignoring ASCII whitespace, tolerant of omitted `=` padding).
pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, ()> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    let mut saw_pad = false;
    let mut pad_count = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            saw_pad = true;
            pad_count += 1;
            continue;
        }
        if saw_pad {
            return Err(());
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err(()),
        };
        vals.push(v);
    }

    if vals.is_empty() || pad_count > 2 {
        return Err(());
    }
    let rem = vals.len() % 4;
    if rem == 1 {
        return Err(());
    }
    if pad_count > 0 && !(vals.len() + pad_count).is_multiple_of(4) {
        return Err(());
    }

    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= vals.len() {
        let n = ((vals[i] as u32) << 18)
            | ((vals[i + 1] as u32) << 12)
            | ((vals[i + 2] as u32) << 6)
            | (vals[i + 3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }

    match rem {
        0 => {}
        2 => {
            let n = ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let n = ((vals[i] as u32) << 18)
                | ((vals[i + 1] as u32) << 12)
                | ((vals[i + 2] as u32) << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => unreachable!(),
    }

    Ok(out)
}
