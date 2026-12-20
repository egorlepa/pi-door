use chrono::Local;
use std::path::Path;
use std::process::{Command, Stdio};

const FILE_LINKS_SECTION: &str = "\
<file_links>
For workspace file, directory, and line references in prose, use Markdown links with workspace-relative paths instead of inline code:
- File: [filename.ts](src/filename.ts)
- Line or range: [filename.ts:42](src/filename.ts#L42), [filename.ts:42-51](src/filename.ts#L42-L51)
- Directory: [src/utils/](src/utils/)
</file_links>";

/// Collects a compact `<environment>` and `<file_links>` system prompt block describing
/// platform, OS, architecture, shell, git branch (without volatile clean/dirty churn),
/// and local date/timezone.
pub fn collect_environment_section(cwd: &str) -> String {
    let platform = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let os_info = get_os_info();
    let shell_info = get_shell_info();
    let git_info = get_git_info(cwd);
    let date_info = Local::now().format("%Y-%m-%d (%:z)").to_string();

    let mut lines = vec![
        format!("- Platform: {platform} ({arch})"),
        format!("- OS: {os_info}"),
        format!("- Shell: {shell_info}"),
        format!("- Git: {git_info}"),
        format!("- Date: {date_info}"),
    ];
    if !cwd.is_empty() {
        lines.push(format!("- Working directory: {cwd}"));
    }

    format!(
        "<environment>\n{}\n</environment>\n\n{FILE_LINKS_SECTION}",
        lines.join("\n")
    )
}

/// Async wrapper around `collect_environment_section` running on the blocking pool.
pub async fn collect_environment_section_async(cwd: String) -> String {
    tokio::task::spawn_blocking(move || collect_environment_section(&cwd))
        .await
        .unwrap_or_default()
}

fn get_os_info() -> String {
    if cfg!(target_os = "linux") {
        let release = std::fs::read_to_string("/proc/sys/kernel/osrelease")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let pretty = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|content| {
                content.lines().find_map(|line| {
                    let rest = line.strip_prefix("PRETTY_NAME=")?;
                    let val = rest.trim().trim_matches(|c| c == '"' || c == '\'');
                    if val.is_empty() {
                        None
                    } else {
                        Some(val.to_string())
                    }
                })
            });
        match (pretty, release.is_empty()) {
            (Some(p), false) => format!("{p} (Linux {release})"),
            (Some(p), true) => p,
            (None, false) => format!("Linux {release}"),
            (None, true) => "Linux".to_string(),
        }
    } else {
        std::env::consts::OS.to_string()
    }
}

fn get_shell_info() -> String {
    let tool_shell = if Path::new("/bin/bash").exists() {
        "bash"
    } else {
        "sh"
    };
    let login_shell = std::env::var("SHELL")
        .ok()
        .and_then(|s| Path::new(&s).file_name().map(|n| n.to_string_lossy().into_owned()));

    match login_shell {
        Some(login) if login != tool_shell => format!("{tool_shell} (login shell: {login})"),
        _ => tool_shell.to_string(),
    }
}

fn get_git_info(cwd: &str) -> String {
    if cwd.is_empty() || !Path::new(cwd).exists() {
        return "no".to_string();
    }

    let branch_out = Command::new("git")
        .args(["-C", cwd, "--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();

    let Ok(out) = branch_out else {
        return "no".to_string();
    };
    if !out.status.success() {
        return "no".to_string();
    }

    let branch = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let branch_label = if branch == "HEAD" || branch.is_empty() {
        "detached HEAD".to_string()
    } else {
        branch
    };

    format!("yes (branch: {branch_label})")
}
