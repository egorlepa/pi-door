use async_trait::async_trait;
use door_proto::{
    ContentBlock, DoorResult, SkillSummary, Tool, ToolContext, ToolDefinition, ToolExposure,
    ToolDisplay, ToolOutput,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillFrontmatter {
    pub name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub file_path: PathBuf,
    pub base_dir: PathBuf,
}

impl SkillEntry {
    pub fn to_summary(&self) -> SkillSummary {
        SkillSummary {
            name: self.name.clone(),
            description: self.description.clone(),
            path: Some(self.file_path.display().to_string()),
        }
    }
}

/// Registry of discovered `SKILL.md` skills with first-wins deduplication by name.
#[derive(Debug, Clone, Default)]
pub struct SkillRegistry {
    entries: Vec<SkillEntry>,
    by_name: HashMap<String, usize>,
}

impl SkillRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Scans the given directories in priority order (earlier directories win on name collision).
    pub fn scan(dirs: &[PathBuf]) -> Self {
        let mut entries = Vec::new();
        let mut by_name = HashMap::new();
        let mut seen_paths = HashSet::new();

        for dir in dirs {
            if !dir.is_dir() {
                continue;
            }
            for skill_file in collect_skill_files(dir) {
                let canonical = std::fs::canonicalize(&skill_file).unwrap_or_else(|_| skill_file.clone());
                if !seen_paths.insert(canonical) {
                    continue;
                }
                let Ok(raw) = std::fs::read_to_string(&skill_file) else {
                    continue;
                };
                let (frontmatter, _body) = parse_frontmatter(&raw);
                let Some(fm) = frontmatter else {
                    continue;
                };
                let Some(name) = fm.name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if by_name.contains_key(&name) {
                    continue;
                }
                let description = fm
                    .description
                    .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
                    .unwrap_or_default();
                let base_dir = skill_file
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| dir.clone());
                let idx = entries.len();
                entries.push(SkillEntry {
                    name: name.clone(),
                    description,
                    file_path: skill_file,
                    base_dir,
                });
                by_name.insert(name, idx);
            }
        }

        Self { entries, by_name }
    }

    /// Scans default Door locations in priority order:
    /// trusted project `.door/skills/` > scope skills dirs > `<config_dir>/skills/`.
    pub fn scan_default(
        config_dir: &Path,
        scope_skills_dirs: &[PathBuf],
        trusted_project_dir: Option<&Path>,
    ) -> Self {
        let mut dirs = Vec::new();
        if let Some(proj) = trusted_project_dir {
            dirs.push(proj.join(".door").join("skills"));
        }
        dirs.extend(scope_skills_dirs.iter().cloned());
        dirs.push(config_dir.join("skills"));
        Self::scan(&dirs)
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn entries(&self) -> &[SkillEntry] {
        &self.entries
    }

    pub fn summaries(&self) -> Vec<SkillSummary> {
        self.entries.iter().map(SkillEntry::to_summary).collect()
    }

    pub fn get(&self, name: &str) -> Option<&SkillEntry> {
        self.by_name.get(name).map(|&idx| &self.entries[idx])
    }

    /// Renders a compact `<available_skills>` system prompt section, or `None` if no skills exist.
    pub fn render_system_section(&self) -> Option<String> {
        if self.entries.is_empty() {
            return None;
        }
        let mut out = String::from(
            "The following skills provide specialized instructions for specific tasks.\nCall the `skill` tool before acting when a matching skill's instructions are missing from the current context.\n\n<available_skills>\n",
        );
        for entry in &self.entries {
            out.push_str("- ");
            out.push_str(&entry.name);
            out.push_str(": ");
            out.push_str(&entry.description);
            out.push('\n');
        }
        out.push_str("</available_skills>");
        Some(out)
    }
}

fn collect_skill_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let direct = dir.join("SKILL.md");
    if direct.is_file() {
        files.push(direct);
    }

    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return files;
    };

    let mut subdirs: Vec<PathBuf> = read_dir
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    subdirs.sort();

    for sub in subdirs {
        let candidate = sub.join("SKILL.md");
        if candidate.is_file() {
            files.push(candidate);
        }
    }

    files
}

/// Parses YAML frontmatter (`--- ... ---`) from a `SKILL.md` document.
/// Returns the extracted `name` / `description` fields and the remaining markdown body.
pub fn parse_frontmatter(content: &str) -> (Option<SkillFrontmatter>, &str) {
    let after_open = if let Some(rest) = content.strip_prefix("---\n") {
        rest
    } else if let Some(rest) = content.strip_prefix("---\r\n") {
        rest
    } else {
        return (None, content);
    };

    let mut close_start = None;
    let mut body_start = None;
    let mut offset = 0usize;

    for line in after_open.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed == "---" {
            close_start = Some(offset);
            body_start = Some(offset + line.len());
            break;
        }
        offset += line.len();
    }

    // Handle closing delimiter at EOF without trailing newline.
    if close_start.is_none() {
        let tail = &after_open[offset..];
        if tail.trim_end_matches(&['\r', '\n'][..]) == "---" {
            close_start = Some(offset);
            body_start = Some(after_open.len());
        }
    }

    let (Some(close_idx), Some(body_idx)) = (close_start, body_start) else {
        return (None, content);
    };

    let fm_text = &after_open[..close_idx];
    let body = &after_open[body_idx..];

    let mut name: Option<String> = None;
    let mut description: Option<String> = None;

    let lines: Vec<&str> = fm_text
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .collect();
    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }

        if let Some((key, raw_val)) = line.split_once(':') {
            let key = key.trim();
            if key == "name" || key == "description" {
                let val_trimmed = raw_val.trim();
                let parsed = if matches!(val_trimmed, ">" | ">-" | "|" | "|-") {
                    let is_folded = val_trimmed.starts_with('>');
                    let mut block_lines = Vec::new();
                    i += 1;
                    while i < lines.len() {
                        let next = lines[i];
                        if next.starts_with(' ') || next.starts_with('\t') {
                            block_lines.push(next.trim());
                            i += 1;
                        } else if next.trim().is_empty() {
                            block_lines.push("");
                            i += 1;
                        } else {
                            break;
                        }
                    }
                    if is_folded {
                        block_lines.join(" ").trim().to_string()
                    } else {
                        block_lines.join("\n").trim().to_string()
                    }
                } else {
                    i += 1;
                    unquote_yaml_scalar(val_trimmed)
                };

                if key == "name" {
                    name = Some(parsed);
                } else {
                    description = Some(parsed);
                }
                continue;
            }
        }
        i += 1;
    }

    (Some(SkillFrontmatter { name, description }), body)
}

fn unquote_yaml_scalar(s: &str) -> String {
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        out
    } else if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        s[1..s.len() - 1].replace("''", "'")
    } else {
        s.to_string()
    }
}

/// Built-in tool that loads full `SKILL.md` instructions by exact skill name.
#[derive(Clone)]
pub struct SkillTool {
    registry: Arc<SkillRegistry>,
}

impl SkillTool {
    pub fn new(registry: Arc<SkillRegistry>) -> Self {
        Self { registry }
    }
}

#[async_trait]
impl Tool for SkillTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "skill".to_string(),
            description: "Load a skill's instructions by exact name from <available_skills>.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Exact skill name listed in <available_skills>."
                    }
                },
                "required": ["name"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, _ctx: ToolContext) -> DoorResult<ToolOutput> {
        let name = match args.get("name").and_then(Value::as_str) {
            Some(n) if !n.trim().is_empty() => n.trim(),
            _ => return Ok(ToolOutput::error("Missing required parameter: name")),
        };

        let Some(entry) = self.registry.get(name) else {
            let available: Vec<&str> = self
                .registry
                .entries()
                .iter()
                .map(|e| e.name.as_str())
                .collect();
            return Ok(ToolOutput::error(format!(
                "Unknown skill \"{name}\". Available skills: {}",
                if available.is_empty() {
                    "(none)".to_string()
                } else {
                    available.join(", ")
                }
            )));
        };

        let raw = match tokio::fs::read_to_string(&entry.file_path).await {
            Ok(s) => s,
            Err(err) => {
                return Ok(ToolOutput::error(format!(
                    "Failed to read skill \"{name}\" at {}: {err}",
                    entry.file_path.display()
                )));
            }
        };

        let (_fm, body) = parse_frontmatter(&raw);
        let body_trimmed = body.trim();
        let ref_note = format!(
            "> References are relative to `{}`. Use absolute paths in tool calls.",
            entry.base_dir.display()
        );
        let text = if body_trimmed.is_empty() {
            ref_note
        } else {
            format!("{body_trimmed}\n\n---\n\n{ref_note}")
        };

        Ok(ToolOutput {
            content: vec![ContentBlock::Text { text }],
            is_error: false,
            display: Some(ToolDisplay::Markdown),
            details: Some(json!({
                "name": entry.name,
                "path": entry.file_path.display().to_string(),
            })),
        })
    }
}
