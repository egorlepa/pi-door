pub mod bash;
pub mod edit;
pub mod environment;
pub mod output_guard;
pub mod read;
pub mod scopes;
pub(crate) mod sha256;
pub mod skills;
pub mod workspace;
pub mod write;

pub use bash::{kill_process_group, BackgroundHandoff, BashTool, MAX_BASH_CAPTURE_BYTES};
pub use edit::EditTool;
pub use environment::{collect_environment_section, collect_environment_section_async};
pub use output_guard::OutputGuard;
pub use read::ReadTool;
pub use scopes::{build_scopes_response, discover_agents_md, resolve_scope};
pub use skills::{parse_frontmatter, SkillEntry, SkillRegistry, SkillTool};
pub use write::{atomic_write_file, WriteTool};

use async_trait::async_trait;
use door_proto::{BlobHash, DoorError, DoorResult, Tool};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

/// Sink for storing large tool outputs or encoded images as content-addressed blobs.
/// `door-runtime` implements this trait for `DoorStore`.
#[async_trait]
pub trait BlobSink: Send + Sync {
    async fn put_blob(&self, bytes: &[u8], mime_type: &str) -> DoorResult<BlobHash>;
}

/// No-op `BlobSink` that computes deterministic SHA-256 hashes without persisting bytes.
#[derive(Debug, Default, Clone)]
pub struct NoopBlobSink;

#[async_trait]
impl BlobSink for NoopBlobSink {
    async fn put_blob(&self, bytes: &[u8], _mime_type: &str) -> DoorResult<BlobHash> {
        Ok(BlobHash(sha256::sha256_hex(bytes)))
    }
}

/// Filesystem-backed `BlobSink` intended for tests and standalone usage.
#[derive(Debug, Clone)]
pub struct TempFileBlobSink {
    dir: PathBuf,
}

impl TempFileBlobSink {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn default_temp() -> Self {
        Self::new(std::env::temp_dir().join("door-blobs"))
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn path_for(&self, hash: &BlobHash, mime_type: &str) -> PathBuf {
        let ext = ext_for_mime(mime_type);
        if ext.is_empty() {
            self.dir.join(hash.as_str())
        } else {
            self.dir.join(format!("{}.{}", hash.as_str(), ext))
        }
    }
}

#[async_trait]
impl BlobSink for TempFileBlobSink {
    async fn put_blob(&self, bytes: &[u8], mime_type: &str) -> DoorResult<BlobHash> {
        let hash = BlobHash(sha256::sha256_hex(bytes));
        let path = self.path_for(&hash, mime_type);
        tokio::fs::create_dir_all(&self.dir).await?;
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            tokio::fs::write(&path, bytes).await?;
        }
        Ok(hash)
    }
}

fn ext_for_mime(mime_type: &str) -> &'static str {
    let base = mime_type.split(';').next().unwrap_or("").trim();
    match base {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "text/plain" => "txt",
        "application/json" => "json",
        _ => "bin",
    }
}

/// Returns the current user's home directory from `$HOME`.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Expands leading `~` or `~/` using `$HOME`.
pub fn expand_home(raw: &str) -> PathBuf {
    if raw == "~" {
        if let Some(home) = home_dir() {
            return home;
        }
    } else if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

/// Normalizes a path lexically by resolving `.` and `..` without touching the filesystem.
pub(crate) fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !path.is_absolute() {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    if out.as_os_str().is_empty() && path.is_absolute() {
        out.push("/");
    }
    out
}

/// Resolves a user-supplied tool path relative to `cwd`, expanding `~`.
pub fn resolve_tool_path(raw: &str, cwd: &str) -> PathBuf {
    let expanded = expand_home(raw.trim());
    if expanded.is_absolute() {
        expanded
    } else {
        Path::new(cwd).join(expanded)
    }
}

/// Blocks access to credential files and local session/state databases.
/// Checks both the lexically normalized path and the canonical path (when resolvable)
/// so symlinks pointing to protected targets are also rejected.
pub fn assert_not_credential_file(path: &Path) -> DoorResult<()> {
    let lex = normalize_lexical(path);
    if is_credential_path(&lex) {
        return Err(DoorError::PermissionDenied(
            "access to credential/state file is denied".to_string(),
        ));
    }
    if let Ok(canon) = std::fs::canonicalize(&lex)
        && is_credential_path(&canon)
    {
        return Err(DoorError::PermissionDenied(
            "access to credential/state file is denied".to_string(),
        ));
    }
    Ok(())
}

fn is_credential_path(path: &Path) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    let Some(filename) = parts.last() else {
        return false;
    };

    // door.db, door.db-wal, door.db-shm anywhere, plus any door.db* inside ~/.local/share/door/.
    if matches!(filename.as_str(), "door.db" | "door.db-wal" | "door.db-shm") {
        return true;
    }
    if filename.starts_with("door.db") && contains_seq(&parts[..parts.len() - 1], &[".local", "share", "door"]) {
        return true;
    }
    if let Some(home) = home_dir() {
        let door_data = normalize_lexical(&home.join(".local/share/door"));
        if path.starts_with(&door_data) && filename.starts_with("door.db") {
            return true;
        }
    }

    // auth.json, mcp-auth.json, models-store.json inside .pi/agent/.
    if matches!(
        filename.as_str(),
        "auth.json" | "mcp-auth.json" | "models-store.json"
    ) && parts.len() >= 3
        && parts[parts.len() - 3] == ".pi"
        && parts[parts.len() - 2] == "agent"
    {
        return true;
    }

    // .netrc anywhere.
    if filename == ".netrc" {
        return true;
    }

    // .ssh/id_* and .ssh/*_key
    if parts.len() >= 2
        && parts[parts.len() - 2] == ".ssh"
        && (filename.starts_with("id_") || filename.ends_with("_key"))
    {
        return true;
    }

    // .gnupg/private-keys* (including subdirectories under private-keys-v1.d/).
    for window in parts.windows(2) {
        if window[0] == ".gnupg" && window[1].starts_with("private-keys") {
            return true;
        }
    }

    // .aws/credentials
    if parts.len() >= 2 && parts[parts.len() - 2] == ".aws" && filename == "credentials" {
        return true;
    }

    false
}

fn contains_seq(haystack: &[String], needle: &[&str]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.iter().zip(needle.iter()).all(|(a, b)| a == b))
}

/// Truncates a byte slice down to the longest valid UTF-8 prefix.
pub(crate) fn trim_incomplete_utf8(bytes: &[u8]) -> &[u8] {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes,
        Err(err) => &bytes[..err.valid_up_to()],
    }
}

/// Returns the 4 core built-in tools (`read`, `write`, `edit`, `bash`).
pub fn core_tools() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(ReadTool::new()),
        Arc::new(WriteTool::new()),
        Arc::new(EditTool::new()),
        Arc::new(BashTool::new()),
    ]
}

#[cfg(test)]
mod tests;
