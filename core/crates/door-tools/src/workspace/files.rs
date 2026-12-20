use crate::{assert_not_credential_file, expand_home, normalize_lexical, trim_incomplete_utf8};
use door_proto::{
    DoorError, DoorResult, FileContentResponse, FileSearchResponse, FileSearchResult,
    FileTreeEntry, FileTreeResponse, FileWatchEvent, RawFileData, MAX_FILE_PREVIEW_BYTES,
    MAX_TREE_ENTRIES,
};
use ignore::WalkBuilder;
use notify::{EventKind, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;

const MAX_SEARCH_RESULTS: usize = 200;
pub const MAX_RAW_FILE_BYTES: u64 = 32 * 1024 * 1024;

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn percent_decode_utf8(input: &str) -> DoorResult<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(DoorError::InvalidArgument("Invalid file URL.".to_string()));
            }
            let hi = hex_val(bytes[i + 1])
                .ok_or_else(|| DoorError::InvalidArgument("Invalid file URL.".to_string()))?;
            let lo = hex_val(bytes[i + 2])
                .ok_or_else(|| DoorError::InvalidArgument("Invalid file URL.".to_string()))?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out)
        .map_err(|_| DoorError::InvalidArgument("Invalid file URL.".to_string()))?;
    if has_control_chars(&decoded) {
        return Err(DoorError::InvalidArgument("Invalid file URL.".to_string()));
    }
    Ok(decoded)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_file_url(raw: &str) -> DoorResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.len() < 7 || !trimmed[..7].eq_ignore_ascii_case("file://") {
        return Err(DoorError::InvalidArgument("Invalid file URL.".to_string()));
    }
    let rest = &trimmed[7..];
    let (authority, path_and_more) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if !authority.is_empty() && !authority.eq_ignore_ascii_case("localhost") {
        return Err(DoorError::InvalidArgument(
            "Remote file URLs are not supported.".to_string(),
        ));
    }
    let no_frag = path_and_more
        .split_once('#')
        .map(|(p, _)| p)
        .unwrap_or(path_and_more);
    let path_part = no_frag
        .split_once('?')
        .map(|(p, _)| p)
        .unwrap_or(no_frag);

    if path_part.is_empty() {
        return Err(DoorError::InvalidArgument("Invalid file URL.".to_string()));
    }

    let decoded = percent_decode_utf8(path_part)?;
    let path = PathBuf::from(decoded);
    if !path.is_absolute() {
        return Err(DoorError::InvalidArgument("Invalid file URL.".to_string()));
    }
    Ok(normalize_lexical(&path))
}

/// Resolves a user-supplied workspace file path matching `web/files.ts:resolveUserFilePath`.
/// Supports `file://` URLs (local/localhost only with percent decoding), `~/` expansion,
/// explicit absolute paths, and relative paths constrained inside `base_dir`.
pub fn resolve_workspace_path(raw: &str, base_dir: Option<&str>) -> DoorResult<PathBuf> {
    if raw.trim().is_empty() || has_control_chars(raw) {
        return Err(DoorError::InvalidArgument("Invalid file path.".to_string()));
    }

    let candidate_trimmed = raw.trim_start();
    let candidate = if candidate_trimmed.len() >= 5
        && candidate_trimmed[..5].eq_ignore_ascii_case("file:")
    {
        parse_file_url(candidate_trimmed)?
    } else {
        expand_home(raw.trim())
    };

    if candidate.is_absolute() {
        return Ok(normalize_lexical(&candidate));
    }

    let base_raw = base_dir
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .ok_or_else(|| {
            DoorError::InvalidArgument("Relative path requires a base directory.".to_string())
        })?;
    let expanded_base = expand_home(base_raw);
    if !expanded_base.is_absolute() {
        return Err(DoorError::InvalidArgument(
            "Base directory must be absolute.".to_string(),
        ));
    }

    let norm_base = normalize_lexical(&expanded_base);
    let norm_target = normalize_lexical(&norm_base.join(&candidate));

    // Reject relative `..` escape outside base_dir.
    if !norm_target.starts_with(&norm_base) {
        return Err(DoorError::PermissionDenied(
            "relative path escapes base directory".to_string(),
        ));
    }

    // Also guard against symlinks escaping base_dir when both paths resolve.
    if let (Ok(canon_base), Ok(canon_target)) = (
        std::fs::canonicalize(&norm_base),
        std::fs::canonicalize(&norm_target),
    ) && !canon_target.starts_with(&canon_base)
    {
        return Err(DoorError::PermissionDenied(
            "relative path escapes base directory".to_string(),
        ));
    }

    Ok(norm_target)
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mime_from_ext(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "ts" | "tsx" | "mts" | "cts" => "text/plain; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "txt" | "log" | "rs" | "py" | "go" | "toml" | "yaml" | "yml" | "sh" => {
            "text/plain; charset=utf-8"
        }
        "xml" => "application/xml",
        "zip" => "application/zip",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn is_raster_image_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif")
    )
}

fn is_svg_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("svg"))
}

/// Lists immediate entries of `dir`, directories first then files, capped at `MAX_TREE_ENTRIES`.
pub async fn list_file_tree(dir: &str, include_hidden: bool) -> DoorResult<FileTreeResponse> {
    let target = expand_home(dir.trim());
    let target_clone = target.clone();
    tokio::task::spawn_blocking(move || list_file_tree_sync(&target_clone, include_hidden))
        .await
        .map_err(|e| DoorError::Internal(format!("list_file_tree join error: {e}")))?
}

fn list_file_tree_sync(dir: &Path, include_hidden: bool) -> DoorResult<FileTreeResponse> {
    let canonical = std::fs::canonicalize(dir)
        .map_err(|e| DoorError::NotFound(format!("{}: {e}", dir.display())))?;
    if !canonical.is_dir() {
        return Err(DoorError::InvalidArgument(format!(
            "Not a directory: {}",
            canonical.display()
        )));
    }

    let read_dir = std::fs::read_dir(&canonical)?;
    let mut entries: Vec<FileTreeEntry> = Vec::new();

    for item in read_dir {
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(sym_meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let is_symlink = sym_meta.file_type().is_symlink();
        let (kind, broken) = if is_symlink {
            match std::fs::metadata(&path) {
                Ok(target_meta) => {
                    let k = if target_meta.is_dir() { "dir" } else { "file" };
                    (k, None)
                }
                Err(_) => ("file", Some(true)),
            }
        } else if sym_meta.is_dir() {
            ("dir", None)
        } else {
            ("file", None)
        };

        entries.push(FileTreeEntry {
            name,
            path: path.display().to_string(),
            kind: kind.to_string(),
            is_symlink: if is_symlink { Some(true) } else { None },
            broken,
        });
    }

    entries.sort_by(|a, b| {
        let a_dir = a.kind == "dir";
        let b_dir = b.kind == "dir";
        b_dir
            .cmp(&a_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let total_count = entries.len();
    let truncated = total_count > MAX_TREE_ENTRIES;
    if truncated {
        entries.truncate(MAX_TREE_ENTRIES);
    }

    Ok(FileTreeResponse {
        path: canonical.display().to_string(),
        entries,
        truncated,
        total_count,
    })
}

/// Searches workspace files under `root` respecting `.gitignore`, hiding dotfiles by default.
pub async fn search_workspace_files(root: &str, query: &str) -> DoorResult<FileSearchResponse> {
    search_workspace_files_with_options(root, query, false).await
}

/// Searches workspace files under `root` respecting `.gitignore` with optional hidden-file inclusion.
pub async fn search_workspace_files_with_options(
    root: &str,
    query: &str,
    include_hidden: bool,
) -> DoorResult<FileSearchResponse> {
    let root_path = expand_home(root.trim());
    let query_owned = query.trim().to_string();
    tokio::task::spawn_blocking(move || {
        search_workspace_files_sync(&root_path, &query_owned, include_hidden)
    })
    .await
    .map_err(|e| DoorError::Internal(format!("search_workspace_files join error: {e}")))?
}

fn search_workspace_files_sync(
    root: &Path,
    query: &str,
    include_hidden: bool,
) -> DoorResult<FileSearchResponse> {
    let canonical = std::fs::canonicalize(root)
        .map_err(|e| DoorError::NotFound(format!("{}: {e}", root.display())))?;
    let q_lower = query.to_ascii_lowercase();

    let mut scored: Vec<(u8, FileSearchResult)> = Vec::new();
    let mut truncated = false;
    let scan_cap = MAX_TREE_ENTRIES.saturating_mul(20);
    let mut scanned = 0usize;

    let walker = WalkBuilder::new(&canonical)
        .hidden(!include_hidden)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            entry
                .file_name()
                .to_str()
                .is_none_or(|n| n != ".git" && n != "node_modules")
        })
        .build();

    for result in walker {
        let Ok(entry) = result else { continue };
        if entry.depth() == 0 {
            continue;
        }
        scanned += 1;
        if scanned > scan_cap {
            truncated = true;
            break;
        }

        let path = entry.path();
        let Ok(rel) = path.strip_prefix(&canonical) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let name = entry.file_name().to_string_lossy().into_owned();
        let name_lower = name.to_ascii_lowercase();
        let rel_lower = rel_str.to_ascii_lowercase();

        let score = if q_lower.is_empty() {
            3u8
        } else if name_lower == q_lower {
            0
        } else if name_lower.starts_with(&q_lower) {
            1
        } else if name_lower.contains(&q_lower) {
            2
        } else if rel_lower.contains(&q_lower) {
            3
        } else {
            continue;
        };

        let is_dir = entry.file_type().is_some_and(|ft| ft.is_dir());
        scored.push((
            score,
            FileSearchResult {
                name,
                path: path.display().to_string(),
                relative_path: rel_str,
                kind: if is_dir { "dir" } else { "file" }.to_string(),
            },
        ));

        if q_lower.is_empty() && scored.len() >= MAX_SEARCH_RESULTS {
            truncated = true;
            break;
        }
    }

    scored.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.relative_path.len().cmp(&b.1.relative_path.len()))
            .then_with(|| a.1.relative_path.cmp(&b.1.relative_path))
    });

    if scored.len() > MAX_SEARCH_RESULTS {
        scored.truncate(MAX_SEARCH_RESULTS);
        truncated = true;
    }

    Ok(FileSearchResponse {
        root: canonical.display().to_string(),
        query: query.to_string(),
        results: scored.into_iter().map(|(_, r)| r).collect(),
        truncated,
    })
}

/// Reads a bounded preview of a file or directory for the workspace viewer.
pub async fn read_file_preview(
    path: &str,
    base_dir: Option<&str>,
) -> DoorResult<FileContentResponse> {
    let resolved = resolve_workspace_path(path, base_dir)?;
    assert_not_credential_file(&resolved)?;

    let meta = tokio::fs::metadata(&resolved)
        .await
        .map_err(|e| DoorError::NotFound(format!("{}: {e}", resolved.display())))?;
    let canonical = tokio::fs::canonicalize(&resolved)
        .await
        .unwrap_or_else(|_| resolved.clone());
    assert_not_credential_file(&canonical)?;

    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| canonical.display().to_string());
    let path_str = canonical.display().to_string();

    if meta.is_dir() {
        return Ok(FileContentResponse::Dir {
            path: path_str,
            name,
        });
    }

    if !meta.is_file() {
        return Err(DoorError::InvalidArgument("not a regular file".to_string()));
    }

    let size = meta.len();
    let mtime = mtime_ms(&meta);

    if is_raster_image_ext(&canonical) {
        return Ok(FileContentResponse::Image {
            path: path_str,
            name,
            size,
            mtime_ms: mtime,
            mime_type: mime_from_ext(&canonical).to_string(),
        });
    }

    let is_svg = is_svg_ext(&canonical);
    let to_read = (size as usize).min(MAX_FILE_PREVIEW_BYTES + 1);
    let file = tokio::fs::File::open(&canonical).await?;
    let mut buf = Vec::with_capacity(to_read.min(MAX_FILE_PREVIEW_BYTES));
    file.take(to_read as u64).read_to_end(&mut buf).await?;

    let truncated = (size as usize) > MAX_FILE_PREVIEW_BYTES || buf.len() > MAX_FILE_PREVIEW_BYTES;
    if buf.len() > MAX_FILE_PREVIEW_BYTES {
        buf.truncate(MAX_FILE_PREVIEW_BYTES);
    }

    let probe_len = buf.len().min(8192);
    if !is_svg && buf[..probe_len].contains(&0) {
        return Ok(FileContentResponse::Binary {
            path: path_str,
            name,
            size,
            mtime_ms: mtime,
            mime_type: mime_from_ext(&canonical).to_string(),
        });
    }

    let safe_bytes = if truncated {
        trim_incomplete_utf8(&buf)
    } else {
        &buf
    };
    let content = String::from_utf8_lossy(safe_bytes).into_owned();
    let line_count = content.lines().count();

    if is_svg {
        Ok(FileContentResponse::Svg {
            path: path_str,
            name,
            size,
            mtime_ms: mtime,
            mime_type: "image/svg+xml".to_string(),
            content,
            truncated,
            line_count,
            max_bytes: MAX_FILE_PREVIEW_BYTES,
        })
    } else {
        Ok(FileContentResponse::Text {
            path: path_str,
            name,
            size,
            mtime_ms: mtime,
            content,
            truncated,
            line_count,
            max_bytes: MAX_FILE_PREVIEW_BYTES,
        })
    }
}

/// Reads raw file bytes and metadata for serving `/api/files/raw`, capped at `MAX_RAW_FILE_BYTES`.
pub async fn read_raw_file(path: &str, base_dir: Option<&str>) -> DoorResult<RawFileData> {
    let resolved = resolve_workspace_path(path, base_dir)?;
    assert_not_credential_file(&resolved)?;

    let canonical = tokio::fs::canonicalize(&resolved)
        .await
        .map_err(|e| DoorError::NotFound(format!("{}: {e}", resolved.display())))?;
    assert_not_credential_file(&canonical)?;

    let meta = tokio::fs::metadata(&canonical).await?;
    if meta.is_dir() {
        return Err(DoorError::InvalidArgument(format!(
            "Path is a directory: {}",
            canonical.display()
        )));
    }
    if !meta.is_file() {
        return Err(DoorError::InvalidArgument("not a regular file".to_string()));
    }
    if meta.len() > MAX_RAW_FILE_BYTES {
        return Err(DoorError::InvalidArgument(format!(
            "file exceeds maximum raw size ({} > {} bytes)",
            meta.len(),
            MAX_RAW_FILE_BYTES
        )));
    }

    let file = tokio::fs::File::open(&canonical).await?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_RAW_FILE_BYTES as usize));
    file.take(MAX_RAW_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() as u64 > MAX_RAW_FILE_BYTES {
        return Err(DoorError::InvalidArgument(format!(
            "file exceeds maximum raw size (> {} bytes)",
            MAX_RAW_FILE_BYTES
        )));
    }

    let filename = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let mime_type = mime_from_ext(&canonical).to_string();

    Ok(RawFileData {
        bytes,
        mime_type,
        filename,
    })
}

/// Watches `dir` (non-recursively) using `notify` and streams `FileWatchEvent`s over an
/// unbounded channel. Dropping the returned receiver stops and cleans up the OS watcher.
///
/// Note: Returns `mpsc::UnboundedReceiver<FileWatchEvent>` instead of `futures::stream::BoxStream`
/// because `futures` is not a dependency of `door-tools`; callers in `door-runtime` can wrap it.
pub fn watch_directory(dir: &str) -> DoorResult<mpsc::UnboundedReceiver<FileWatchEvent>> {
    let path = expand_home(dir.trim());
    let canonical = std::fs::canonicalize(&path)
        .map_err(|e| DoorError::NotFound(format!("{}: {e}", path.display())))?;
    if !canonical.is_dir() {
        return Err(DoorError::InvalidArgument(format!(
            "Not a directory: {}",
            canonical.display()
        )));
    }

    let dir_str = canonical.display().to_string();
    let (tx, rx) = mpsc::unbounded_channel();
    let callback_tx = tx.clone();
    let callback_dir = dir_str.clone();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        let kind = match event.kind {
            EventKind::Create(_) => "create",
            EventKind::Modify(_) => "modify",
            EventKind::Remove(_) => "remove",
            _ => "other",
        };
        if event.paths.is_empty() {
            let _ = callback_tx.send(FileWatchEvent {
                dir: callback_dir.clone(),
                filename: None,
                kind: kind.to_string(),
            });
            return;
        }
        for p in event.paths {
            let filename = p.file_name().map(|n| n.to_string_lossy().into_owned());
            let _ = callback_tx.send(FileWatchEvent {
                dir: callback_dir.clone(),
                filename,
                kind: kind.to_string(),
            });
        }
    })
    .map_err(|e| DoorError::Internal(format!("failed to create file watcher: {e}")))?;

    watcher
        .watch(&canonical, RecursiveMode::NonRecursive)
        .map_err(|e| DoorError::Internal(format!("failed to watch {}: {e}", canonical.display())))?;

    // Keep watcher alive until the receiver is dropped.
    tokio::spawn(async move {
        tx.closed().await;
        drop(watcher);
    });

    Ok(rx)
}
