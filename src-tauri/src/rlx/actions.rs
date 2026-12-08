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
        }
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
/// `{"error": "unknown_key", "ref": "fleet.host"}` on rlx before 0.11.0.
pub fn read_host(outcome: &Outcome) -> HostSetting {
    if outcome.error.as_deref() == Some("unknown_key") {
        return HostSetting::Unsupported;
    }
    match outcome.data.get(HOST_KEY).and_then(Value::as_str) {
        Some(value) if outcome.ok => HostSetting::Set {
            value: value.to_owned(),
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
                "fleet restart",
                "fleet spawn",
                "fleet stop",
                "fleet tell"
            ]
        );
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
        assert_eq!(
            read(1, br#"{"error":"invalid_value","ref":"fleet.host"}"#),
            HostSetting::Unknown {
                detail: "invalid_value".into()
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
