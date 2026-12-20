use crate::cli::SessionsArgs;
use crate::commands::{format_table, format_utc_millis, truncate_cell};
use anyhow::{Context, Result};
use door_proto::{DoorPaths, SessionId, SessionLifecycle};
use door_store::{DoorStore, StoredSession};
use std::collections::HashMap;

pub fn run(paths: &DoorPaths, args: SessionsArgs) -> Result<()> {
    let store = DoorStore::open(paths.db_path(), paths.blobs_dir())
        .with_context(|| format!("failed to open store at {}", paths.db_path().display()))?;

    let output = if let Some(query) = args.search.as_deref() {
        render_sessions_search(&store, query, args.archived, args.limit)?
    } else {
        render_sessions_list(&store, args.archived)?
    };
    print!("{output}");
    Ok(())
}

pub fn render_sessions_list(store: &DoorStore, include_archived: bool) -> Result<String> {
    let mut sessions: Vec<StoredSession> = store
        .list_sessions()?
        .into_iter()
        .filter(|s| s.parent_session_id.is_none())
        .filter(|s| include_archived || s.lifecycle == SessionLifecycle::Active)
        .collect();

    sessions.sort_by_key(|a| std::cmp::Reverse(a.updated_at));

    if sessions.is_empty() {
        return Ok("No sessions found.\n".to_string());
    }

    let rows: Vec<Vec<String>> = sessions
        .into_iter()
        .map(|s| {
            let title = if s.title.trim().is_empty() {
                "(untitled)".to_string()
            } else {
                truncate_cell(&s.title, 48)
            };
            let model = truncate_cell(&format!("{}/{}", s.model_provider, s.model_id), 36);
            let cwd = truncate_cell(&s.cwd, 36);
            vec![
                s.id.to_string(),
                s.lifecycle.as_str().to_string(),
                format_utc_millis(s.updated_at),
                model,
                cwd,
                title,
            ]
        })
        .collect();

    Ok(format_table(
        &["ID", "STATE", "UPDATED", "MODEL", "CWD", "TITLE"],
        &rows,
    ))
}

pub fn render_sessions_search(
    store: &DoorStore,
    query: &str,
    include_archived: bool,
    limit: usize,
) -> Result<String> {
    let entries = store.search_entries(query, limit)?;
    let sessions_by_id: HashMap<SessionId, StoredSession> = store
        .list_sessions()?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();

    let mut rows = Vec::new();
    for entry in entries {
        let session = sessions_by_id.get(&entry.session_id);
        if !include_archived
            && let Some(s) = session
            && s.lifecycle != SessionLifecycle::Active
        {
            continue;
        }
        let title = session
            .map(|s| {
                if s.title.trim().is_empty() {
                    "(untitled)".to_string()
                } else {
                    truncate_cell(&s.title, 30)
                }
            })
            .unwrap_or_else(|| "-".to_string());
        let snippet = truncate_cell(&entry.payload.searchable_text(), 72);
        rows.push(vec![
            entry.session_id.to_string(),
            entry.seq.to_string(),
            entry.payload.kind().as_str().to_string(),
            title,
            snippet,
        ]);
    }

    if rows.is_empty() {
        return Ok(format!("No matches found for query: {query}\n"));
    }

    Ok(format_table(
        &["SESSION", "SEQ", "KIND", "TITLE", "SNIPPET"],
        &rows,
    ))
}
