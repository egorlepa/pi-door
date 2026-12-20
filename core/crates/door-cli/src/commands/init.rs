use crate::cli::InitArgs;
use crate::config::{
    STARTER_CONFIG_TOML, STARTER_MCP_TOML, STARTER_PROVIDERS_TOML, STARTER_SCOPES_TOML,
};
use anyhow::{Context, Result};
use door_ext::DEFAULT_RTK_HOOK_LUA;
use door_proto::DoorPaths;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteOutcome {
    Created,
    Overwritten,
    Skipped,
}

impl WriteOutcome {
    pub fn label(self) -> &'static str {
        match self {
            WriteOutcome::Created => "created",
            WriteOutcome::Overwritten => "overwritten",
            WriteOutcome::Skipped => "skipped (exists)",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitFileResult {
    pub path: PathBuf,
    pub outcome: WriteOutcome,
}

pub fn execute_init(paths: &DoorPaths, force: bool) -> Result<Vec<InitFileResult>> {
    fs::create_dir_all(&paths.config_dir).with_context(|| {
        format!(
            "failed to create config directory {}",
            paths.config_dir.display()
        )
    })?;
    fs::create_dir_all(paths.hooks_dir()).with_context(|| {
        format!(
            "failed to create hooks directory {}",
            paths.hooks_dir().display()
        )
    })?;

    let files = [
        (paths.config_file(), STARTER_CONFIG_TOML),
        (paths.providers_file(), STARTER_PROVIDERS_TOML),
        (paths.scopes_file(), STARTER_SCOPES_TOML),
        (paths.mcp_file(), STARTER_MCP_TOML),
        (paths.hooks_dir().join("rtk.lua"), DEFAULT_RTK_HOOK_LUA),
    ];

    let mut results = Vec::with_capacity(files.len());
    for (path, content) in files {
        let existed = path.exists();
        if existed && !force {
            results.push(InitFileResult {
                path,
                outcome: WriteOutcome::Skipped,
            });
            continue;
        }
        fs::write(&path, content)
            .with_context(|| format!("failed to write {}", path.display()))?;
        results.push(InitFileResult {
            path,
            outcome: if existed {
                WriteOutcome::Overwritten
            } else {
                WriteOutcome::Created
            },
        });
    }

    Ok(results)
}

pub fn run(paths: &DoorPaths, args: InitArgs) -> Result<()> {
    let results = execute_init(paths, args.force)?;
    println!("Initialized Door configuration in {}:", paths.config_dir.display());
    for item in results {
        println!("  [{}] {}", item.outcome.label(), item.path.display());
    }
    Ok(())
}
