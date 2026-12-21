pub mod config;
pub mod error;
pub mod events;
pub mod ids;
pub mod message;
pub mod traits;
pub mod workspace;

pub use config::*;
pub use error::*;
pub use events::*;
pub use ids::*;
pub use message::*;
pub use traits::*;
pub use workspace::*;

pub const MAX_IMAGE_DIMENSION: u32 = 1568;
pub const MAX_IMAGE_INPUT_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_IMAGE_ENCODED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_IMAGES_PER_MESSAGE: usize = 8;
pub const MAX_MESSAGE_CHARS: usize = 512_000;
pub const MAX_FILE_PREVIEW_BYTES: usize = 512 * 1024;
pub const MAX_TREE_ENTRIES: usize = 1000;
pub const MAX_GIT_STATUS_FILES: usize = 500;
pub const MAX_GIT_DIFF_BYTES: usize = 512 * 1024;
/// Process exit code returned by `door serve` after draining to a restart checkpoint
/// so an external service manager (e.g. systemd `RestartForceExitStatus=75`) restarts it.
pub const RESTART_EXIT_CODE: i32 = 75;

pub fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
}

/// Expands leading `~` or `~/` using `$HOME`.
pub fn expand_home(raw: &str) -> std::path::PathBuf {
    if raw == "~" {
        if let Some(home) = home_dir() {
            return home;
        }
    } else if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    std::path::PathBuf::from(raw)
}
