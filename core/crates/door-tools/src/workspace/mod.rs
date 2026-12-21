pub mod files;
pub mod folders;
pub mod git;

pub use files::{
    list_file_tree, read_file_preview, read_raw_file, resolve_workspace_path,
    search_workspace_files, search_workspace_files_with_options, watch_directory,
    MAX_RAW_FILE_BYTES,
};
pub use folders::{list_folders, search_folders};
pub use git::{get_git_diff, get_git_diff_with_old_path, get_git_status};

/// Shared 4-tier prefix/substring ranking for file and folder search.
pub(super) fn match_score(q_lower: &str, name: &str, full_path: &str) -> Option<u8> {
    if q_lower.is_empty() {
        return Some(3);
    }
    let name_lower = name.to_ascii_lowercase();
    if name_lower == q_lower {
        Some(0)
    } else if name_lower.starts_with(q_lower) {
        Some(1)
    } else if name_lower.contains(q_lower) {
        Some(2)
    } else if full_path.to_ascii_lowercase().contains(q_lower) {
        Some(3)
    } else {
        None
    }
}

/// Sorts ranked search entries by score, then shorter path, then lexicographically.
pub(super) fn sort_scored<T>(items: &mut [(u8, T)], key: impl Fn(&T) -> &str) {
    items.sort_by(|a, b| {
        let (ka, kb) = (key(&a.1), key(&b.1));
        a.0.cmp(&b.0)
            .then_with(|| ka.len().cmp(&kb.len()))
            .then_with(|| ka.cmp(kb))
    });
}
