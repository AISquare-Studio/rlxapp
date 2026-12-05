//! Test builds only (`--features terminal-drive`): a scripted run of the real app against a
//! private tmux server, for the measurements and window-only screenshots of
//! scripts/mac-terminal-check.sh. macOS has no WebDriver for WKWebView, so the script hands the
//! app a driver instead.
//!
//! - `RLXAPP_TERMINAL_DRIVE=<file.js>`: once main has loaded, the app evaluates that file in
//!   main (scripts/lib/terminal-drive.js).
//! - `RLXAPP_TERMINAL_DRIVE_OUT=<file>`: a relay thread here takes the driver's notes
//!   (`window.__rlxDrive.notes`) and appends them to that file, and hands the driver each
//!   go-ahead the script gives by creating `<file>.<name>` (`window.__rlxDrive.go(name)`).
//!
//! It adds no command, so no webview gains a grant: the relay only evaluates script in main.

use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{Runtime, Webview};

/// The driver script's path.
pub const DRIVE_VAR: &str = "RLXAPP_TERMINAL_DRIVE";
/// Where the driver's notes go; go-aheads are files next to it.
pub const OUT_VAR: &str = "RLXAPP_TERMINAL_DRIVE_OUT";
/// How long a run may take before the relay stops.
const RUN_LIMIT: Duration = Duration::from_secs(20 * 60);
const TICK: Duration = Duration::from_millis(100);
/// Takes the driver's notes so far.
const TAKE_NOTES: &str = "(window.__rlxDrive ? window.__rlxDrive.notes.splice(0) : [])";

static STARTED: AtomicBool = AtomicBool::new(false);

/// Starts the driver once main's first page has loaded.
pub fn page_loaded<R: Runtime>(webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
    if webview.label() != "main" || payload.event() != PageLoadEvent::Finished {
        return;
    }
    let (Some(script), Some(out)) = (var(DRIVE_VAR), var(OUT_VAR)) else {
        return;
    };
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let webview = webview.clone();
    let _ = thread::Builder::new()
        .name("terminal-drive".into())
        .spawn(move || relay(&webview, &script, &out));
}

fn var(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}

fn relay<R: Runtime>(webview: &Webview<R>, script: &Path, out: &Path) {
    let started = std::fs::read_to_string(script)
        .map_err(|e| e.to_string())
        .and_then(|js| webview.eval(js).map_err(|e| e.to_string()));
    if let Err(error) = started {
        append(out, &format!("error starting the driver: {error}"));
        return;
    }
    let mut given = HashSet::new();
    // After a "ready" note the driver waits for a go-ahead, and the script measures: the relay
    // leaves the webview alone until it hands one over, so the measure doesn't count the relay.
    let mut held = false;
    let start = Instant::now();
    while start.elapsed() < RUN_LIMIT {
        thread::sleep(TICK);
        if !held {
            let notes = take_notes(webview).unwrap_or_default();
            for line in &notes {
                append(out, line);
            }
            if notes.iter().any(|l| l == "done" || l.starts_with("error ")) {
                return;
            }
            held = notes.iter().any(|l| l.starts_with("ready "));
        }
        for name in go_aheads(out) {
            if given.insert(name.clone()) {
                let push = format!("window.__rlxDrive && window.__rlxDrive.go({name:?})");
                let _ = webview.eval(push);
                held = false;
            }
        }
    }
    append(out, "error the run took too long");
}

fn take_notes<R: Runtime>(webview: &Webview<R>) -> Option<Vec<String>> {
    let (tx, rx) = mpsc::channel();
    webview
        .eval_with_callback(TAKE_NOTES, move |result| {
            let _ = tx.send(result);
        })
        .ok()?;
    parse_notes(&rx.recv_timeout(Duration::from_secs(5)).ok()?)
}

/// The notes array, as the webview serialized it (a JSON array, or that array as a string).
fn parse_notes(raw: &str) -> Option<Vec<String>> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let value = match value {
        Value::String(inner) => serde_json::from_str(&inner).ok()?,
        other => other,
    };
    serde_json::from_value(value).ok()
}

fn append(out: &Path, line: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(out) {
        let _ = writeln!(file, "{}", line.replace('\n', " "));
    }
}

/// The go-aheads given so far: files named `<out>.<name>`.
fn go_aheads(out: &Path) -> Vec<String> {
    let (Some(dir), Some(base)) = (out.parent(), out.file_name().and_then(|n| n.to_str())) else {
        return Vec::new();
    };
    let prefix = format!("{base}.");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .filter_map(|n| n.strip_prefix(&prefix).map(str::to_owned))
        .filter(|n| valid_name(n))
        .collect();
    names.sort();
    names
}

/// A go-ahead's name: lowercase letters, digits and dashes, so it stays a plain file name and
/// a plain string in script.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_ahead_names_stay_plain() {
        assert!(valid_name("go-10"));
        assert!(!valid_name(""));
        assert!(!valid_name("../x"));
        assert!(!valid_name("a\"b"));
        assert!(!valid_name("Go"));
        assert!(!valid_name(&"a".repeat(65)));
    }

    #[test]
    fn notes_parse_as_an_array_or_a_string_holding_one() {
        assert_eq!(
            parse_notes(r#"["ready views-0","done"]"#),
            Some(vec!["ready views-0".to_owned(), "done".to_owned()])
        );
        assert_eq!(
            parse_notes(r#""[\"done\"]""#),
            Some(vec!["done".to_owned()])
        );
        assert_eq!(parse_notes("[]"), Some(vec![]));
        assert_eq!(parse_notes("null"), None);
    }

    #[test]
    fn go_aheads_are_the_files_beside_the_notes() {
        let dir = std::env::temp_dir().join(format!("rlxapp-drive-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("notes.txt");
        for name in [
            "notes.txt",
            "notes.txt.go-1",
            "notes.txt.go-light",
            "notes.txt.Bad",
            "other.go-2",
        ] {
            std::fs::write(dir.join(name), "").unwrap();
        }
        assert_eq!(go_aheads(&out), ["go-1", "go-light"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
