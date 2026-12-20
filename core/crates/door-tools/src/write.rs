use crate::resolve_tool_path;
use async_trait::async_trait;
use door_proto::{
    ContentBlock, DoorResult, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
};
use serde_json::{json, Value};
use std::path::Path;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

#[derive(Clone, Default)]
pub struct WriteTool;

impl WriteTool {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl Tool for WriteTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "write".to_string(),
            description: "Create or overwrite a file with the provided content. Parent directories are created automatically.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to write (relative to cwd, absolute, or ~/...)."
                    },
                    "content": {
                        "type": "string",
                        "description": "Full text content to write to the file."
                    }
                },
                "required": ["path", "content"],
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
        let content = match args.get("content").and_then(Value::as_str) {
            Some(c) => c,
            None => return Ok(ToolOutput::error("Missing required parameter: content")),
        };

        let path = resolve_tool_path(raw_path, &ctx.cwd);
        if let Err(err) = atomic_write_file(&path, content.as_bytes()).await {
            return Ok(ToolOutput::error(format!(
                "Failed to write {}: {err}",
                path.display()
            )));
        }

        let bytes = content.len();
        let lines = content.lines().count();
        Ok(ToolOutput {
            content: vec![ContentBlock::Text {
                text: format!("Wrote {bytes} bytes ({lines} lines) to {}", path.display()),
            }],
            is_error: false,
            details: Some(json!({
                "path": path.display().to_string(),
                "bytes": bytes,
                "lines": lines,
            })),
        })
    }
}

/// Writes `bytes` to `path` atomically using a sibling temp file and rename.
/// Creates parent directories automatically and preserves existing Unix permissions.
pub async fn atomic_write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    tokio::fs::create_dir_all(parent).await?;

    #[cfg(unix)]
    let existing_mode = tokio::fs::metadata(path)
        .await
        .ok()
        .map(|m| {
            use std::os::unix::fs::PermissionsExt;
            m.permissions().mode()
        });

    let tmp_name = format!(
        ".door-tmp-{}-{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        Uuid::now_v7()
    );
    let tmp_path = parent.join(tmp_name);

    let write_res = async {
        let mut file = tokio::fs::File::create(&tmp_path).await?;
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);

        #[cfg(unix)]
        if let Some(mode) = existing_mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = tokio::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(mode)).await;
        }

        tokio::fs::rename(&tmp_path, path).await
    }
    .await;

    if write_res.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
    }
    write_res
}
