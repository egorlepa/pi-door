use crate::{assert_not_credential_file, resolve_tool_path, BlobSink};
use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use door_proto::{
    BlobHash, ContentBlock, DoorError, DoorResult, Tool, ToolContext, ToolDefinition, ToolExposure,
    ToolOutput, MAX_IMAGE_DIMENSION, MAX_IMAGE_ENCODED_BYTES, MAX_IMAGE_INPUT_BYTES,
};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat};
use serde_json::{json, Value};
use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, BufReader};

pub const DEFAULT_READ_MAX_LINES: usize = 2000;
pub const DEFAULT_READ_MAX_BYTES: usize = 50 * 1024;
const PROBE_BYTES: usize = 8192;
const SKIP_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Clone, Default)]
pub struct ReadTool {
    blob_sink: Option<Arc<dyn BlobSink>>,
}

impl ReadTool {
    pub fn new() -> Self {
        Self { blob_sink: None }
    }

    pub fn with_blob_sink(mut self, sink: Arc<dyn BlobSink>) -> Self {
        self.blob_sink = Some(sink);
        self
    }
}

#[async_trait]
impl Tool for ReadTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "read".to_string(),
            description: "Read a file (text or image). Text reads default to 2000 lines / 50KB with optional 1-indexed offset and limit. Images are resized to fit 1568px.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to the file to read (relative to cwd, absolute, or ~/...)."
                    },
                    "offset": {
                        "type": "integer",
                        "description": "1-indexed line number to start reading from (text files only).",
                        "minimum": 1
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of lines to return (text files only).",
                        "minimum": 1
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

        let offset = args
            .get("offset")
            .and_then(Value::as_u64)
            .map(|v| v.max(1) as usize)
            .unwrap_or(1);
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map(|v| (v.max(1) as usize).min(DEFAULT_READ_MAX_LINES))
            .unwrap_or(DEFAULT_READ_MAX_LINES);

        let path = resolve_tool_path(raw_path, &ctx.cwd);
        assert_not_credential_file(&path)?;

        let meta = match tokio::fs::metadata(&path).await {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(ToolOutput::error(format!("File not found: {}", path.display())));
            }
            Err(err) => {
                return Ok(ToolOutput::error(format!("Failed to access {}: {err}", path.display())));
            }
        };

        if meta.is_dir() {
            return Ok(ToolOutput::error(format!(
                "Path is a directory, not a file: {}",
                path.display()
            )));
        }

        if !meta.is_file() {
            return Err(DoorError::InvalidArgument("not a regular file".to_string()));
        }

        if let Some(ext_fmt) = image_format_from_ext(&path) {
            return self.read_image(&path, meta.len(), Some(ext_fmt)).await;
        }

        // Read only a small prefix first to detect extensionless images or binary files.
        let mut file = match tokio::fs::File::open(&path).await {
            Ok(f) => f,
            Err(err) => {
                return Ok(ToolOutput::error(format!("Failed to read {}: {err}", path.display())));
            }
        };

        let mut probe = Vec::with_capacity(PROBE_BYTES.min(meta.len() as usize));
        if let Err(err) = (&mut file)
            .take(PROBE_BYTES as u64)
            .read_to_end(&mut probe)
            .await
        {
            return Ok(ToolOutput::error(format!("Failed to read {}: {err}", path.display())));
        }

        if let Ok(fmt) = image::guess_format(&probe)
            && matches!(
                fmt,
                ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::WebP
            )
        {
            return self.read_image(&path, meta.len(), Some(fmt)).await;
        }

        if probe.contains(&0) {
            return Ok(ToolOutput::error(format!(
                "Cannot read binary file as text: {} ({} bytes)",
                path.display(),
                meta.len()
            )));
        }

        // Rewind to start and stream line-by-line with O(limit) memory.
        if let Err(err) = file.seek(std::io::SeekFrom::Start(0)).await {
            return Ok(ToolOutput::error(format!("Failed to seek {}: {err}", path.display())));
        }

        stream_text_output(&path, file, offset, limit).await
    }
}

impl ReadTool {
    async fn read_image(
        &self,
        path: &Path,
        file_len: u64,
        hint: Option<ImageFormat>,
    ) -> DoorResult<ToolOutput> {
        if file_len as usize > MAX_IMAGE_INPUT_BYTES {
            return Ok(ToolOutput::error(format!(
                "Image {} exceeds maximum input size ({} > {} bytes)",
                path.display(),
                file_len,
                MAX_IMAGE_INPUT_BYTES
            )));
        }

        let file = match tokio::fs::File::open(path).await {
            Ok(f) => f,
            Err(err) => {
                return Ok(ToolOutput::error(format!("Failed to read {}: {err}", path.display())));
            }
        };

        let mut bytes = Vec::with_capacity((file_len as usize).min(MAX_IMAGE_INPUT_BYTES));
        if let Err(err) = file
            .take((MAX_IMAGE_INPUT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await
        {
            return Ok(ToolOutput::error(format!("Failed to read {}: {err}", path.display())));
        }

        if bytes.len() > MAX_IMAGE_INPUT_BYTES {
            return Ok(ToolOutput::error(format!(
                "Image {} exceeds maximum input size (> {} bytes)",
                path.display(),
                MAX_IMAGE_INPUT_BYTES
            )));
        }

        let fmt = image::guess_format(&bytes).ok().or(hint).unwrap_or(ImageFormat::Png);
        self.encode_and_return_image(path, &bytes, fmt).await
    }

    async fn encode_and_return_image(
        &self,
        path: &Path,
        bytes: &[u8],
        fmt: ImageFormat,
    ) -> DoorResult<ToolOutput> {
        let bytes_owned = bytes.to_vec();
        let processed = tokio::task::spawn_blocking(move || process_image(&bytes_owned, fmt))
            .await
            .map_err(|e| DoorError::Internal(format!("image task join error: {e}")))?;

        let img_data = match processed {
            Ok(data) => data,
            Err(msg) => return Ok(ToolOutput::error(format!("Failed to decode {}: {msg}", path.display()))),
        };

        let blob_hash: Option<BlobHash> = if let Some(sink) = &self.blob_sink {
            sink.put_blob(&img_data.bytes, img_data.mime_type).await.ok()
        } else {
            None
        };

        let encoded_b64 = BASE64.encode(&img_data.bytes);
        let note = if img_data.resized {
            format!(
                "Read image {} ({}x{} -> {}x{}, {}, {} bytes)",
                path.display(),
                img_data.orig_width,
                img_data.orig_height,
                img_data.width,
                img_data.height,
                img_data.mime_type,
                img_data.bytes.len()
            )
        } else {
            format!(
                "Read image {} ({}x{}, {}, {} bytes)",
                path.display(),
                img_data.width,
                img_data.height,
                img_data.mime_type,
                img_data.bytes.len()
            )
        };

        Ok(ToolOutput {
            content: vec![
                ContentBlock::Text { text: note },
                ContentBlock::Image {
                    data: Some(encoded_b64),
                    mime_type: img_data.mime_type.to_string(),
                    blob_hash,
                    url: None,
                },
            ],
            is_error: false,
            details: Some(json!({
                "path": path.display().to_string(),
                "width": img_data.width,
                "height": img_data.height,
                "origWidth": img_data.orig_width,
                "origHeight": img_data.orig_height,
                "resized": img_data.resized,
                "mimeType": img_data.mime_type,
                "bytes": img_data.bytes.len(),
            })),
        })
    }
}

struct ProcessedImage {
    bytes: Vec<u8>,
    mime_type: &'static str,
    orig_width: u32,
    orig_height: u32,
    width: u32,
    height: u32,
    resized: bool,
}

fn process_image(raw: &[u8], fmt: ImageFormat) -> Result<ProcessedImage, String> {
    let img = image::load_from_memory(raw).map_err(|e| e.to_string())?;
    let orig_width = img.width();
    let orig_height = img.height();

    let (final_img, resized) = if orig_width > MAX_IMAGE_DIMENSION || orig_height > MAX_IMAGE_DIMENSION {
        (
            img.resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, FilterType::Lanczos3),
            true,
        )
    } else {
        (img, false)
    };

    let width = final_img.width();
    let height = final_img.height();

    let (bytes, mime_type) = match fmt {
        ImageFormat::Jpeg => {
            let mut buf = encode_jpeg(&final_img, 85)?;
            if buf.len() > MAX_IMAGE_ENCODED_BYTES {
                buf = encode_jpeg(&final_img, 80)?;
            }
            (buf, "image/jpeg")
        }
        _ => {
            let png = encode_png(&final_img)?;
            if png.len() <= MAX_IMAGE_ENCODED_BYTES {
                (png, "image/png")
            } else {
                let jpeg = encode_jpeg(&final_img, 80)?;
                (jpeg, "image/jpeg")
            }
        }
    };

    Ok(ProcessedImage {
        bytes,
        mime_type,
        orig_width,
        orig_height,
        width,
        height,
        resized,
    })
}

fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    img.write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(buf)
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let rgb = img.to_rgb8();
    let mut buf = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
    encoder.encode_image(&rgb).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn image_format_from_ext(path: &Path) -> Option<ImageFormat> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(ImageFormat::Png),
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "gif" => Some(ImageFormat::Gif),
        "webp" => Some(ImageFormat::WebP),
        _ => None,
    }
}

async fn stream_text_output(
    path: &Path,
    file: tokio::fs::File,
    offset: usize,
    limit: usize,
) -> DoorResult<ToolOutput> {
    let mut reader = BufReader::with_capacity(SKIP_CHUNK_BYTES, file);
    let mut current_line = 1usize;
    let mut saw_any_byte = false;

    // Skip lines before `offset` in bounded chunks so even multi-GB lines cannot OOM.
    while current_line < offset {
        let buf = reader
            .fill_buf()
            .await
            .map_err(DoorError::Io)?;
        if buf.is_empty() {
            break;
        }
        saw_any_byte = true;
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            current_line += 1;
            let consume = pos + 1;
            reader.consume(consume);
        } else {
            let len = buf.len();
            reader.consume(len);
        }
    }

    // Check whether file ended before `offset`.
    let first_buf = reader.fill_buf().await.map_err(DoorError::Io)?;
    if first_buf.is_empty() {
        if !saw_any_byte && offset == 1 {
            return Ok(ToolOutput {
                content: vec![ContentBlock::Text {
                    text: String::new(),
                }],
                is_error: false,
                details: Some(json!({
                    "path": path.display().to_string(),
                    "totalLines": 0,
                    "startLine": 1,
                    "endLine": 0,
                    "truncated": false,
                })),
            });
        }
        let total_lines = current_line.saturating_sub(1);
        return Ok(ToolOutput::error(format!(
            "Offset {offset} is beyond end of file ({total_lines} lines): {}",
            path.display()
        )));
    }

    // Stream lines up to `limit` and `DEFAULT_READ_MAX_BYTES`.
    let mut out_bytes: Vec<u8> = Vec::new();
    let mut emitted_lines = 0usize;
    let mut line_buf: Vec<u8> = Vec::new();
    let mut truncated_by_bytes = false;
    let mut truncated_by_lines = false;
    let mut has_more = false;
    let mut mid_line_truncated = false;

    while emitted_lines < limit {
        line_buf.clear();
        let mut eof = false;
        let mut hit_newline = false;
        let mut line_capped = false;

        // Read one line bounded to at most DEFAULT_READ_MAX_BYTES + 1 bytes.
        loop {
            let buf = reader.fill_buf().await.map_err(DoorError::Io)?;
            if buf.is_empty() {
                eof = true;
                break;
            }
            if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                let take_len = pos;
                let remaining_cap = (DEFAULT_READ_MAX_BYTES + 1).saturating_sub(line_buf.len());
                if take_len > remaining_cap {
                    line_buf.extend_from_slice(&buf[..remaining_cap]);
                    reader.consume(remaining_cap);
                    line_capped = true;
                    break;
                }
                line_buf.extend_from_slice(&buf[..take_len]);
                reader.consume(pos + 1);
                hit_newline = true;
                break;
            } else {
                let remaining_cap = (DEFAULT_READ_MAX_BYTES + 1).saturating_sub(line_buf.len());
                if buf.len() > remaining_cap {
                    line_buf.extend_from_slice(&buf[..remaining_cap]);
                    reader.consume(remaining_cap);
                    line_capped = true;
                    break;
                }
                let len = buf.len();
                line_buf.extend_from_slice(buf);
                reader.consume(len);
            }
        }

        if eof && line_buf.is_empty() {
            break;
        }

        let sep = usize::from(emitted_lines > 0);
        if out_bytes.len() + sep + line_buf.len() > DEFAULT_READ_MAX_BYTES {
            if emitted_lines == 0 {
                let cut = floor_utf8_prefix_len(&line_buf, DEFAULT_READ_MAX_BYTES);
                out_bytes.extend_from_slice(&line_buf[..cut]);
                emitted_lines = 1;
                mid_line_truncated = true;
            }
            truncated_by_bytes = true;
            has_more = true;
            break;
        }

        if sep == 1 {
            out_bytes.push(b'\n');
        }
        out_bytes.extend_from_slice(&line_buf);
        emitted_lines += 1;

        if line_capped {
            truncated_by_bytes = true;
            mid_line_truncated = true;
            has_more = true;
            break;
        }
        if !hit_newline {
            break;
        }
    }

    // If we stopped at `limit` without hitting byte cap, peek one byte to see if more lines exist.
    if !has_more && emitted_lines >= limit {
        let peek = reader.fill_buf().await.map_err(DoorError::Io)?;
        if !peek.is_empty() {
            truncated_by_lines = true;
            has_more = true;
        }
    }

    let mut out = String::from_utf8_lossy(&out_bytes).into_owned();
    let end_line = offset + emitted_lines - 1;
    let truncated = truncated_by_bytes || truncated_by_lines;

    if truncated {
        let next_offset = end_line + 1;
        if mid_line_truncated {
            out.push_str(&format!(
                "\n\n[Output truncated at {} bytes on line {offset}-{end_line}. Use offset={next_offset} to continue reading.]",
                DEFAULT_READ_MAX_BYTES
            ));
        } else if truncated_by_bytes {
            out.push_str(&format!(
                "\n\n[Showing lines {offset}-{end_line} (capped at {} bytes). Use offset={next_offset} to continue reading.]",
                DEFAULT_READ_MAX_BYTES
            ));
        } else {
            out.push_str(&format!(
                "\n\n[Showing lines {offset}-{end_line}. Use offset={next_offset} to continue reading.]"
            ));
        }
    }

    let total_lines_val = if has_more {
        Value::Null
    } else {
        json!(end_line)
    };

    Ok(ToolOutput {
        content: vec![ContentBlock::Text { text: out }],
        is_error: false,
        details: Some(json!({
            "path": path.display().to_string(),
            "totalLines": total_lines_val,
            "startLine": offset,
            "endLine": end_line,
            "truncated": truncated,
            "hasMore": has_more,
        })),
    })
}

fn floor_utf8_prefix_len(bytes: &[u8], max_bytes: usize) -> usize {
    let slice = &bytes[..bytes.len().min(max_bytes)];
    match std::str::from_utf8(slice) {
        Ok(_) => slice.len(),
        Err(err) => err.valid_up_to(),
    }
}
