use bytes::Bytes;
use door_proto::{DoorError, DoorResult};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;
use tracing::{debug, warn};

const FALLBACK_INDEX_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Door</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: system-ui, -apple-system, sans-serif;
      background: #111317;
      color: #e6e8ec;
    }
    main {
      max-width: 34rem;
      padding: 2rem;
      border: 1px solid #2a2f3a;
      border-radius: 12px;
      background: #181b22;
    }
    h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
    p { margin: 0.5rem 0; color: #aab2c0; line-height: 1.5; }
    code { color: #8ec5ff; }
  </style>
</head>
<body>
  <main>
    <h1>Door Server</h1>
    <p>The API server is running, but no static UI bundle is loaded.</p>
    <p>Configure <code>server.ui_dist_dir</code> and send <code>SIGHUP</code> to load UI assets without restarting active sessions.</p>
  </main>
</body>
</html>
"#;

#[derive(Debug, Clone)]
pub struct CachedAsset {
    pub bytes: Bytes,
    pub content_type: &'static str,
    pub etag: String,
}

impl CachedAsset {
    fn from_bytes(bytes: Bytes, content_type: &'static str) -> Self {
        let etag = compute_etag(&bytes);
        Self {
            bytes,
            content_type,
            etag,
        }
    }
}

/// In-memory static UI asset bundle with live `SIGHUP` reload support.
#[derive(Debug)]
pub struct UiAssets {
    dist_dir: Option<PathBuf>,
    files: RwLock<HashMap<String, CachedAsset>>,
    fallback_index: CachedAsset,
}

impl UiAssets {
    /// Creates a new `UiAssets` container and performs an initial load if `dist_dir` is set.
    /// Missing or unreadable directories are logged and fall back to the built-in HTML page.
    pub fn new(dist_dir: Option<PathBuf>) -> Self {
        let assets = Self {
            dist_dir,
            files: RwLock::new(HashMap::new()),
            fallback_index: CachedAsset::from_bytes(
                Bytes::from_static(FALLBACK_INDEX_HTML.as_bytes()),
                "text/html; charset=utf-8",
            ),
        };
        if let Err(err) = assets.reload() {
            warn!(error = %err, "initial UI asset load failed; serving fallback page");
        }
        assets
    }

    pub fn dist_dir(&self) -> Option<&Path> {
        self.dist_dir.as_deref()
    }

    /// Reloads all static files from `dist_dir` into memory atomically.
    /// Returns the number of cached asset paths.
    pub fn reload(&self) -> DoorResult<usize> {
        let Some(dir) = &self.dist_dir else {
            let mut guard = self
                .files
                .write()
                .map_err(|_| DoorError::Internal("ui assets lock poisoned".to_string()))?;
            guard.clear();
            return Ok(0);
        };

        if !dir.exists() {
            let mut guard = self
                .files
                .write()
                .map_err(|_| DoorError::Internal("ui assets lock poisoned".to_string()))?;
            guard.clear();
            debug!(path = %dir.display(), "ui_dist_dir does not exist; using fallback UI");
            return Ok(0);
        }

        let canonical_root = fs::canonicalize(dir)?;
        if !canonical_root.is_dir() {
            return Err(DoorError::InvalidArgument(format!(
                "ui_dist_dir is not a directory: {}",
                dir.display()
            )));
        }

        let mut loaded = HashMap::new();
        collect_dir(&canonical_root, &canonical_root, &mut loaded)?;

        // Support legacy workspace.html entrypoints if index.html is absent.
        if !loaded.contains_key("/index.html")
            && let Some(workspace_html) = loaded.get("/workspace.html").cloned()
        {
            loaded.insert("/index.html".to_string(), workspace_html);
        }

        let count = loaded.len();
        let mut guard = self
            .files
            .write()
            .map_err(|_| DoorError::Internal("ui assets lock poisoned".to_string()))?;
        *guard = loaded;
        Ok(count)
    }

    /// Looks up a cached static asset by URL path (for example `"/sw.js"` or `"/assets/app.js"`).
    pub fn get(&self, path: &str) -> Option<CachedAsset> {
        let normalized = normalize_asset_path(path)?;
        let guard = self.files.read().ok()?;
        guard.get(&normalized).cloned()
    }

    /// Returns `index.html` from the loaded bundle, or the built-in fallback page.
    pub fn index_html(&self) -> CachedAsset {
        if let Ok(guard) = self.files.read()
            && let Some(index) = guard.get("/index.html")
        {
            return index.clone();
        }
        self.fallback_index.clone()
    }

    /// Returns the number of currently loaded static files.
    pub fn len(&self) -> usize {
        self.files.read().map(|g| g.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn collect_dir(
    root: &Path,
    current: &Path,
    out: &mut HashMap<String, CachedAsset>,
) -> DoorResult<()> {
    for entry in fs::read_dir(current)? {
        let entry = entry?;
        let path = entry.path();
        let canonical = match fs::canonicalize(&path) {
            Ok(p) => p,
            Err(err) => {
                warn!(path = %path.display(), error = %err, "skipping unreadable UI asset");
                continue;
            }
        };

        // Never follow symlinks outside ui_dist_dir.
        if !canonical.starts_with(root) {
            warn!(path = %path.display(), "skipping UI asset symlink escaping dist_dir");
            continue;
        }

        if canonical.is_dir() {
            collect_dir(root, &canonical, out)?;
        } else if canonical.is_file() {
            let rel = match canonical.strip_prefix(root) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let mut key = String::new();
            for comp in rel.components() {
                if let Component::Normal(seg) = comp {
                    key.push('/');
                    key.push_str(&seg.to_string_lossy());
                }
            }
            if key.is_empty() {
                continue;
            }
            let bytes = Bytes::from(fs::read(&canonical)?);
            let content_type = content_type_for_path(&canonical);
            out.insert(key, CachedAsset::from_bytes(bytes, content_type));
        }
    }
    Ok(())
}

fn normalize_asset_path(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('\\') || raw.contains('\0') {
        return None;
    }
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    Some(format!("/{}", parts.join("/")))
}

fn compute_etag(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hex::encode(hasher.finalize());
    format!("\"{}\"", &digest[..16])
}

pub fn content_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("webmanifest") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("map") => "application/json; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}
