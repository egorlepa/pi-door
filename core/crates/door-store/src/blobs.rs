use crate::{DoorStore, now_ms, set_owner_only_file_perms, sql_err, u64_to_i64};
use door_proto::{BlobHash, DoorError, DoorResult, NodeId};
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use uuid::Uuid;

impl DoorStore {
    fn blob_path(&self, digest_lower: &str) -> PathBuf {
        self.blobs_dir.join(&digest_lower[..2]).join(digest_lower)
    }

    /// Computes the SHA-256 content-addressed hash for `bytes` without writing to disk.
    pub fn hash_blob(bytes: &[u8]) -> BlobHash {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        BlobHash(hex::encode(hasher.finalize()))
    }

    /// Stores bytes content-addressed by SHA-256 in `<blobs_dir>/<first2>/<sha256>`.
    /// Writes atomically via temp file + rename and deduplicates existing blobs.
    pub fn put_blob(
        &self,
        node_id: &NodeId,
        bytes: &[u8],
        mime_type: &str,
    ) -> DoorResult<BlobHash> {
        let digest = Self::hash_blob(bytes).0;
        let byte_len = u64_to_i64(bytes.len() as u64, "byte_len")?;

        let subdir = self.blobs_dir.join(&digest[..2]);
        let final_path = subdir.join(&digest);

        if !final_path.exists() {
            fs::create_dir_all(&subdir)?;
            let tmp_path = subdir.join(format!(".tmp-{}", Uuid::new_v4()));

            let write_result = (|| -> DoorResult<()> {
                let mut file = File::create(&tmp_path)?;
                file.write_all(bytes)?;
                file.sync_all()?;
                drop(file);
                set_owner_only_file_perms(&tmp_path)?;
                fs::rename(&tmp_path, &final_path)?;
                Ok(())
            })();

            if let Err(err) = write_result {
                let _ = fs::remove_file(&tmp_path);
                return Err(err);
            }
        }

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT OR IGNORE INTO blobs (sha256, node_id, mime_type, byte_len, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![digest, node_id.as_str(), mime_type, byte_len, now_ms()],
        )
        .map_err(sql_err)?;

        Ok(BlobHash(digest))
    }

    /// Reads blob bytes and MIME type by SHA-256 hash.
    pub fn get_blob(&self, hash: &BlobHash) -> DoorResult<(Vec<u8>, String)> {
        if !BlobHash::is_valid(hash.as_str()) {
            return Err(DoorError::InvalidArgument(format!(
                "invalid blob hash: {hash}"
            )));
        }
        let digest = hash.as_str().to_ascii_lowercase();

        let mime_type: Option<String> = {
            let conn = self.lock_conn()?;
            conn.query_row(
                "SELECT mime_type FROM blobs WHERE sha256 = ?1",
                params![digest],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_err)?
        };

        let Some(mime_type) = mime_type else {
            return Err(DoorError::NotFound(format!("blob {digest}")));
        };

        let path = self.blob_path(&digest);
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Err(DoorError::NotFound(format!("blob file {digest}")));
            }
            Err(e) => return Err(e.into()),
        };

        Ok((bytes, mime_type))
    }

    // Async wrappers executed on Tokio's blocking pool.

    pub async fn put_blob_async(
        &self,
        node_id: NodeId,
        bytes: Vec<u8>,
        mime_type: String,
    ) -> DoorResult<BlobHash> {
        self.run_blocking(move |s| s.put_blob(&node_id, &bytes, &mime_type))
            .await
    }

    pub async fn get_blob_async(&self, hash: BlobHash) -> DoorResult<(Vec<u8>, String)> {
        self.run_blocking(move |s| s.get_blob(&hash)).await
    }
}
