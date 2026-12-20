use crate::{expand_home, home_dir};
use door_proto::{ScopeConfig, ScopePreset, ScopesConfig, ScopesResponse};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn normalize_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Resolves the scope with the longest matching root for `cwd`.
pub fn resolve_scope<'a>(config: &'a ScopesConfig, cwd: &str) -> Option<&'a ScopeConfig> {
    let cwd_norm = normalize_path(&expand_home(cwd));

    let mut best: Option<(&'a ScopeConfig, usize)> = None;
    for scope in &config.scopes {
        for raw_root in &scope.roots {
            if raw_root.trim().is_empty() {
                continue;
            }
            let root_norm = normalize_path(&expand_home(raw_root.trim()));
            if cwd_norm == root_norm || cwd_norm.starts_with(&root_norm) {
                let len = root_norm.as_os_str().len();
                match best {
                    None => best = Some((scope, len)),
                    Some((_, best_len)) if len > best_len => best = Some((scope, len)),
                    _ => {}
                }
            }
        }
    }

    best.map(|(scope, _)| scope)
}

/// Builds the `ScopesResponse` consumed by the workspace UI / `NodePort::get_scopes`.
pub fn build_scopes_response(config: &ScopesConfig) -> ScopesResponse {
    let home_path = home_dir()
        .map(|h| normalize_path(&h))
        .unwrap_or_else(|| PathBuf::from("/"));
    let home = home_path.display().to_string();

    let mut scopes: Vec<ScopePreset> = Vec::new();
    let mut has_general = false;

    for scope in &config.scopes {
        let primary_root = scope
            .roots
            .iter()
            .find(|r| !r.trim().is_empty())
            .map(|r| normalize_path(&expand_home(r.trim())).display().to_string())
            .unwrap_or_else(|| home.clone());

        let is_general = scope.is_general || primary_root == home;
        if is_general {
            has_general = true;
        }

        scopes.push(ScopePreset {
            id: scope.id.clone(),
            path: primary_root,
            label: scope.label.clone(),
            is_general: if is_general { Some(true) } else { None },
        });
    }

    if !has_general {
        scopes.insert(
            0,
            ScopePreset {
                id: home.clone(),
                path: home.clone(),
                label: "General".to_string(),
                is_general: Some(true),
            },
        );
    }

    let presets = scopes.clone();
    ScopesResponse {
        home,
        presets,
        scopes,
    }
}

/// Discovers instruction files in deterministic order:
/// 1. Global `<config_dir>/AGENTS.md` (if present and non-empty).
/// 2. Ancestor directories walked parent-to-`cwd`, picking at most one file per directory
///    with precedence `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md`.
pub fn discover_agents_md(cwd: &str, config_dir: &Path) -> Vec<(PathBuf, String)> {
    const CANDIDATES: [&str; 3] = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];

    let mut results = Vec::new();
    let mut seen = HashSet::new();

    let global_path = config_dir.join("AGENTS.md");
    if global_path.is_file() {
        let canonical = normalize_path(&global_path);
        if seen.insert(canonical)
            && let Ok(content) = std::fs::read_to_string(&global_path)
            && !content.trim().is_empty()
        {
            results.push((global_path, content));
        }
    }

    let cwd_path = normalize_path(&expand_home(cwd));
    let mut chain: Vec<&Path> = cwd_path.ancestors().collect();
    chain.reverse(); // Parent-to-cwd order.

    for dir in chain {
        for filename in CANDIDATES {
            let candidate = dir.join(filename);
            if !candidate.is_file() {
                continue;
            }
            let canonical = normalize_path(&candidate);
            if seen.insert(canonical)
                && let Ok(content) = std::fs::read_to_string(&candidate)
                && !content.trim().is_empty()
            {
                results.push((candidate, content));
            }
            // Pick only the highest-precedence instruction file per directory.
            break;
        }
    }

    results
}
