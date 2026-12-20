use crate::{atomic_write_file, resolve_tool_path};
use async_trait::async_trait;
use door_proto::{
    ContentBlock, DoorResult, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
};
use serde_json::{json, Value};
use similar::{ChangeTag, TextDiff};

#[derive(Clone, Default)]
pub struct EditTool;

impl EditTool {
    pub fn new() -> Self {
        Self
    }
}

#[derive(Debug, Clone)]
struct EditOp {
    old_text: String,
    new_text: String,
}

#[async_trait]
impl Tool for EditTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "edit".to_string(),
            description: "Edit a file by exact string replacement. Supports multiple non-overlapping edits validated atomically against the original file.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to the file to edit (relative to cwd, absolute, or ~/...)."
                    },
                    "edits": {
                        "type": "array",
                        "description": "List of exact replacements matched against the original file.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "oldText": { "type": "string", "description": "Exact unique text to replace." },
                                "newText": { "type": "string", "description": "Replacement text." }
                            },
                            "required": ["oldText", "newText"],
                            "additionalProperties": false
                        }
                    },
                    "oldText": {
                        "type": "string",
                        "description": "Single replacement target text (alternative to edits)."
                    },
                    "newText": {
                        "type": "string",
                        "description": "Single replacement text (alternative to edits)."
                    }
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let raw_path = match args.get("path").and_then(Value::as_str) {
            Some(p) if !p.trim().is_empty() => p,
            _ => return Ok(ToolOutput::error("Missing required parameter: path")),
        };

        let ops = match parse_edit_ops(&args) {
            Ok(ops) => ops,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        let path = resolve_tool_path(raw_path, &ctx.cwd);
        let original = match tokio::fs::read_to_string(&path).await {
            Ok(s) => s,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(ToolOutput::error(format!("File not found: {}", path.display())));
            }
            Err(err) => {
                return Ok(ToolOutput::error(format!("Failed to read {}: {err}", path.display())));
            }
        };

        let updated = match apply_edits(&original, &ops) {
            Ok(s) => s,
            Err(msg) => return Ok(ToolOutput::error(msg)),
        };

        if let Err(err) = atomic_write_file(&path, updated.as_bytes()).await {
            return Ok(ToolOutput::error(format!(
                "Failed to write {}: {err}",
                path.display()
            )));
        }

        let display_path = path.display().to_string();
        let diff_builder = TextDiff::from_lines(&original, &updated);
        let unified = diff_builder
            .unified_diff()
            .context_radius(3)
            .header(&display_path, &display_path)
            .to_string();

        let mut additions = 0usize;
        let mut deletions = 0usize;
        for change in diff_builder.iter_all_changes() {
            match change.tag() {
                ChangeTag::Insert => additions += 1,
                ChangeTag::Delete => deletions += 1,
                ChangeTag::Equal => {}
            }
        }

        let summary = format!(
            "Applied {} edit(s) to {} (+{additions}/-{deletions} lines)",
            ops.len(),
            display_path
        );

        Ok(ToolOutput {
            content: vec![ContentBlock::Text { text: summary }],
            is_error: false,
            details: Some(json!({
                "path": display_path,
                "editsApplied": ops.len(),
                "additions": additions,
                "deletions": deletions,
                "diff": unified,
            })),
        })
    }
}

fn parse_edit_ops(args: &Value) -> Result<Vec<EditOp>, String> {
    let has_edits = args.get("edits").is_some();
    let has_single = args.get("oldText").is_some() || args.get("newText").is_some();

    if has_edits && has_single {
        return Err("Provide either 'edits' or 'oldText'/'newText', not both.".to_string());
    }

    if let Some(edits_val) = args.get("edits") {
        let arr = edits_val
            .as_array()
            .ok_or_else(|| "'edits' must be an array of { oldText, newText }.".to_string())?;
        if arr.is_empty() {
            return Err("'edits' array must not be empty.".to_string());
        }
        let mut ops = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let old_text = item
                .get("oldText")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("edits[{idx}].oldText must be a string."))?;
            let new_text = item
                .get("newText")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("edits[{idx}].newText must be a string."))?;
            if old_text.is_empty() {
                return Err(format!("edits[{idx}].oldText must not be empty."));
            }
            ops.push(EditOp {
                old_text: old_text.to_string(),
                new_text: new_text.to_string(),
            });
        }
        return Ok(ops);
    }

    if has_single {
        let old_text = args
            .get("oldText")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing or invalid 'oldText'.".to_string())?;
        let new_text = args
            .get("newText")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing or invalid 'newText'.".to_string())?;
        if old_text.is_empty() {
            return Err("'oldText' must not be empty.".to_string());
        }
        return Ok(vec![EditOp {
            old_text: old_text.to_string(),
            new_text: new_text.to_string(),
        }]);
    }

    Err("Missing required parameter: provide 'edits' or 'oldText' and 'newText'.".to_string())
}

fn apply_edits(original: &str, ops: &[EditOp]) -> Result<String, String> {
    struct MatchedEdit {
        idx: usize,
        start: usize,
        end: usize,
        new_text: String,
    }

    let mut matched = Vec::with_capacity(ops.len());
    for (idx, op) in ops.iter().enumerate() {
        let mut iter = original.match_indices(&op.old_text);
        let first = iter
            .next()
            .ok_or_else(|| format!("edits[{idx}].oldText not found in file."))?;
        if iter.next().is_some() {
            let count = original.match_indices(&op.old_text).count();
            return Err(format!(
                "edits[{idx}].oldText matched {count} times; provide more surrounding context to make it unique."
            ));
        }
        matched.push(MatchedEdit {
            idx,
            start: first.0,
            end: first.0 + op.old_text.len(),
            new_text: op.new_text.clone(),
        });
    }

    // Sort by start offset to detect overlaps deterministically.
    matched.sort_by_key(|m| (m.start, m.end));
    for pair in matched.windows(2) {
        let a = &pair[0];
        let b = &pair[1];
        if b.start < a.end {
            return Err(format!(
                "edits[{}] and edits[{}] overlap in the original file.",
                a.idx, b.idx
            ));
        }
    }

    // Apply from end to start so byte offsets remain valid.
    let mut result = original.to_string();
    for m in matched.into_iter().rev() {
        result.replace_range(m.start..m.end, &m.new_text);
    }

    Ok(result)
}
