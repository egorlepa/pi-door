use crate::{expand_home, trim_incomplete_utf8};
use door_proto::{
    DoorError, DoorResult, GitChangedFile, GitDiffResponse, GitStatusResponse, MAX_GIT_DIFF_BYTES,
    MAX_GIT_STATUS_FILES,
};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const GIT_TIMEOUT_SECS: u64 = 10;

const BASE_GIT_ARGS: &[&str] = &[
    "--no-optional-locks",
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.sshCommand=false",
];

struct GitOutput {
    code: i32,
    stdout: Vec<u8>,
}

async fn run_git(cwd: &Path, args: &[&str]) -> DoorResult<GitOutput> {
    let mut cmd = Command::new("git");
    cmd.args(BASE_GIT_ARGS)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let fut = cmd.output();
    let output = tokio::time::timeout(Duration::from_secs(GIT_TIMEOUT_SECS), fut)
        .await
        .map_err(|_| DoorError::Timeout("git command timed out".to_string()))?
        .map_err(|e| DoorError::Internal(format!("failed to execute git: {e}")))?;

    Ok(GitOutput {
        code: output.status.code().unwrap_or(-1),
        stdout: output.stdout,
    })
}

async fn detect_repo(dir: &Path) -> Option<(String, String)> {
    let out = run_git(dir, &["rev-parse", "--show-toplevel", "--git-dir"])
        .await
        .ok()?;
    if out.code != 0 {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let root = lines.next()?.trim().to_string();
    let git_dir = lines.next()?.trim().to_string();
    let abs_git_dir = if Path::new(&git_dir).is_absolute() {
        git_dir
    } else {
        dir.join(&git_dir).display().to_string()
    };
    Some((root, abs_git_dir))
}

/// Returns git repository status parsed from `git status --porcelain=v1 -b -z`.
pub async fn get_git_status(dir: &str) -> DoorResult<GitStatusResponse> {
    let target = expand_home(dir.trim());
    if !target.exists() {
        return Err(DoorError::NotFound(format!("{}", target.display())));
    }

    let Some((repo_root, git_dir)) = detect_repo(&target).await else {
        return Ok(GitStatusResponse {
            is_repo: false,
            repo_root: None,
            git_dir: None,
            branch: None,
            detached: None,
            ahead: None,
            behind: None,
            files: Vec::new(),
            truncated: None,
            total_count: 0,
        });
    };

    let out = run_git(
        Path::new(&repo_root),
        &["status", "--porcelain=v1", "-b", "-z", "-uall"],
    )
    .await?;

    if out.code != 0 {
        return Err(DoorError::Internal("git status failed".to_string()));
    }

    let parsed = parse_porcelain_z(&out.stdout, &repo_root);
    let (branch, detached, ahead, behind, mut files) =
        (parsed.branch, parsed.detached, parsed.ahead, parsed.behind, parsed.files);
    let total_count = files.len();
    let truncated = if total_count > MAX_GIT_STATUS_FILES {
        files.truncate(MAX_GIT_STATUS_FILES);
        Some(true)
    } else {
        None
    };

    Ok(GitStatusResponse {
        is_repo: true,
        repo_root: Some(repo_root),
        git_dir: Some(git_dir),
        branch,
        detached,
        ahead,
        behind,
        files,
        truncated,
        total_count,
    })
}

struct ParsedPorcelain {
    branch: Option<String>,
    detached: Option<bool>,
    ahead: Option<u32>,
    behind: Option<u32>,
    files: Vec<GitChangedFile>,
}

fn parse_porcelain_z(raw: &[u8], repo_root: &str) -> ParsedPorcelain {
    let mut branch = None;
    let mut detached = None;
    let mut ahead = None;
    let mut behind = None;
    let mut files = Vec::new();

    let mut records = raw.split(|&b| b == 0).peekable();
    while let Some(rec) = records.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(header_bytes) = rec.strip_prefix(b"## ") {
            let header = String::from_utf8_lossy(header_bytes);
            let parsed = parse_branch_header(&header);
            branch = parsed.0;
            detached = parsed.1;
            ahead = parsed.2;
            behind = parsed.3;
            continue;
        }
        if rec.len() < 4 || rec[2] != b' ' {
            continue;
        }
        let x = rec[0] as char;
        let y = rec[1] as char;
        let xy = format!("{x}{y}");
        let rel_path = String::from_utf8_lossy(&rec[3..]).into_owned();

        let old_path = if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
            records
                .next()
                .filter(|b| !b.is_empty())
                .map(|b| String::from_utf8_lossy(b).into_owned())
        } else {
            None
        };

        let status = normalize_status(x, y);
        let untracked = xy == "??";
        let staged = !untracked && x != ' ' && x != '?';
        let unstaged = !untracked && y != ' ' && y != '?';
        let abs_path = join_repo_path(repo_root, &rel_path);

        files.push(GitChangedFile {
            path: rel_path,
            abs_path,
            status: status.to_string(),
            xy,
            old_path,
            staged,
            unstaged,
            untracked,
        });
    }

    ParsedPorcelain {
        branch,
        detached,
        ahead,
        behind,
        files,
    }
}

fn parse_branch_header(header: &str) -> (Option<String>, Option<bool>, Option<u32>, Option<u32>) {
    let body = header.trim();
    if body.is_empty() {
        return (None, None, None, None);
    }

    if body.starts_with("HEAD (no branch)") || body == "HEAD" {
        return (Some("HEAD".to_string()), Some(true), None, None);
    }

    if let Some(rest) = body.strip_prefix("No commits yet on ") {
        return (Some(rest.trim().to_string()), Some(false), None, None);
    }
    if let Some(rest) = body.strip_prefix("Initial commit on ") {
        return (Some(rest.trim().to_string()), Some(false), None, None);
    }

    let (branch_part, bracket_part) = if let Some((left, right)) = body.split_once(" [") {
        (left.trim(), Some(right.trim_end_matches(']')))
    } else {
        (body, None)
    };

    let branch_name = branch_part
        .split("...")
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut ahead = None;
    let mut behind = None;
    if let Some(meta) = bracket_part {
        for part in meta.split(',') {
            let p = part.trim();
            if let Some(n) = p.strip_prefix("ahead ") {
                ahead = n.trim().parse::<u32>().ok();
            } else if let Some(n) = p.strip_prefix("behind ") {
                behind = n.trim().parse::<u32>().ok();
            }
        }
    }

    (branch_name, Some(false), ahead, behind)
}

fn normalize_status(x: char, y: char) -> &'static str {
    let xy = (x, y);
    if xy == ('?', '?') {
        return "?";
    }
    if matches!(
        xy,
        ('D', 'D')
            | ('A', 'U')
            | ('U', 'D')
            | ('U', 'A')
            | ('D', 'U')
            | ('A', 'A')
            | ('U', 'U')
    ) || x == 'U'
        || y == 'U'
    {
        return "U";
    }
    if x == 'R' || y == 'R' {
        return "R";
    }
    if x == 'C' || y == 'C' {
        return "C";
    }
    if x == 'D' || y == 'D' {
        return "D";
    }
    if x == 'A' || y == 'A' {
        return "A";
    }
    "M"
}

fn join_repo_path(repo_root: &str, rel_path: &str) -> String {
    let clean_root = if repo_root == "/" {
        ""
    } else {
        repo_root.trim_end_matches('/')
    };
    format!("{clean_root}/{}", rel_path.trim_start_matches('/'))
}

/// Returns unified diff (staged + unstaged, or untracked via `--no-index`) for a file,
/// capped at `MAX_GIT_DIFF_BYTES` with line addition/deletion counts.
pub async fn get_git_diff(dir: &str, file_path: &str) -> DoorResult<GitDiffResponse> {
    get_git_diff_with_old_path(dir, file_path, None).await
}

/// Same as `get_git_diff`, optionally accepting an explicit previous path for renames/copies.
pub async fn get_git_diff_with_old_path(
    dir: &str,
    file_path: &str,
    explicit_old_path: Option<&str>,
) -> DoorResult<GitDiffResponse> {
    let target = expand_home(dir.trim());
    let (repo_root, _) = detect_repo(&target).await.ok_or_else(|| {
        DoorError::InvalidArgument(format!("Not a git repository: {}", target.display()))
    })?;

    let root_path = Path::new(&repo_root);
    let abs_candidate = {
        let p = expand_home(file_path.trim());
        if p.is_absolute() {
            p
        } else {
            root_path.join(p)
        }
    };

    let rel_path = abs_candidate
        .strip_prefix(root_path)
        .unwrap_or_else(|_| Path::new(file_path.trim()))
        .to_string_lossy()
        .replace('\\', "/");
    let abs_path = join_repo_path(&repo_root, &rel_path);

    let normalized_old = explicit_old_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let p = expand_home(s);
            let abs = if p.is_absolute() { p } else { root_path.join(p) };
            abs.strip_prefix(root_path)
                .unwrap_or_else(|_| Path::new(s))
                .to_string_lossy()
                .replace('\\', "/")
        });

    let status_out = if let Some(ref old_rel) = normalized_old {
        run_git(
            root_path,
            &["status", "--porcelain=v1", "-z", "--", old_rel, &rel_path],
        )
        .await?
    } else {
        run_git(
            root_path,
            &["status", "--porcelain=v1", "-z", "--", &rel_path],
        )
        .await?
    };

    let matched_files = parse_porcelain_z(&status_out.stdout, &repo_root).files;
    let entry = matched_files.into_iter().find(|f| f.path == rel_path);

    let status = entry
        .as_ref()
        .map(|e| e.status.clone())
        .unwrap_or_else(|| {
            if normalized_old.is_some() {
                "R".to_string()
            } else {
                "M".to_string()
            }
        });
    let old_path = entry
        .as_ref()
        .and_then(|e| e.old_path.clone())
        .or(normalized_old);
    let is_untracked = entry.as_ref().is_some_and(|e| e.untracked);

    let diff_bytes = if is_untracked {
        let out = run_git(
            root_path,
            &[
                "diff",
                "--no-ext-diff",
                "--no-index",
                "--no-color",
                "--",
                "/dev/null",
                &rel_path,
            ],
        )
        .await?;
        out.stdout
    } else {
        let has_head = run_git(root_path, &["rev-parse", "--verify", "HEAD"])
            .await
            .is_ok_and(|o| o.code == 0);
        if has_head {
            let out = if let Some(ref old_rel) = old_path {
                run_git(
                    root_path,
                    &[
                        "diff",
                        "--no-ext-diff",
                        "--no-color",
                        "-M",
                        "HEAD",
                        "--",
                        old_rel,
                        &rel_path,
                    ],
                )
                .await?
            } else {
                run_git(
                    root_path,
                    &["diff", "--no-ext-diff", "--no-color", "HEAD", "--", &rel_path],
                )
                .await?
            };
            out.stdout
        } else {
            let cached = if let Some(ref old_rel) = old_path {
                run_git(
                    root_path,
                    &[
                        "diff",
                        "--no-ext-diff",
                        "--no-color",
                        "-M",
                        "--cached",
                        "--",
                        old_rel,
                        &rel_path,
                    ],
                )
                .await?
            } else {
                run_git(
                    root_path,
                    &["diff", "--no-ext-diff", "--no-color", "--cached", "--", &rel_path],
                )
                .await?
            };
            if !cached.stdout.is_empty() {
                cached.stdout
            } else {
                let unstaged = run_git(
                    root_path,
                    &["diff", "--no-ext-diff", "--no-color", "--", &rel_path],
                )
                .await?;
                unstaged.stdout
            }
        }
    };

    let binary = is_binary_diff(&diff_bytes);
    let truncated = diff_bytes.len() > MAX_GIT_DIFF_BYTES;
    let slice = if truncated {
        trim_incomplete_utf8(&diff_bytes[..MAX_GIT_DIFF_BYTES])
    } else {
        &diff_bytes
    };
    let diff = String::from_utf8_lossy(slice).into_owned();
    let empty = diff.is_empty();
    let (additions, deletions) = if binary {
        (0, 0)
    } else {
        count_diff_changes(&diff)
    };

    Ok(GitDiffResponse {
        path: rel_path,
        abs_path,
        repo_root,
        status,
        old_path,
        binary,
        empty,
        diff,
        truncated,
        max_bytes: MAX_GIT_DIFF_BYTES,
        additions,
        deletions,
    })
}

fn is_binary_diff(bytes: &[u8]) -> bool {
    if bytes.contains(&0) {
        return true;
    }
    let text = String::from_utf8_lossy(bytes);
    text.lines().any(|line| {
        (line.starts_with("Binary files ") && line.ends_with(" differ"))
            || line == "GIT binary patch"
    })
}

fn count_diff_changes(diff: &str) -> (usize, usize) {
    let mut additions = 0usize;
    let mut deletions = 0usize;
    for line in diff.lines() {
        if line.starts_with('+') && !line.starts_with("+++ ") && line != "+++" {
            additions += 1;
        } else if line.starts_with('-') && !line.starts_with("--- ") && line != "---" {
            deletions += 1;
        }
    }
    (additions, deletions)
}
