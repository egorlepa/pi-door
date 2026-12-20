use crate::types::HookScriptBundle;
use door_proto::{DoorError, DoorResult};
use mlua::chunk::ChunkMode;
use mlua::{Lua, LuaOptions, StdLib};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tracing::warn;

const DEFAULT_CONFIG_SUBDIR: &str = "door/hooks";

/// Shared immutable catalog of compiled Lua 5.4 hook bundles.
///
/// Global hooks are read from `~/.config/door/hooks/*.lua` (or the configured directory)
/// in sorted filename order. Optional project hook directories must only be supplied by
/// callers after confirming `project_trust`.
#[derive(Debug, Clone)]
pub struct LuaExtCatalog {
    inner: Arc<CatalogInner>,
}

#[derive(Debug)]
struct CatalogInner {
    global_dir: PathBuf,
    project_dirs: RwLock<Vec<PathBuf>>,
    bundles: RwLock<Arc<Vec<HookScriptBundle>>>,
}

impl LuaExtCatalog {
    /// Creates a catalog bound to the given global hooks directory without loading yet.
    pub fn new(global_dir: impl Into<PathBuf>) -> Self {
        Self {
            inner: Arc::new(CatalogInner {
                global_dir: global_dir.into(),
                project_dirs: RwLock::new(Vec::new()),
                bundles: RwLock::new(Arc::new(Vec::new())),
            }),
        }
    }

    /// Creates a catalog pointing at `$XDG_CONFIG_HOME/door/hooks` (or `~/.config/door/hooks`).
    pub fn default_global() -> Self {
        Self::new(Self::default_global_dir())
    }

    /// Resolves the default global hooks directory path.
    pub fn default_global_dir() -> PathBuf {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME")
            && !xdg.is_empty()
        {
            return PathBuf::from(xdg).join(DEFAULT_CONFIG_SUBDIR);
        }
        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            return PathBuf::from(home).join(".config").join(DEFAULT_CONFIG_SUBDIR);
        }
        PathBuf::from(".config").join(DEFAULT_CONFIG_SUBDIR)
    }

    /// Creates an empty in-memory catalog not backed by disk files.
    pub fn empty() -> Self {
        Self::new(PathBuf::new())
    }

    /// Builds a catalog directly from named in-memory Lua sources.
    pub fn from_sources<I, N, S>(scripts: I) -> DoorResult<Self>
    where
        I: IntoIterator<Item = (N, S)>,
        N: Into<String>,
        S: Into<String>,
    {
        let mut compiled = Vec::new();
        for (name, source) in scripts {
            let name = name.into();
            let source = source.into();
            let bytecode = compile_lua_source(&name, &source)?;
            compiled.push(HookScriptBundle {
                name,
                path: None,
                source,
                bytecode,
                trusted_project: false,
            });
        }
        Ok(Self {
            inner: Arc::new(CatalogInner {
                global_dir: PathBuf::new(),
                project_dirs: RwLock::new(Vec::new()),
                bundles: RwLock::new(Arc::new(compiled)),
            }),
        })
    }

    /// Registers a trusted project hooks directory and returns `self` for chaining.
    pub fn with_project_dir(self, dir: impl Into<PathBuf>) -> Self {
        if let Ok(mut dirs) = self.inner.project_dirs.write() {
            dirs.push(dir.into());
        }
        self
    }

    /// Replaces the trusted project hooks directories and immediately reloads the catalog.
    pub fn set_project_dirs(&self, dirs: Vec<PathBuf>) -> DoorResult<usize> {
        {
            let mut guard = self
                .inner
                .project_dirs
                .write()
                .map_err(|_| DoorError::Internal("catalog project_dirs lock poisoned".into()))?;
            *guard = dirs;
        }
        self.reload()
    }

    /// Returns the configured global hooks directory.
    pub fn global_dir(&self) -> &Path {
        &self.inner.global_dir
    }

    /// Compiles and atomically swaps in all `*.lua` scripts from global and trusted project dirs.
    ///
    /// Missing directories are treated as empty. If any script fails to read or compile,
    /// the previously loaded snapshot remains intact and `Err(DoorError::Extension)` is returned.
    pub fn reload(&self) -> DoorResult<usize> {
        let project_dirs = self
            .inner
            .project_dirs
            .read()
            .map_err(|_| DoorError::Internal("catalog project_dirs lock poisoned".into()))?
            .clone();

        let mut loaded = Vec::new();
        if !self.inner.global_dir.as_os_str().is_empty() {
            load_dir(&self.inner.global_dir, false, &mut loaded)?;
        }
        for dir in &project_dirs {
            if !dir.as_os_str().is_empty() {
                load_dir(dir, true, &mut loaded)?;
            }
        }

        let count = loaded.len();
        let mut guard = self
            .inner
            .bundles
            .write()
            .map_err(|_| DoorError::Internal("catalog bundles lock poisoned".into()))?;
        *guard = Arc::new(loaded);
        Ok(count)
    }

    /// Compiles and appends an in-memory hook bundle to the current snapshot.
    pub fn add_inline_script(
        &self,
        name: impl Into<String>,
        source: impl Into<String>,
    ) -> DoorResult<()> {
        let name = name.into();
        let source = source.into();
        let bytecode = compile_lua_source(&name, &source)?;
        let bundle = HookScriptBundle {
            name,
            path: None,
            source,
            bytecode,
            trusted_project: false,
        };
        let mut guard = self
            .inner
            .bundles
            .write()
            .map_err(|_| DoorError::Internal("catalog bundles lock poisoned".into()))?;
        let mut next = (**guard).clone();
        next.push(bundle);
        *guard = Arc::new(next);
        Ok(())
    }

    /// Returns a cheap immutable snapshot of the currently compiled hook bundles.
    pub fn snapshot(&self) -> Arc<Vec<HookScriptBundle>> {
        match self.inner.bundles.read() {
            Ok(guard) => Arc::clone(&guard),
            Err(poisoned) => Arc::clone(&poisoned.into_inner()),
        }
    }

    /// Returns the ordered list of loaded script names.
    pub fn list_scripts(&self) -> Vec<String> {
        self.snapshot().iter().map(|b| b.name.clone()).collect()
    }
}

/// Validates Lua 5.4 syntax and compiles text source into precompiled bytecode.
///
/// Always uses `ChunkMode::Text` so untrusted binary bytecode cannot be loaded from source files.
pub fn compile_lua_source(name: &str, source: &str) -> DoorResult<Vec<u8>> {
    let lua = Lua::new_with(StdLib::NONE, LuaOptions::new())
        .map_err(|e| DoorError::Extension {
            hook: name.to_string(),
            message: format!("failed to initialize Lua compiler: {e}"),
        })?;
    let func = lua
        .load(source)
        .set_name(format!("@{name}"))
        .set_mode(ChunkMode::Text)
        .into_function()
        .map_err(|e| DoorError::Extension {
            hook: name.to_string(),
            message: format!("syntax error: {e}"),
        })?;
    Ok(func.dump(false))
}

fn load_dir(dir: &Path, trusted_project: bool, out: &mut Vec<HookScriptBundle>) -> DoorResult<()> {
    if !dir.exists() {
        return Ok(());
    }
    let read_dir = fs::read_dir(dir).map_err(|e| DoorError::Extension {
        hook: dir.display().to_string(),
        message: format!("failed to read hooks directory: {e}"),
    })?;

    let mut files = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|e| DoorError::Extension {
            hook: dir.display().to_string(),
            message: format!("failed to iterate hooks directory: {e}"),
        })?;
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("lua") {
            files.push(path);
        }
    }

    files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));

    for path in files {
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown.lua");
        let name = if trusted_project {
            format!("project:{file_name}")
        } else {
            file_name.to_string()
        };
        let source = fs::read_to_string(&path).map_err(|e| {
            warn!(hook = %name, path = %path.display(), error = %e, "failed to read Lua hook");
            DoorError::Extension {
                hook: name.clone(),
                message: format!("failed to read {}: {e}", path.display()),
            }
        })?;
        let bytecode = compile_lua_source(&name, &source).inspect_err(|e| {
            warn!(hook = %name, path = %path.display(), error = %e, "failed to compile Lua hook");
        })?;
        out.push(HookScriptBundle {
            name,
            path: Some(path),
            source,
            bytecode,
            trusted_project,
        });
    }

    Ok(())
}
