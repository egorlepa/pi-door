use crate::BlobSink;
use door_proto::{BlobHash, ContentBlock, OutputGuardConfig, ToolOutput};
use std::path::PathBuf;
use uuid::Uuid;

/// Guards tool outputs against overflowing the LLM context window by storing
/// oversized text in a `BlobSink` (or temp file fallback) and keeping head + tail.
#[derive(Debug, Clone)]
pub struct OutputGuard {
    config: OutputGuardConfig,
    fallback_dir: PathBuf,
}

impl OutputGuard {
    pub fn new(config: OutputGuardConfig) -> Self {
        Self {
            config,
            fallback_dir: std::env::temp_dir().join("door-output"),
        }
    }

    pub fn with_fallback_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.fallback_dir = dir.into();
        self
    }

    pub fn config(&self) -> &OutputGuardConfig {
        &self.config
    }

    /// Checks `output` against configured byte/line limits. If over limit, persists
    /// the full text and replaces the text content with a head + tail excerpt.
    pub async fn apply(
        &self,
        tool_name: &str,
        mut output: ToolOutput,
        is_mcp: bool,
        blobs: Option<&dyn BlobSink>,
    ) -> (ToolOutput, Option<BlobHash>) {
        if self.config.exempt_tools.iter().any(|t| t == tool_name) {
            return (output, None);
        }

        let max_bytes = if is_mcp {
            self.config.mcp_max_bytes
        } else {
            self.config.max_bytes
        };
        let max_lines = self.config.max_lines;

        let mut text_parts: Vec<&str> = Vec::new();
        let mut non_text: Vec<ContentBlock> = Vec::new();
        for block in &output.content {
            match block {
                ContentBlock::Text { text } => text_parts.push(text.as_str()),
                other => non_text.push(other.clone()),
            }
        }

        if text_parts.is_empty() {
            return (output, None);
        }

        let full_text = if text_parts.len() == 1 {
            text_parts[0].to_string()
        } else {
            text_parts.join("\n")
        };

        let total_bytes = full_text.len();
        let total_lines = full_text.lines().count();

        let over_bytes = max_bytes > 0 && total_bytes > max_bytes;
        let over_lines = max_lines > 0 && total_lines > max_lines;
        if !over_bytes && !over_lines {
            return (output, None);
        }

        let mut saved_hash: Option<BlobHash> = None;
        let saved_location = if let Some(sink) = blobs {
            match sink.put_blob(full_text.as_bytes(), "text/plain; charset=utf-8").await {
                Ok(hash) => {
                    let loc = format!("blob {}", hash);
                    saved_hash = Some(hash);
                    loc
                }
                Err(err) => {
                    tracing::warn!("output_guard blob sink failed for {tool_name}: {err}");
                    self.write_temp_fallback(full_text.as_bytes()).await
                }
            }
        } else {
            self.write_temp_fallback(full_text.as_bytes()).await
        };

        let marker = format!(
            "\n\n[Output truncated: full {total_bytes} bytes ({total_lines} lines) saved as {saved_location}]\n\n"
        );

        let budget_bytes = if max_bytes > 0 {
            max_bytes.saturating_sub(marker.len())
        } else {
            total_bytes
        };
        let budget_lines = if max_lines > 0 {
            max_lines
        } else {
            total_lines
        };

        let truncated_text = truncate_head_tail(&full_text, budget_bytes, budget_lines, &marker);

        let mut new_content = Vec::with_capacity(non_text.len() + 1);
        new_content.push(ContentBlock::Text {
            text: truncated_text,
        });
        new_content.extend(non_text);
        output.content = new_content;

        (output, saved_hash)
    }

    async fn write_temp_fallback(&self, bytes: &[u8]) -> String {
        let filename = format!("output-{}.txt", Uuid::now_v7());
        let path = self.fallback_dir.join(filename);
        if let Err(err) = tokio::fs::create_dir_all(&self.fallback_dir).await {
            tracing::warn!("output_guard failed to create fallback dir: {err}");
            return "<unsaved>".to_string();
        }
        match tokio::fs::write(&path, bytes).await {
            Ok(()) => path.display().to_string(),
            Err(err) => {
                tracing::warn!("output_guard failed to write fallback file: {err}");
                "<unsaved>".to_string()
            }
        }
    }
}

fn truncate_head_tail(text: &str, max_bytes: usize, max_lines: usize, marker: &str) -> String {
    if max_bytes == 0 || max_lines == 0 {
        return marker.trim().to_string();
    }

    // Reserve roughly 60% for head and 40% for tail.
    let head_byte_budget = (max_bytes * 3) / 5;
    let tail_byte_budget = max_bytes.saturating_sub(head_byte_budget);
    let head_line_budget = ((max_lines * 3) / 5).max(1);
    let tail_line_budget = max_lines.saturating_sub(head_line_budget);

    let head = take_head(text, head_byte_budget, head_line_budget);
    let remaining = &text[head.len()..];
    let tail = if tail_byte_budget > 0 && tail_line_budget > 0 && !remaining.is_empty() {
        take_tail(remaining, tail_byte_budget, tail_line_budget)
    } else {
        ""
    };

    if head.len() + tail.len() >= text.len() {
        return text.to_string();
    }

    let mut out = String::with_capacity(head.len() + marker.len() + tail.len());
    out.push_str(head.trim_end_matches('\n'));
    out.push_str(marker);
    out.push_str(tail.trim_start_matches('\n'));
    out
}

fn take_head(text: &str, max_bytes: usize, max_lines: usize) -> &str {
    let mut end = 0;
    for (lines, chunk) in text.split_inclusive('\n').enumerate() {
        if lines >= max_lines {
            break;
        }
        if end + chunk.len() > max_bytes {
            if end == 0 {
                end = floor_char_boundary(text, max_bytes);
            }
            break;
        }
        end += chunk.len();
    }
    &text[..end]
}

fn take_tail(text: &str, max_bytes: usize, max_lines: usize) -> &str {
    let mut start = text.len();
    for (lines, chunk) in text.split_inclusive('\n').rev().enumerate() {
        if lines >= max_lines {
            break;
        }
        if (text.len() - start) + chunk.len() > max_bytes {
            if start == text.len() {
                let raw_start = text.len().saturating_sub(max_bytes);
                start = ceil_char_boundary(text, raw_start);
            }
            break;
        }
        start -= chunk.len();
    }
    &text[start..]
}

fn floor_char_boundary(s: &str, index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    let mut i = index;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    let mut i = index;
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}
