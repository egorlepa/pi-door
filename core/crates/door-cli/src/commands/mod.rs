pub mod export;
pub mod import_pi;
pub mod init;
pub mod mcp;
pub mod run;
pub mod serve;
pub mod sessions;

use anyhow::{Result, bail};
use door_proto::SessionId;
use door_store::{DoorStore, StoredSession};

/// Waits for SIGINT or SIGTERM (Ctrl-C fallback on non-Unix platforms).
pub async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigint = match signal(SignalKind::interrupt()) {
            Ok(s) => s,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(_) => {
                let _ = sigint.recv().await;
                return;
            }
        };
        tokio::select! {
            _ = sigint.recv() => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Resolves a session by exact ID or unique ID prefix.
pub fn resolve_session(store: &DoorStore, query: &str) -> Result<StoredSession> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        bail!("session ID cannot be empty");
    }

    let exact_id = SessionId::from(trimmed);
    if let Some(session) = store.get_session(&exact_id)? {
        return Ok(session);
    }

    let all = store.list_sessions()?;
    let matches: Vec<StoredSession> = all
        .into_iter()
        .filter(|s| s.id.as_str().starts_with(trimmed))
        .collect();

    match matches.len() {
        0 => bail!("session '{trimmed}' not found"),
        1 => Ok(matches.into_iter().next().expect("single match")),
        n => {
            let candidates: Vec<&str> = matches.iter().take(5).map(|s| s.id.as_str()).collect();
            bail!(
                "session prefix '{trimmed}' is ambiguous ({n} matches: {})",
                candidates.join(", ")
            );
        }
    }
}

/// Formats a Unix epoch timestamp in milliseconds as `YYYY-MM-DD HH:MM UTC`.
pub fn format_utc_millis(ts_ms: i64) -> String {
    let total_secs = ts_ms.div_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let sec_of_day = total_secs.rem_euclid(86_400);
    let hour = sec_of_day / 3_600;
    let minute = (sec_of_day % 3_600) / 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02} UTC")
}

/// Howard Hinnant's civil-from-days algorithm converting days since 1970-01-01 to (Y, M, D).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

/// Collapses internal whitespace to single spaces and truncates to `max_chars` characters.
pub fn truncate_cell(raw: &str, max_chars: usize) -> String {
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if max_chars == 0 {
        return String::new();
    }
    let count = collapsed.chars().count();
    if count <= max_chars {
        return collapsed;
    }
    if max_chars <= 3 {
        return collapsed.chars().take(max_chars).collect();
    }
    let mut out: String = collapsed.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

/// Formats a simple left-aligned table with single-space padding.
pub fn format_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let cols = headers.len();
    let mut widths: Vec<usize> = headers.iter().map(|h| h.chars().count()).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate().take(cols) {
            widths[i] = widths[i].max(cell.chars().count());
        }
    }

    let mut out = String::new();
    write_table_row(&mut out, headers.iter().copied(), &widths);
    for row in rows {
        write_table_row(&mut out, row.iter().map(String::as_str), &widths);
    }
    out
}

fn write_table_row<'a>(
    out: &mut String,
    cells: impl Iterator<Item = &'a str>,
    widths: &[usize],
) {
    let collected: Vec<&str> = cells.collect();
    for (idx, cell) in collected.iter().enumerate() {
        if idx > 0 {
            out.push_str("  ");
        }
        out.push_str(cell);
        if idx + 1 < collected.len() {
            let len = cell.chars().count();
            let width = widths.get(idx).copied().unwrap_or(0);
            if width > len {
                for _ in 0..(width - len) {
                    out.push(' ');
                }
            }
        }
    }
    out.push('\n');
}
