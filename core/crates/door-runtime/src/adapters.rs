use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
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

/// Standard base64 encoder (RFC 4648).
pub fn encode_base64(input: &[u8]) -> String {
    STANDARD.encode(input)
}

/// Base64 decoder ignoring ASCII whitespace, accepting standard (`+`/`/`) and
/// URL-safe (`-`/`_`) alphabets with or without `=` padding.
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.contains(&b'=') {
        STANDARD
            .decode(&clean)
            .or_else(|_| URL_SAFE.decode(&clean))
            .ok()
    } else {
        STANDARD_NO_PAD
            .decode(&clean)
            .or_else(|_| URL_SAFE_NO_PAD.decode(&clean))
            .ok()
    }
}
