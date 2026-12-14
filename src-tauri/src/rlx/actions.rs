//! What the fleet shell asks rlx to do, as argv: the one place each `rlx --json …` command the
//! app sends is spelt, with every value checked before it goes.
//!
//! - The app starts and ends nothing itself: agents are started, stopped and restarted only by
//!   `rlx fleet …` (docs/architecture.md "Terminals", rule 1). It never runs `rlx upgrade`,
//!   install.sh or `rlx fleet shutdown`; a test holds the list of subcommands it sends.
//! - Projects go by their `project.id` (`--project=<id>`), never a codename. Agents go by
//!   their label, after `--`, so no label or message can be read as an option.
//! - `--json` comes before the subcommand (rlx's own rule: after `spawn`'s role it belongs to
//!   the agent).
//! - Pause is one agent's, never a fleet's: `--json fleet pause <label> -P <id>`, and only on an
//!   rlx whose `fleet pause --help` names a LABEL (rlx cdf875981). On every rlx 0.10.x a bare
//!   `fleet pause` pauses the whole fleet; there the label is an unexpected extra argument, a
//!   usage error (exit 2) before anything runs. So the label is never optional.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The longest label a new agent may have (rlx's `^[a-z][a-z0-9-]{1,23}$`).
pub const LABEL_MAX: usize = 24;
/// The longest message or first prompt sent.
const TEXT_MAX: usize = 16 * 1024;

/// One thing the UI asks of rlx.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    /// `fleet stop <label>`: its exit command, a grace period, then its window.
    Stop {
        project: String,
        label: String,
        #[serde(default)]
        force: bool,
    },
    /// `fleet restart <label>`: again under its own label, its session resumed.
    Restart { project: String, label: String },
    /// A paused agent back: `fleet restart <label>`, as the TUI's Resume does.
    Resume { project: String, label: String },
    /// `fleet pause <label>` (rlx cdf875981): ONE running agent's process exits, keeping its
    /// label, task, worktree and session; Resume starts it again. Sent only where rlx can pause
    /// one agent (the core asks `fleet pause --help` first), and never without its label.
    Pause { project: String, label: String },
    /// `fleet tell <label> <text>`: typed into a waiting agent, a board note for a busy one.
    Tell {
        project: String,
        label: String,
        text: String,
    },
    /// `fleet spawn <role>`.
    #[serde(rename_all = "camelCase")]
    Spawn {
        project: String,
        role: String,
        #[serde(default)]
        label: Option<String>,
        #[serde(default)]
        task: Option<String>,
        #[serde(default)]
        account: Option<String>,
        #[serde(default)]
        prompt: Option<String>,
    },
}

fn bad(what: &str) -> String {
    format!("That {what} can't be sent to rlx.")
}

/// A project id: letters, digits, `_` and `-`, not starting with `-`.
pub(crate) fn project_id(value: &str) -> Result<&str, String> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
    ok.then_some(value).ok_or_else(|| bad("project"))
}

/// A running agent's label, as rlx gave it.
fn label(value: &str) -> Result<&str, String> {
    let ok = !value.is_empty()
        && value.len() <= 80
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    ok.then_some(value).ok_or_else(|| bad("label"))
}

/// A new agent's label: rlx's rule, `^[a-z][a-z0-9-]{1,23}$`.
pub fn new_label(value: &str) -> Result<&str, String> {
    let mut bytes = value.bytes();
    let ok = (2..=LABEL_MAX).contains(&value.len())
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    ok.then_some(value).ok_or_else(|| {
        format!(
            "A label is 2 to {LABEL_MAX} characters: a lowercase letter, then lowercase letters, digits or -."
        )
    })
}

/// A role: manager, coder, …, a bound one, or `agent`.
fn role(value: &str) -> Result<&str, String> {
    let mut bytes = value.bytes();
    let ok = value.len() <= 40
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    ok.then_some(value).ok_or_else(|| bad("role"))
}

/// A task (`#12`, `12` or an id prefix) or an account (a slot, an alias or an email).
fn token(value: &str, what: &str) -> Result<String, String> {
    let value = value.trim();
    let ok = !value.is_empty()
        && value.len() <= 120
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"#@._+-".contains(&b));
    ok.then(|| value.to_owned()).ok_or_else(|| bad(what))
}

fn text(value: &str, what: &str) -> Result<String, String> {
    if value.trim().is_empty() || value.len() > TEXT_MAX || value.contains('\0') {
        return Err(bad(what));
    }
    Ok(value.to_owned())
}

fn flag(name: &str, value: &str) -> String {
    format!("--{name}={value}")
}

impl Action {
    /// The argv after `rlx`, or why it can't be sent.
    pub fn argv(&self) -> Result<Vec<String>, String> {
        let base = |sub: &str, project: &str| -> Result<Vec<String>, String> {
            Ok(vec![
                "--json".into(),
                "fleet".into(),
                sub.into(),
                flag("project", project_id(project)?),
            ])
        };
        let mut argv;
        match self {
            Self::Stop {
                project,
                label: name,
                force,
            } => {
                argv = base("stop", project)?;
                if *force {
                    argv.push("--force".into());
                }
                argv.extend(["--".into(), label(name)?.into()]);
            }
            Self::Restart {
                project,
                label: name,
            }
            | Self::Resume {
                project,
                label: name,
            } => {
                argv = base("restart", project)?;
                argv.extend(["--".into(), label(name)?.into()]);
            }
            // The label is mandatory and comes as its own word: without it, `fleet pause` pauses
            // the whole fleet. Never --all, --group, --managers or --force; never --as (the app
            // acts as the person).
            Self::Pause {
                project,
                label: name,
            } => {
                argv = vec![
                    "--json".into(),
                    "fleet".into(),
                    "pause".into(),
                    label(name)?.into(),
                    "-P".into(),
                    project_id(project)?.into(),
                ];
            }
            Self::Tell {
                project,
                label: name,
                text: message,
            } => {
                argv = base("tell", project)?;
                argv.extend(["--".into(), label(name)?.into(), text(message, "message")?]);
            }
            Self::Spawn {
                project,
                role: what,
                label: name,
                task,
                account,
                prompt,
            } => {
                argv = base("spawn", project)?;
                let what = role(what)?;
                if let Some(name) = name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                    if what == "manager" {
                        return Err("The manager's label is always manager.".into());
                    }
                    if name == "manager" {
                        return Err("manager is the manager's label.".into());
                    }
                    argv.push(flag("label", new_label(name)?));
                }
                if let Some(task) = task.as_deref().filter(|t| !t.trim().is_empty()) {
                    argv.push(flag("task", &token(task, "task")?));
                }
                if let Some(account) = account.as_deref().filter(|a| !a.trim().is_empty()) {
                    argv.push(flag("account", &token(account, "account")?));
                }
                if let Some(prompt) = prompt.as_deref().filter(|p| !p.trim().is_empty()) {
                    argv.push(flag("prompt", &text(prompt, "first prompt")?));
                }
                // The role last: anything after it would be the agent's own arguments.
                argv.push(what.into());
            }
        }
        Ok(argv)
    }
}

/// What rlx answered, for the UI.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub ok: bool,
    /// rlx's error code (`host_unavailable`, `no_such_agent`, …), or the app's own
    /// (`timeout`, `no_answer`, `refused`).
    pub error: Option<String>,
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    /// Shown as rlx wrote it (host_unavailable's hint above all).
    pub hint: Option<String>,
    pub detail: Option<String>,
    /// rlx's whole answer, for the UI's summary of it.
    pub data: Value,
    /// After a start that went while the fleet's tmux server was down (the relaxed tmux rule,
    /// src/rlx/mod.rs): the id of the check that follows it on its own (src/rlx/check.rs), whose
    /// verdict the UI asks for after this outcome (`fleet_checked`): why the server rlx started
    /// may not be its own responsible process, as rlx's narrow doctor said it
    /// ([`tmux_server_is_its_own`]), or nothing. None: no check follows.
    pub check: Option<u64>,
}

impl Outcome {
    pub fn failed(error: &str, detail: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(error.into()),
            reference: None,
            hint: None,
            detail: Some(detail.into()),
            data: Value::Null,
            check: None,
        }
    }

    /// Reads an rlx `--json` answer and its exit code: an error object (`{"error", "ref",
    /// "hint", "detail"}`, exit 1) or the command's own JSON.
    pub fn read(code: Option<i32>, stdout: &[u8]) -> Self {
        let data: Value = serde_json::from_slice(stdout).unwrap_or(Value::Null);
        let field = |key: &str| data.get(key).and_then(Value::as_str).map(str::to_owned);
        let error = field("error");
        let ok = code == Some(0) && error.is_none();
        Self {
            ok,
            error: error.or_else(|| (!ok).then(|| "failed".to_owned())),
            reference: field("ref"),
            hint: field("hint"),
            detail: field("detail").or_else(|| {
                (!ok && data.is_null()).then(|| match code {
                    Some(code) => format!("rlx exited with {code} and said nothing readable."),
                    None => "rlx was stopped before it answered.".to_owned(),
                })
            }),
            data,
            check: None,
        }
    }
}

/// What `rlx doctor --only` is given: the fleet hosts' rows alone (rlx 6a7c329e8,
/// `services/diagnostics.py` `DoctorOnly`).
pub const DOCTOR_ONLY: &str = "fleet-hosts";

/// `rlx --json doctor --only fleet-hosts`, the only doctor the app ever runs: a read, asked only
/// after a start that went while the fleet's tmux server was down, never on a listing. It prints
/// the 'fleet host tmux' and 'fleet host rlxd' rows of the whole doctor, word for word, and runs
/// no other check: no Keychain, no network, no agent, nothing written (rlx 6a7c329e8
/// `doctor_only`). The whole doctor reads one Keychain item per Claude account, so the app could
/// be what makes macOS ask for it: never that, not even as a fallback. An rlx without `--only`
/// exits 2, a check that failed like any other. Only its [`TMUX_HOST_ROW`] is read.
pub fn doctor_argv() -> Vec<String> {
    ["--json", "doctor", "--only", DOCTOR_ONLY]
        .map(String::from)
        .into()
}

/// The doctor's row for the fleet's tmux server, there while one runs (rlx caee40c4b,
/// `services/diagnostics.py` `_host_row`; the same row under `--only fleet-hosts`, rlx
/// 6a7c329e8): `ok` with `…; responsible: own` in its detail when the server is its own
/// responsible process, `warn` when an app is.
pub const TMUX_HOST_ROW: &str = "fleet host tmux";

/// What the doctor's detail says of a server that is its own responsible process.
const RESPONSIBLE_OWN: &str = "responsible: own";

/// What the person is told when rlx's doctor didn't answer (it failed to start, or ran past its
/// limit and was killed).
pub const DOCTOR_SILENT: &str =
    "rlx doctor didn't answer, so who owns the fleet's tmux server can't be told.";

/// What the person is told when rlx didn't answer a start that went with the fleet's tmux server
/// down, and the server is still down: rlx may start it later, and nothing would check it.
pub const ACTION_SILENT: &str =
    "rlx didn't answer, so who owns the fleet's tmux server can't be told.";

/// One row of `rlx --json doctor --only fleet-hosts`, the keys read here.
#[derive(Deserialize)]
struct DoctorRow {
    name: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    detail: Option<String>,
}

/// Is the fleet's tmux server its own responsible process, as `rlx --json doctor --only
/// fleet-hosts` answered (`code`, `stdout`)? Bare `--json` prints the rows as one list (`[]` with
/// no host running) and exits 0, or 1 when a row fails: both are read. Exit 2 (an rlx without
/// `--only`, or a usage error) is a failure like any other. Yes only for an `ok` [`TMUX_HOST_ROW`] whose detail names
/// `responsible: own`. Otherwise what to tell the person, a whole sentence: that row's detail as
/// rlx wrote it, after `rlx doctor: ` (an app owns the server, or another process that isn't the
/// server itself, or macOS couldn't say), or why there is no row to go by.
pub fn tmux_server_is_its_own(code: Option<i32>, stdout: &[u8]) -> Result<(), String> {
    const UNKNOWN: &str = "so who owns the fleet's tmux server can't be told.";
    if !matches!(code, Some(0 | 1)) {
        return Err(match code {
            Some(code) => format!("rlx doctor failed (exit {code}), {UNKNOWN}"),
            None => DOCTOR_SILENT.to_owned(),
        });
    }
    let Ok(rows) = serde_json::from_slice::<Vec<Value>>(stdout) else {
        return Err(format!("rlx doctor's answer didn't read, {UNKNOWN}"));
    };
    let Some(row) = rows
        .into_iter()
        .filter_map(|row| serde_json::from_value::<DoctorRow>(row).ok())
        .find(|row| row.name == TMUX_HOST_ROW)
    else {
        return Err(format!(
            "rlx doctor has no '{TMUX_HOST_ROW}' row, {UNKNOWN}"
        ));
    };
    let detail = row.detail.unwrap_or_default();
    let own = detail.split(';').any(|part| part.trim() == RESPONSIBLE_OWN);
    match row.status.as_deref() {
        Some("ok") if own => Ok(()),
        status if detail.trim().is_empty() => Err(format!(
            "rlx doctor's '{TMUX_HOST_ROW}' row is {} and says nothing more, {UNKNOWN}",
            status.unwrap_or("unknown")
        )),
        _ => Err(format!("rlx doctor: {detail}")),
    }
}

/// `fleet.host`, the host new agents start in: rlx 0.11.0's setting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum HostSetting {
    /// "tmux" or "rlxd".
    Set { value: String },
    /// rlx before 0.11.0 doesn't know the key (`unknown_key`): tmux, and it can't change.
    Unsupported,
    /// rlx couldn't say.
    Unknown { detail: String },
}

pub const HOST_KEY: &str = "fleet.host";
pub const HOSTS: [&str; 2] = ["tmux", "rlxd"];

pub fn host_get_argv() -> Vec<String> {
    ["--json", "config", "get", HOST_KEY]
        .map(String::from)
        .into()
}

pub fn host_set_argv(value: &str) -> Result<Vec<String>, String> {
    if !HOSTS.contains(&value) {
        return Err(format!("{value:?} is not a host: tmux or rlxd."));
    }
    Ok(["--json", "config", "set", HOST_KEY, value]
        .map(String::from)
        .into())
}

/// Reads `config get|set fleet.host`'s answer: `{"fleet.host": "tmux"|"rlxd"}`, or
/// `{"error": "unknown_key", "ref": "fleet.host"}` on rlx before 0.11.0. An `invalid_value`
/// says its detail, else what [`invalid_value_text`] words from its `ref` (rlx caee40c4b
/// prints none); any other answer its hint, else its detail, else its code.
pub fn read_host(outcome: &Outcome) -> HostSetting {
    if outcome.error.as_deref() == Some("unknown_key") {
        return HostSetting::Unsupported;
    }
    match outcome.data.get(HOST_KEY).and_then(Value::as_str) {
        Some(value) if outcome.ok => HostSetting::Set {
            value: value.to_owned(),
        },
        _ if outcome.error.as_deref() == Some(INVALID_VALUE) => HostSetting::Unknown {
            detail: outcome
                .detail
                .clone()
                .unwrap_or_else(|| invalid_value_text(outcome.reference.as_deref(), cfg!(windows))),
        },
        _ => HostSetting::Unknown {
            detail: outcome
                .hint
                .clone()
                .or_else(|| outcome.detail.clone())
                .or_else(|| outcome.error.clone())
                .unwrap_or_else(|| "rlx didn't say.".into()),
        },
    }
}

/// rlx's code for a setting it won't take (`config set`).
pub const INVALID_VALUE: &str = "invalid_value";

/// What an `invalid_value` with no detail says, worded from its `ref`: rlx caee40c4b prints only
/// `{"error": "invalid_value", "ref": "fleet.host"}`, for a host it doesn't know and for tmux on
/// native Windows (`windows`) alike.
pub fn invalid_value_text(reference: Option<&str>, windows: bool) -> String {
    match reference {
        Some(HOST_KEY) if windows => {
            "fleet.host takes tmux or rlxd; native Windows has no tmux.".to_owned()
        }
        Some(HOST_KEY) => "fleet.host takes tmux or rlxd.".to_owned(),
        Some(key) => format!("rlx refused that value for {key}."),
        None => "rlx refused that value.".to_owned(),
    }
}

/// What a pause that rlx couldn't read as one agent's says (exit 2: an rlx before 0.11.0).
pub const PAUSE_NEEDS: &str = "This rlx can't pause one agent; it needs rlx 0.11.0.";
/// The app's error code for it: Pause is hidden for the rest of the run.
pub const PAUSE_UNSUPPORTED: &str = "pause_unsupported";

/// `rlx fleet pause --help`: how the core learns, with no side effect, whether this rlx pauses
/// one agent. Never the version: rc builds of 0.11.0 still say 0.10.4.
pub fn pause_help_argv() -> Vec<String> {
    ["fleet", "pause", "--help"].map(String::from).into()
}

/// Does `fleet pause --help` take a LABEL? Its usage line says so with the positional after
/// `pause`: `Usage: rlx fleet pause [OPTIONS] [label]` on rlx cdf875981 (typer 0.29 writes it
/// lowercase; click and older typer `[LABEL]`), `Usage: rlx fleet pause [OPTIONS]` on every
/// 0.10.x. Only the usage line counts: both versions' description says "label" too.
pub fn pause_takes_a_label(help: &[u8]) -> bool {
    let text = strip_ansi(&String::from_utf8_lossy(help));
    let Some(usage) = text
        .lines()
        .find_map(|line| line.trim_start().strip_prefix("Usage:"))
    else {
        return false;
    };
    let words: Vec<&str> = usage
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    words.iter().position(|w| *w == "pause").is_some_and(|at| {
        words[at + 1..]
            .iter()
            .any(|w| w.eq_ignore_ascii_case("label"))
    })
}

/// Text without its terminal escapes (`ESC [ … final`), should rlx colour its help.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.next() == Some('[') {
            for c in chars.by_ref() {
                if ('\u{40}'..='\u{7e}').contains(&c) {
                    break;
                }
            }
        }
    }
    out
}

pub fn board_argv(project: &str) -> Result<Vec<String>, String> {
    Ok(vec![
        "--json".into(),
        "board".into(),
        flag("project", project_id(project)?),
    ])
}

/// `rlx --json board --project <id>` (rlx 0.10.2.1), the keys read here.
#[derive(Debug, Deserialize)]
pub struct BoardJson {
    #[serde(default)]
    pub tasks: Vec<TaskJson>,
    #[serde(default)]
    pub events: Vec<EventJson>,
}

#[derive(Debug, Deserialize)]
pub struct TaskJson {
    pub id: String,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub claimed_by: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct EventJson {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub ts: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
}

/// The board for the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub tasks: Vec<Task>,
    pub events: Vec<Event>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub number: Option<u64>,
    pub title: String,
    pub status: String,
    pub role: Option<String>,
    pub claimed_by: Option<String>,
    pub updated_at: Option<String>,
    /// Its contract, cut to [`DETAIL_MAX`] characters.
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub kind: String,
    pub ts: Option<String>,
    pub text: Option<String>,
}

const DETAIL_MAX: usize = 4000;
const EVENTS_MAX: usize = 30;

fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_owned(),
    }
}

impl From<BoardJson> for Board {
    fn from(board: BoardJson) -> Self {
        let skip = board.events.len().saturating_sub(EVENTS_MAX);
        Self {
            tasks: board
                .tasks
                .into_iter()
                .map(|t| Task {
                    id: t.id,
                    number: t.number,
                    title: t.title,
                    status: t.status,
                    role: t.role,
                    claimed_by: t.claimed_by,
                    updated_at: t.updated_at,
                    detail: t.detail.map(|d| cut(&d, DETAIL_MAX)),
                })
                .collect(),
            events: board
                .events
                .into_iter()
                .skip(skip)
                .map(|e| Event {
                    text: e
                        .payload
                        .as_ref()
                        .and_then(|p| p.get("text"))
                        .and_then(Value::as_str)
                        .map(|t| cut(t, 300)),
                    kind: e.kind,
                    ts: e.ts,
                })
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(action: Action) -> Vec<String> {
        action.argv().unwrap()
    }

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn each_action_is_the_rlx_fleet_command_it_names() {
        let p = || "prj_demo".to_owned();
        let l = || "coder-login".to_owned();
        assert_eq!(
            argv(Action::Stop {
                project: p(),
                label: l(),
                force: false
            }),
            strs(&[
                "--json",
                "fleet",
                "stop",
                "--project=prj_demo",
                "--",
                "coder-login"
            ])
        );
        assert_eq!(
            argv(Action::Stop {
                project: p(),
                label: l(),
                force: true
            }),
            strs(&[
                "--json",
                "fleet",
                "stop",
                "--project=prj_demo",
                "--force",
                "--",
                "coder-login"
            ])
        );
        assert_eq!(
            argv(Action::Restart {
                project: p(),
                label: l()
            }),
            strs(&[
                "--json",
                "fleet",
                "restart",
                "--project=prj_demo",
                "--",
                "coder-login"
            ])
        );
        assert_eq!(
            argv(Action::Resume {
                project: p(),
                label: l()
            }),
            strs(&[
                "--json",
                "fleet",
                "restart",
                "--project=prj_demo",
                "--",
                "coder-login"
            ])
        );
        assert_eq!(
            argv(Action::Tell {
                project: p(),
                label: l(),
                text: "--force; rm -rf ~".into()
            }),
            strs(&[
                "--json",
                "fleet",
                "tell",
                "--project=prj_demo",
                "--",
                "coder-login",
                "--force; rm -rf ~"
            ])
        );
    }

    #[test]
    fn spawn_puts_every_option_before_the_role() {
        let spawn = Action::Spawn {
            project: "prj_demo".into(),
            role: "coder".into(),
            label: Some("coder-login".into()),
            task: Some("#12".into()),
            account: Some("2".into()),
            prompt: Some("-start with the tests".into()),
        };
        assert_eq!(
            argv(spawn),
            strs(&[
                "--json",
                "fleet",
                "spawn",
                "--project=prj_demo",
                "--label=coder-login",
                "--task=#12",
                "--account=2",
                "--prompt=-start with the tests",
                "coder"
            ])
        );
        let bare = Action::Spawn {
            project: "prj_demo".into(),
            role: "agent".into(),
            label: Some("  ".into()),
            task: None,
            account: Some(String::new()),
            prompt: None,
        };
        assert_eq!(
            argv(bare),
            strs(&["--json", "fleet", "spawn", "--project=prj_demo", "agent"])
        );
    }

    #[test]
    fn values_that_could_be_read_as_options_or_break_rules_are_refused() {
        let spawn = |role: &str, label: Option<&str>, task: Option<&str>| Action::Spawn {
            project: "prj_demo".into(),
            role: role.into(),
            label: label.map(Into::into),
            task: task.map(Into::into),
            account: None,
            prompt: None,
        };
        for bad in [
            spawn("--bin", None, None),
            spawn("Coder", None, None),
            spawn("coder", Some("x"), None),
            spawn("coder", Some("a-label-that-is-25-chars-"), None),
            spawn("coder", Some("Coder-1"), None),
            spawn("coder", Some("manager"), None),
            spawn("manager", Some("boss"), None),
            spawn("coder", None, Some("--all")),
            Action::Stop {
                project: "--all".into(),
                label: "x".into(),
                force: false,
            },
            Action::Stop {
                project: "prj_demo".into(),
                label: "-x".into(),
                force: false,
            },
            Action::Tell {
                project: "prj_demo".into(),
                label: "x".into(),
                text: "  ".into(),
            },
        ] {
            assert!(bad.argv().is_err(), "{bad:?}");
        }
        // 24 characters is the most.
        assert!(
            spawn("coder", Some("a-label-that-is-24-chars"), None)
                .argv()
                .is_ok()
        );
    }

    #[test]
    fn the_app_sends_only_these_rlx_commands() {
        // Never upgrade, install or shutdown: every subcommand the app can send is here.
        let mut sent: Vec<String> = Vec::new();
        let p = || "prj_demo".to_owned();
        for action in [
            Action::Stop {
                project: p(),
                label: "a".into(),
                force: true,
            },
            Action::Restart {
                project: p(),
                label: "a".into(),
            },
            Action::Resume {
                project: p(),
                label: "a".into(),
            },
            Action::Tell {
                project: p(),
                label: "a".into(),
                text: "t".into(),
            },
            Action::Pause {
                project: p(),
                label: "a".into(),
            },
            Action::Spawn {
                project: p(),
                role: "coder".into(),
                label: None,
                task: None,
                account: None,
                prompt: None,
            },
        ] {
            let argv = action.argv().unwrap();
            sent.push(format!("{} {}", argv[1], argv[2]));
        }
        for argv in [
            host_get_argv(),
            host_set_argv("rlxd").unwrap(),
            board_argv("prj_demo").unwrap(),
            doctor_argv(),
        ] {
            sent.push(
                argv[1..]
                    .iter()
                    .take(2)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }
        sent.sort();
        sent.dedup();
        assert_eq!(
            sent,
            [
                "board --project=prj_demo",
                "config get",
                "config set",
                "doctor --only",
                "fleet pause",
                "fleet restart",
                "fleet spawn",
                "fleet stop",
                "fleet tell"
            ]
        );
    }

    #[test]
    fn pause_is_always_exactly_one_labelled_agent_of_one_project() {
        let pause = |project: &str, label: &str| Action::Pause {
            project: project.into(),
            label: label.into(),
        };
        // Pinned whole: the label, then -P and the project id; nothing that widens it.
        assert_eq!(
            argv(pause("prj_demo", "coder-login")),
            strs(&["--json", "fleet", "pause", "coder-login", "-P", "prj_demo"])
        );
        let sent = argv(pause("prj_demo", "manager"));
        for wide in ["--all", "--group", "--managers", "--force", "--as"] {
            assert!(
                !sent.iter().any(|a| a.starts_with(wide)),
                "{wide} in {sent:?}"
            );
        }
        // No label, or no project, is refused here: rlx never starts. Without a label `fleet
        // pause` pauses the whole fleet.
        for bad in [
            pause("prj_demo", ""),
            pause("", "coder-login"),
            pause("prj_demo", "--all"),
            pause("prj_demo", "-P"),
            pause("prj_demo", "-coder"),
            pause("--all", "coder-login"),
            pause("-P", "coder-login"),
            // Whitespace or a NUL anywhere in the label.
            pause("prj_demo", "coder login"),
            pause("prj_demo", " coder-login"),
            pause("prj_demo", "coder-login "),
            pause("prj_demo", "coder\tlogin"),
            pause("prj_demo", "coder-login\n"),
            pause("prj_demo", "coder\u{0}login"),
            pause("prj_demo", "coder\u{a0}login"),
            pause("prj_demo\u{0}", "coder-login"),
        ] {
            assert!(bad.argv().is_err(), "{bad:?}");
        }
        // The UI's shape.
        let from_ui: Action =
            serde_json::from_str(r#"{"kind":"pause","project":"prj_demo","label":"coder-login"}"#)
                .unwrap();
        assert_eq!(from_ui, pause("prj_demo", "coder-login"));
        assert!(
            serde_json::from_str::<Action>(r#"{"kind":"pause","project":"prj_demo"}"#).is_err(),
            "a pause without its label doesn't even read"
        );
    }

    /// `rlx fleet pause --help` as typer 0.29 renders it for rlx cdf875981's pause, and for
    /// v0.10.4's (fixtures/: their signatures and docstrings, rendered by typer alone).
    const HELP_CDF875981: &str = include_str!("fixtures/pause-help-cdf875981.txt");
    const HELP_0104: &str = include_str!("fixtures/pause-help-0.10.4.txt");

    #[test]
    fn only_the_usage_line_s_label_after_pause_is_single_agent_pause() {
        assert!(pause_takes_a_label(HELP_CDF875981.as_bytes()));
        // 0.10.4's description says "label" and its options panel names --project: no positional.
        assert!(HELP_0104.contains("label"));
        assert!(!pause_takes_a_label(HELP_0104.as_bytes()));
        // click and older typer write the metavar uppercase; a required one has no brackets.
        for usage in [
            "Usage: rlx fleet pause [OPTIONS] [LABEL]\n",
            "Usage: rlx fleet pause [OPTIONS] LABEL\n",
            "\x1b[1mUsage:\x1b[0m rlx fleet pause \x1b[1m[OPTIONS] [LABEL]\x1b[0m\n",
        ] {
            assert!(pause_takes_a_label(usage.as_bytes()), "{usage:?}");
        }
        for help in [
            "",
            "Traceback (most recent call last):\n",
            // A label in the description, not the usage line.
            "Usage: rlx fleet pause [OPTIONS]\n\n With a LABEL, that one agent alone.\n",
            // The group's help, its commands listed under the usage line.
            "Usage: rlx fleet [OPTIONS] COMMAND [ARGS]...\n  pause  [label]\n",
            // A label before `pause` isn't pause's.
            "Usage: label rlx fleet pause [OPTIONS]\n",
            // No usage line at all.
            "rlx fleet pause [OPTIONS] [LABEL]\n",
        ] {
            assert!(!pause_takes_a_label(help.as_bytes()), "{help:?}");
        }
        assert_eq!(pause_help_argv(), strs(&["fleet", "pause", "--help"]));
    }

    #[test]
    fn an_error_object_keeps_its_hint_verbatim() {
        let out = br#"{"error":"host_unavailable","ref":"fleet.host","hint":"Start rlxd: rlx service start","detail":"rlxd is not running"}"#;
        let outcome = Outcome::read(Some(1), out);
        assert!(!outcome.ok);
        assert_eq!(outcome.error.as_deref(), Some("host_unavailable"));
        assert_eq!(outcome.reference.as_deref(), Some("fleet.host"));
        assert_eq!(
            outcome.hint.as_deref(),
            Some("Start rlxd: rlx service start")
        );
        assert_eq!(outcome.detail.as_deref(), Some("rlxd is not running"));
        let done = Outcome::read(
            Some(0),
            br#"{"label":"coder-login","delivered":true,"typed":"yes"}"#,
        );
        assert!(done.ok);
        assert_eq!(done.data["typed"], "yes");
        let silent = Outcome::read(Some(1), b"Traceback ...");
        assert!(!silent.ok);
        assert_eq!(
            silent.detail.as_deref(),
            Some("rlx exited with 1 and said nothing readable.")
        );
    }

    #[test]
    fn fleet_host_reads_each_shape() {
        let read = |code, out: &[u8]| read_host(&Outcome::read(Some(code), out));
        assert_eq!(
            read(0, br#"{"fleet.host":"rlxd"}"#),
            HostSetting::Set {
                value: "rlxd".into()
            }
        );
        assert_eq!(
            read(0, br#"{"fleet.host":"tmux"}"#),
            HostSetting::Set {
                value: "tmux".into()
            }
        );
        assert_eq!(
            read(1, br#"{"error":"unknown_key","ref":"fleet.host"}"#),
            HostSetting::Unsupported
        );
        // rlx caee40c4b's invalid_value has no detail (a host it doesn't know, or tmux on native
        // Windows): worded from its ref, never the bare code. A detail, when there is one, wins.
        assert_eq!(
            read(1, br#"{"error":"invalid_value","ref":"fleet.host"}"#),
            HostSetting::Unknown {
                detail: invalid_value_text(Some("fleet.host"), cfg!(windows))
            }
        );
        assert_eq!(
            invalid_value_text(Some("fleet.host"), false),
            "fleet.host takes tmux or rlxd."
        );
        assert_eq!(
            invalid_value_text(Some("fleet.host"), true),
            "fleet.host takes tmux or rlxd; native Windows has no tmux."
        );
        assert_eq!(
            invalid_value_text(Some("ui.bell"), false),
            "rlx refused that value for ui.bell."
        );
        assert_eq!(invalid_value_text(None, false), "rlx refused that value.");
        assert_eq!(
            read(
                1,
                br#"{"error":"invalid_value","ref":"fleet.host","hint":"h","detail":"screen is not a host"}"#
            ),
            HostSetting::Unknown {
                detail: "screen is not a host".into()
            }
        );
        // rlx 6a7c329e8 gives it a detail in its own words: shown as it is.
        assert_eq!(
            read(
                1,
                include_bytes!("fixtures/config-set-invalid-value-6a7c329e8.json")
            ),
            HostSetting::Unknown {
                detail: "invalid value for 'fleet.host': 'screen' (it is 'tmux' or 'rlxd')".into()
            }
        );
        assert_eq!(
            host_get_argv(),
            strs(&["--json", "config", "get", "fleet.host"])
        );
        assert_eq!(
            host_set_argv("rlxd").unwrap(),
            strs(&["--json", "config", "set", "fleet.host", "rlxd"])
        );
        assert!(host_set_argv("screen").is_err());
    }

    #[test]
    fn the_board_is_read_tolerantly_and_trimmed() {
        let json = br#"{"project": {"id": "prj_demo"}, "sessions": [],
            "tasks": [{"id": "tsk_1", "number": 1, "title": "Fix login", "status": "doing",
                       "role": "coder", "claimed_by": "s-coder", "detail": "objective: x",
                       "needs": [], "new_key": 1}],
            "events": [{"kind": "team.note", "scope": "project", "source": "s-mgr",
                        "ts": "2026-12-01T10:00:00Z", "payload": {"text": "hello"}}]}"#;
        let board: Board = serde_json::from_slice::<BoardJson>(json).unwrap().into();
        assert_eq!(board.tasks[0].title, "Fix login");
        assert_eq!(board.tasks[0].claimed_by.as_deref(), Some("s-coder"));
        assert_eq!(board.events[0].text.as_deref(), Some("hello"));
        assert_eq!(cut("abcdef", 3), "abc…");
    }
}
