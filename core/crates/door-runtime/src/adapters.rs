use async_trait::async_trait;
use door_mcp::McpPersistence;
use door_proto::{BlobHash, ContentBlock, DoorResult, NodeId};
use door_store::DoorStore;
use door_tools::BlobSink;

/// Adapts `DoorStore` to `door_tools::BlobSink` so `ReadTool`, `OutputGuard`,
/// and `ProcessSupervisor` persist large outputs and images in content-addressed blobs.
#[derive(Clone, Debug)]
pub struct StoreBlobSink {
    pub store: DoorStore,
    pub node_id: NodeId,
}

impl StoreBlobSink {
    pub fn new(store: DoorStore, node_id: NodeId) -> Self {
        Self { store, node_id }
    }
}

#[async_trait]
impl BlobSink for StoreBlobSink {
    async fn put_blob(&self, bytes: &[u8], mime_type: &str) -> DoorResult<BlobHash> {
        self.store
            .put_blob_async(
                self.node_id.clone(),
                bytes.to_vec(),
                mime_type.to_string(),
            )
            .await
    }
}

/// Adapts `DoorStore` to `door_mcp::McpPersistence` for OAuth tokens and project trust.
#[derive(Clone, Debug)]
pub struct StoreMcpPersistence {
    pub store: DoorStore,
}

impl StoreMcpPersistence {
    pub fn new(store: DoorStore) -> Self {
        Self { store }
    }
}

#[async_trait]
impl McpPersistence for StoreMcpPersistence {
    async fn get_oauth_token(&self, server_name: &str) -> DoorResult<Option<String>> {
        self.store
            .get_oauth_token_async(server_name.to_string())
            .await
    }

    async fn set_oauth_token(&self, server_name: &str, token_json: &str) -> DoorResult<()> {
        self.store
            .set_oauth_token_async(server_name.to_string(), token_json.to_string())
            .await
    }

    async fn delete_oauth_token(&self, server_name: &str) -> DoorResult<()> {
        let _ = self
            .store
            .delete_oauth_token_async(server_name.to_string())
            .await?;
        Ok(())
    }

    async fn is_project_trusted(&self, project_path: &str) -> DoorResult<bool> {
        self.store.is_trusted_async(project_path.to_string()).await
    }

    async fn set_project_trusted(&self, project_path: &str, trusted: bool) -> DoorResult<()> {
        self.store
            .set_trusted_async(project_path.to_string(), trusted)
            .await
    }
}

/// Persists inline base64 image blocks into `DoorStore` blobs, attaching `blob_hash`
/// and `/api/blobs/<hash>` URL while stripping inline base64 from SQLite entries.
/// Also strips redundant inline base64 from blocks that already carry a `blob_hash`.
pub async fn persist_image_blocks(
    blocks: Vec<ContentBlock>,
    store: &DoorStore,
    node_id: &NodeId,
) -> DoorResult<Vec<ContentBlock>> {
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block {
            ContentBlock::Image {
                data: Some(_),
                mime_type,
                blob_hash: Some(hash),
                url,
            } => {
                let blob_url = url.unwrap_or_else(|| format!("/api/blobs/{}", hash.as_str()));
                out.push(ContentBlock::Image {
                    data: None,
                    mime_type,
                    blob_hash: Some(hash),
                    url: Some(blob_url),
                });
            }
            ContentBlock::Image {
                data: Some(raw_b64),
                mime_type,
                blob_hash: None,
                url,
            } => {
                let stripped = raw_b64
                    .split_once(',')
                    .map(|(_, rest)| rest)
                    .unwrap_or(&raw_b64);
                if let Some(bytes) = decode_base64(stripped) {
                    let hash = store
                        .put_blob_async(node_id.clone(), bytes, mime_type.clone())
                        .await?;
                    let blob_url = url.unwrap_or_else(|| format!("/api/blobs/{}", hash.as_str()));
                    out.push(ContentBlock::Image {
                        data: None,
                        mime_type,
                        blob_hash: Some(hash),
                        url: Some(blob_url),
                    });
                } else {
                    out.push(ContentBlock::Image {
                        data: Some(raw_b64),
                        mime_type,
                        blob_hash: None,
                        url,
                    });
                }
            }
            ContentBlock::Image {
                data: None,
                mime_type,
                blob_hash: Some(hash),
                url: None,
            } => {
                let blob_url = format!("/api/blobs/{}", hash.as_str());
                out.push(ContentBlock::Image {
                    data: None,
                    mime_type,
                    blob_hash: Some(hash),
                    url: Some(blob_url),
                });
            }
            other => out.push(other),
        }
    }
    Ok(out)
}

/// Hydrates `ContentBlock::Image` entries that carry a `blob_hash` but no inline `data`,
/// loading bytes from `DoorStore` and base64-encoding them for LLM wire adapters.
pub fn hydrate_image_blocks(blocks: &[ContentBlock], store: Option<&DoorStore>) -> Vec<ContentBlock> {
    blocks
        .iter()
        .map(|block| match block {
            ContentBlock::Image {
                data: None,
                mime_type,
                blob_hash: Some(hash),
                url,
            } => {
                if let Some(st) = store
                    && let Ok((bytes, stored_mime)) = st.get_blob(hash)
                {
                    let effective_mime = if mime_type.is_empty() {
                        stored_mime
                    } else {
                        mime_type.clone()
                    };
                    return ContentBlock::Image {
                        data: Some(encode_base64(&bytes)),
                        mime_type: effective_mime,
                        blob_hash: Some(hash.clone()),
                        url: url.clone(),
                    };
                }
                block.clone()
            }
            other => other.clone(),
        })
        .collect()
}

/// Pure-Rust standard base64 encoder (RFC 4648) avoiding extra crate dependencies.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

/// Pure-Rust standard base64 decoder ignoring ASCII whitespace.
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    let mut pad = 0usize;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            vals.push(0u8);
            continue;
        }
        if pad > 0 {
            return None;
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        vals.push(v);
    }
    if vals.len() % 4 != 0 || pad > 2 {
        return None;
    }
    let mut out = Vec::with_capacity((vals.len() / 4) * 3);
    for chunk in vals.as_chunks::<4>().0 {
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
    }
    for _ in 0..pad {
        out.pop();
    }
    Some(out)
}
