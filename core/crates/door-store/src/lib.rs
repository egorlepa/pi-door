macro_rules! async_store {
    ($( $name:ident ( $( $arg:ident : $ty:ty ),* $(,)? ) -> $ret:ty => |$s:ident| $body:expr ; )*) => {
        impl DoorStore {
            $(
                pub async fn $name(&self $(, $arg: $ty )*) -> DoorResult<$ret> {
                    self.run_blocking(move |$s| $body).await
                }
            )*
        }
    };
}

pub mod blobs;
pub mod entries;
pub mod models;
pub mod schema;
pub mod sessions;
pub mod state;

#[cfg(test)]
mod tests;

pub use models::{
    ImportOutcome, ImportSessionData, NewSessionRecord, SessionDialogueEntry,
    SessionDialogueWindow, SessionSearchHit, SessionSearchQuery, SessionSearchSnippet,
    StoredSession,
};
pub use state::FedOutboxItem;

use chrono::Utc;
use door_proto::{DoorError, DoorResult};
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Clone)]
pub struct DoorStore {
    conn: Arc<Mutex<Connection>>,
    blobs_dir: Arc<PathBuf>,
}

impl std::fmt::Debug for DoorStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DoorStore")
            .field("blobs_dir", &self.blobs_dir)
            .finish_non_exhaustive()
    }
}

impl DoorStore {
    /// Opens (or creates) a SQLite WAL database at `db_path` and stores blobs under `blobs_dir`.
    /// On Unix, restricts database file permissions to `0600`.
    pub fn open(db_path: PathBuf, blobs_dir: PathBuf) -> DoorResult<Self> {
        if let Some(parent) = db_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        fs::create_dir_all(&blobs_dir)?;

        let conn = Connection::open(&db_path).map_err(sql_err)?;
        set_owner_only_file_perms(&db_path)?;

        schema::configure_connection(&conn, true)?;
        schema::migrate(&conn)?;

        // Re-apply permissions after WAL setup and tighten sidecar files if present.
        set_owner_only_file_perms(&db_path)?;
        for suffix in ["-wal", "-shm"] {
            let mut sidecar = db_path.as_os_str().to_os_string();
            sidecar.push(suffix);
            let sidecar_path = PathBuf::from(sidecar);
            if sidecar_path.exists() {
                let _ = set_owner_only_file_perms(&sidecar_path);
            }
        }

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            blobs_dir: Arc::new(blobs_dir),
        })
    }

    /// Opens an in-memory SQLite database backed by `blobs_dir` for tests.
    pub fn open_in_memory(blobs_dir: PathBuf) -> DoorResult<Self> {
        fs::create_dir_all(&blobs_dir)?;
        let conn = Connection::open_in_memory().map_err(sql_err)?;
        schema::configure_connection(&conn, false)?;
        schema::migrate(&conn)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            blobs_dir: Arc::new(blobs_dir),
        })
    }

    pub fn blobs_dir(&self) -> &Path {
        &self.blobs_dir
    }

    pub(crate) fn lock_conn(&self) -> DoorResult<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| DoorError::Internal("door-store connection mutex poisoned".to_string()))
    }

    pub(crate) async fn run_blocking<T, F>(&self, f: F) -> DoorResult<T>
    where
        T: Send + 'static,
        F: FnOnce(DoorStore) -> DoorResult<T> + Send + 'static,
    {
        let store = self.clone();
        tokio::task::spawn_blocking(move || f(store))
            .await
            .map_err(|e| DoorError::Internal(format!("blocking store task failed: {e}")))?
    }
}

/// Parses an RFC 3339 / ISO-8601 timestamp string into Unix epoch milliseconds.
pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub(crate) fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub(crate) fn sql_err(err: rusqlite::Error) -> DoorError {
    DoorError::Storage(err.to_string())
}

pub(crate) fn u64_to_i64(value: u64, field: &str) -> DoorResult<i64> {
    i64::try_from(value)
        .map_err(|_| DoorError::InvalidArgument(format!("{field} overflows i64: {value}")))
}

#[cfg(unix)]
fn set_owner_only_file_perms(path: &Path) -> DoorResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let perms = fs::Permissions::from_mode(0o600);
    fs::set_permissions(path, perms)?;
    Ok(())
}

#[cfg(not(unix))]
fn set_owner_only_file_perms(_path: &Path) -> DoorResult<()> {
    Ok(())
}
