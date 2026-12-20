use crate::{expand_home, home_dir, resolve_scope};
use door_proto::{
    DoorError, DoorResult, FolderEntry, FolderListing, FolderSearchResponse, ScopesConfig,
};
use ignore::WalkBuilder;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const MAX_FOLDER_LIST_ENTRIES: usize = 300;
const MAX_FOLDER_SEARCH_RESULTS: usize = 50;
const MAX_FOLDER_SEARCH_DEPTH: usize = 4;

fn build_folder_entry(path: &Path, scopes: &ScopesConfig) -> FolderEntry {
    let path_str = path.display().to_string();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| path_str.clone());
    let is_git = path.join(".git").exists();
    let scope_label = resolve_scope(scopes, &path_str).map(|s| s.label.clone());

    FolderEntry {
        name,
        path: path_str,
        is_git: if is_git { Some(true) } else { None },
        scope_label,
    }
}

/// Lists immediate subdirectories of `path` (defaulting to `$HOME`) with ancestor breadcrumbs.
/// If `path` does not exist verbatim as a directory (and does not end with `/`), falls back to
/// listing matching subdirectories of its parent directory filtered by the trailing basename prefix.
pub async fn list_folders(path: Option<&str>, scopes: &ScopesConfig) -> DoorResult<FolderListing> {
    let raw = path.map(str::trim).filter(|p| !p.is_empty());
    let ends_with_sep = raw.is_some_and(|p| p.ends_with('/'));
    let target = match raw {
        Some(p) => expand_home(p),
        None => home_dir().unwrap_or_else(|| PathBuf::from("/")),
    };
    let scopes_clone = scopes.clone();

    tokio::task::spawn_blocking(move || list_folders_sync(&target, ends_with_sep, &scopes_clone))
        .await
        .map_err(|e| DoorError::Internal(format!("list_folders join error: {e}")))?
}

fn list_folders_sync(
    target: &Path,
    ends_with_sep: bool,
    scopes: &ScopesConfig,
) -> DoorResult<FolderListing> {
    let (dir_to_list, prefix_filter) = match std::fs::canonicalize(target) {
        Ok(canonical) => {
            if !canonical.is_dir() {
                return Err(DoorError::InvalidArgument(format!(
                    "Not a directory: {}",
                    canonical.display()
                )));
            }
            (canonical, None)
        }
        Err(orig_err) => {
            if ends_with_sep {
                return Err(DoorError::NotFound(format!(
                    "{}: {orig_err}",
                    target.display()
                )));
            }
            let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) else {
                return Err(DoorError::NotFound(format!(
                    "{}: {orig_err}",
                    target.display()
                )));
            };
            let Some(file_name) = target.file_name() else {
                return Err(DoorError::NotFound(format!(
                    "{}: {orig_err}",
                    target.display()
                )));
            };
            let Ok(canon_parent) = std::fs::canonicalize(parent) else {
                return Err(DoorError::NotFound(format!(
                    "{}: {orig_err}",
                    target.display()
                )));
            };
            if !canon_parent.is_dir() {
                return Err(DoorError::NotFound(format!(
                    "{}: {orig_err}",
                    target.display()
                )));
            }
            let prefix = file_name.to_string_lossy().to_lowercase();
            (canon_parent, Some(prefix))
        }
    };

    let mut ancestors: Vec<FolderEntry> = dir_to_list
        .ancestors()
        .map(|a| build_folder_entry(a, scopes))
        .collect();
    ancestors.reverse();

    let include_hidden = prefix_filter
        .as_deref()
        .is_some_and(|p| p.starts_with('.'));

    let mut directories: Vec<FolderEntry> = Vec::new();
    let read_dir = std::fs::read_dir(&dir_to_list)?;
    for item in read_dir {
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        if let Some(prefix) = &prefix_filter
            && !name.to_lowercase().starts_with(prefix)
        {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            directories.push(build_folder_entry(&path, scopes));
        }
    }

    directories.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });

    let truncated = directories.len() > MAX_FOLDER_LIST_ENTRIES;
    if truncated {
        directories.truncate(MAX_FOLDER_LIST_ENTRIES);
    }

    Ok(FolderListing {
        path: dir_to_list.display().to_string(),
        ancestors,
        directories,
        truncated,
    })
}

/// Searches directories beneath configured scope roots (or `$HOME` if no scopes configured).
pub async fn search_folders(
    query: &str,
    scopes: &ScopesConfig,
) -> DoorResult<FolderSearchResponse> {
    let query_owned = query.trim().to_string();
    let scopes_clone = scopes.clone();

    tokio::task::spawn_blocking(move || search_folders_sync(&query_owned, &scopes_clone))
        .await
        .map_err(|e| DoorError::Internal(format!("search_folders join error: {e}")))?
}

fn search_folders_sync(query: &str, scopes: &ScopesConfig) -> DoorResult<FolderSearchResponse> {
    let q_lower = query.to_ascii_lowercase();
    let mut roots: Vec<PathBuf> = Vec::new();
    for scope in &scopes.scopes {
        for raw_root in &scope.roots {
            let trimmed = raw_root.trim();
            if trimmed.is_empty() {
                continue;
            }
            let p = expand_home(trimmed);
            if p.is_dir() {
                roots.push(std::fs::canonicalize(&p).unwrap_or(p));
            }
        }
    }
    if roots.is_empty()
        && let Some(home) = home_dir().filter(|p| p.is_dir())
    {
        roots.push(std::fs::canonicalize(&home).unwrap_or(home));
    }

    let mut seen = HashSet::new();
    let mut matches: Vec<(u8, FolderEntry)> = Vec::new();
    let mut truncated = false;

    for root in roots {
        let walker = WalkBuilder::new(&root)
            .max_depth(Some(MAX_FOLDER_SEARCH_DEPTH))
            .hidden(false)
            .git_ignore(true)
            .filter_entry(|entry| {
                let name = entry.file_name().to_string_lossy();
                name != ".git" && name != "node_modules" && name != "target"
            })
            .build();

        for result in walker {
            let Ok(entry) = result else { continue };
            if !entry.file_type().is_some_and(|ft| ft.is_dir()) {
                continue;
            }
            let path = entry.path();
            if !seen.insert(path.to_path_buf()) {
                continue;
            }

            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let path_str = path.display().to_string();
            let name_lower = name.to_ascii_lowercase();
            let path_lower = path_str.to_ascii_lowercase();

            let score = if q_lower.is_empty() {
                3u8
            } else if name_lower == q_lower {
                0
            } else if name_lower.starts_with(&q_lower) {
                1
            } else if name_lower.contains(&q_lower) {
                2
            } else if path_lower.contains(&q_lower) {
                3
            } else {
                continue;
            };

            matches.push((score, build_folder_entry(path, scopes)));
            if matches.len() >= MAX_FOLDER_SEARCH_RESULTS * 4 {
                truncated = true;
                break;
            }
        }
        if truncated {
            break;
        }
    }

    matches.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.path.len().cmp(&b.1.path.len()))
            .then_with(|| a.1.path.cmp(&b.1.path))
    });

    if matches.len() > MAX_FOLDER_SEARCH_RESULTS {
        matches.truncate(MAX_FOLDER_SEARCH_RESULTS);
        truncated = true;
    }

    Ok(FolderSearchResponse {
        query: query.to_string(),
        directories: matches.into_iter().map(|(_, d)| d).collect(),
        truncated,
    })
}
