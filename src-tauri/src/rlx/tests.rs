//! The fleet shell against a fake rlx (a script that records its argv and answers with recorded
//! rlx 0.10.2.1 shapes, made-up names) and a private tmux server. Never the real rlx, the real
//! home or the fleet's `asq` server.

use super::actions::{Action, HostSetting};
use super::*;
use crate::BUNDLE_ID;
use crate::terminal::backend::{Host, Input, PaneTarget, Socket};
use crate::terminal::env::ToolEnv;
use crate::terminal::rlxd::RlxdBackend;
use crate::terminal::rlxd::testkit::{LIMIT, TestRlxd};
use crate::terminal::tmux::TmuxBackend;
use crate::terminal::tmux::testkit::{Shown, TestServer, eventually, recorder};
use crate::terminal::{NOT_LISTED, NOT_OPENED, Reach, TEST_BUILD, home, reach};
use follow::{FollowEvent, FollowStart};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

/// A fake rlx in `dir`: each call's argv is a line of `calls` (arguments joined by `\x1f`), and
/// its answer is a file of `dir` picked by the subcommand. `<name>.code` holds an exit code;
/// with `<name>.hang` it answers nothing and never ends (until killed); `<name>.run`, a shell
/// script, runs first (what rlx would do: start the fleet's tmux server, say). One project's
/// `fleet ls` is `fleet-ls-<project id>` when there is one, else `fleet-ls`. The narrow doctor
/// (`doctor --only …`) answers as `doctor`; the whole doctor, which the app must never run, as
/// `whole-doctor`.
struct FakeRlx {
    dir: PathBuf,
    bin: PathBuf,
}

impl FakeRlx {
    fn new(dir: &Path) -> Self {
        let dir = dir.join("fake-rlx");
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("rlx");
        let d = dir.display();
        let script = format!(
            r#"#!/bin/sh
for a in "$@"; do printf '%s\037' "$a"; done >> "{d}/calls"
printf '\n' >> "{d}/calls"
# The follow stream: follow.ndjson, then each follow-<n>.ndjson as it appears, until ended or
# its parent (the test) is gone, as rlx does.
if [ "$6" = "--follow" ]; then
  if [ -f "{d}/follow.code" ]; then exit "$(cat "{d}/follow.code")"; fi
  cat "{d}/follow.ndjson"
  n=0
  while kill -0 $PPID 2>/dev/null; do
    if [ -f "{d}/follow-$n.ndjson" ]; then cat "{d}/follow-$n.ndjson"; n=$((n+1)); fi
    sleep 0.05
  done
fi
case "$2 $3" in
  "pause --help") name=pause-help ;;
  "project list") name=project-list ;;
  "fleet ls") name=fleet-ls
    if [ -f "{d}/fleet-ls-${{5#--project=}}.json" ]; then name="fleet-ls-${{5#--project=}}"; fi ;;
  "config get") name=config-get ;;
  "config set") name=config-set-$5 ;;
  "board "*) name=board ;;
  "fleet "*) name=$3 ;;
  "doctor --only") name=doctor ;;
  "doctor "*) name=whole-doctor ;;
  *) name=unknown ;;
esac
if [ -f "{d}/$name.run" ]; then sh "{d}/$name.run"; fi
if [ -f "{d}/$name.hang" ]; then exec sleep 30; fi
if [ -f "{d}/$name.json" ]; then cat "{d}/$name.json"; else printf '{{}}'; fi
if [ -f "{d}/$name.code" ]; then exit "$(cat "{d}/$name.code")"; fi
exit 0
"#
        );
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&bin, perms).unwrap();
        Self { dir, bin }
    }

    fn answer(&self, name: &str, json: &str, code: i32) {
        std::fs::write(self.dir.join(format!("{name}.json")), json).unwrap();
        let code_file = self.dir.join(format!("{name}.code"));
        if code == 0 {
            let _ = std::fs::remove_file(code_file);
        } else {
            std::fs::write(code_file, code.to_string()).unwrap();
        }
    }

    /// Writes a file the follow stream prints, whole (it may be read the moment it appears).
    fn stream(&self, name: &str, text: &str) {
        let tmp = self.dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, text).unwrap();
        std::fs::rename(tmp, self.dir.join(name)).unwrap();
    }

    /// Every call so far, as argv.
    fn calls(&self) -> Vec<Vec<String>> {
        std::fs::read_to_string(self.dir.join("calls"))
            .unwrap_or_default()
            .lines()
            .map(|line| {
                line.split('\u{1f}')
                    .filter(|a| !a.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .collect()
    }

    fn hang(&self, name: &str) {
        std::fs::write(self.dir.join(format!("{name}.hang")), "").unwrap();
    }

    fn forget(&self) {
        let _ = std::fs::remove_file(self.dir.join("calls"));
    }
}

fn argv(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_owned()).collect()
}

/// The private server's fleet as `fleet ls --all` would print it: a manager in the first pane,
/// a coder in a second, and one long-ended agent.
fn listing(server: &TestServer, manager: &str, coder: &str) -> String {
    let agent = |id: &str, label: &str, role: &str, pane: &str, ended: &str, slot: u32| {
        format!(
            r#"{{"id": "{id}", "project_id": "prj_demo", "label": "{label}", "role": "{role}",
                "binary": "claude", "agent": "claude-code", "tmux_socket": "{socket}",
                "pane_id": "{pane}", "session_id": "s-{id}", "cwd": "/work/demo", "worktree": false,
                "task_id": null, "spawned_by": "user", "account_slot": {slot},
                "launch_spec": {{"binary": "claude"}}, "socket_path": null, "boot_id": "B",
                "server_started_at": null, "branch": null, "board": "prj_demo",
                "created_at": "2026-12-01T10:0{slot}:00Z", "ended_at": {ended}, "exit_status": null,
                "persona": null, "ended_by": null, "first_prompt": "acked",
                "first_prompt_at": null, "paused_at": null}}"#,
            socket = server.name
        )
    };
    format!(
        r#"{{"project": {{"id": "prj_demo", "root": "/work/demo", "codename": "demo"}},
            "name": "demo-app", "codename": "demo", "tmux_session": "asq-demo",
            "agents": [
              {{"agent": {}, "state": "waiting", "detail": null, "session": null,
                "tmux_session": "asq-demo", "socket_at": null, "held": false}},
              {{"agent": {}, "state": "working", "detail": null, "session": null,
                "tmux_session": "asq-demo", "socket_at": null, "held": false}},
              {{"agent": {}, "state": "exited", "detail": "exit 0", "session": null,
                "tmux_session": "asq-demo", "socket_at": null, "held": false}}
            ]}}"#,
        agent("agt_mgr", "manager", "manager", manager, "null", 1),
        agent("agt_coder", "coder-login", "coder", coder, "null", 2),
        agent(
            "agt_old",
            "coder-old",
            "coder",
            "%99",
            "\"2026-12-01T09:00:00Z\"",
            3
        ),
    )
}

const PROJECTS: &str = r#"[
  {"id": "prj_demo", "root": "/work/demo", "linked_repos": [], "codename": "demo",
   "onboarded_at": "2026-12-01T10:00:00Z", "group_id": "grp_work", "position": 0,
   "pinned_at": null, "nickname": null, "name": "demo-app", "group": "Work", "pinned": false},
  {"id": "prj_notes", "root": "/work/notes", "codename": null, "name": "notes", "pinned": false}
]"#;

struct Rig {
    server: TestServer,
    rlx: FakeRlx,
    terminals: Terminals,
    shell: Shell,
    manager: String,
    coder: String,
}

fn rig() -> Option<Rig> {
    let server = TestServer::start("sleep 600")?;
    let manager = server.first_pane();
    let coder = server.window("asq-demo", "coder-login", "sleep 600");
    let rlx = FakeRlx::new(&server.dir);
    rlx.answer("project-list", PROJECTS, 0);
    rlx.answer("fleet-ls", &listing(&server, &manager, &coder), 0);
    let terminals = fleet_terminals(server.backend(), &rlx);
    Some(Rig {
        server,
        rlx,
        terminals,
        shell: Shell::default(),
        manager,
        coder,
    })
}

/// Terminals over `tmux` as rlx's fleet, with the fake `rlx` asked for its agents, and no rlxd.
fn fleet_terminals(tmux: TmuxBackend, rlx: &FakeRlx) -> Terminals {
    Terminals::with(tmux, RlxdBackend::new(None), Some(rlx.bin.clone()), None)
}

fn projects(read: &FleetRead) -> Vec<&FleetProject> {
    read.lines
        .iter()
        .filter_map(|line| match line {
            FleetLine::Project { project } => Some(project),
            FleetLine::Removed { .. } | FleetLine::Synced { .. } => None,
        })
        .collect()
}

#[test]
fn the_sidebar_reads_rlx_s_projects_and_agents_and_a_listed_agent_opens() {
    let Some(rig) = rig() else { return };
    let read = rig
        .shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    assert_eq!(read.status, Status::Ready);
    assert!(read.server);
    // Each project's line, then `synced`, as the follow stream prints them.
    assert_eq!(read.lines.last(), Some(&FleetLine::Synced { projects: 1 }));
    let found = projects(&read);
    assert_eq!(found.len(), 1, "only projects in the fleet");
    let demo = found[0];
    assert_eq!(
        (demo.id.as_str(), demo.name.as_str()),
        ("prj_demo", "demo-app")
    );
    let rows: Vec<_> = demo
        .agents
        .iter()
        .map(|a| {
            (
                a.label.as_str(),
                a.state.as_str(),
                a.target.as_ref().and_then(|t| match t {
                    Target::Tmux(pane) => Some(pane.pane_id.clone()),
                    Target::Rlxd(_) => None,
                }),
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            ("manager", "waiting", Some(rig.manager.clone())),
            ("coder-login", "working", Some(rig.coder.clone())),
        ]
    );
    assert_eq!(demo.ended, 1);
    assert_eq!(
        rig.rlx.calls(),
        [
            argv(&["--json", "project", "list"]),
            argv(&["--json", "fleet", "ls", "--all", "--project=prj_demo"]),
        ]
    );

    // Selecting an agent opens its terminal: the listed pane opens, and shows its screen.
    let target = demo.agents[0].target.clone().unwrap();
    let (sink, events) = recorder();
    let view = rig.terminals.open(&target, sink).unwrap();
    let mut shown = crate::terminal::tmux::testkit::Shown::default();
    shown.until(&events, Duration::from_secs(5), |s| !s.screens.is_empty());
    rig.terminals.close(view);

    // A read of one project asks rlx about that one only, and claims no sync.
    rig.rlx.forget();
    let one = rig
        .shell
        .read(
            &rig.terminals,
            &ReadRequest {
                projects: Some(vec!["prj_demo".into()]),
                ..ReadRequest::default()
            },
        )
        .unwrap();
    assert!(
        !one.lines
            .iter()
            .any(|l| matches!(l, FleetLine::Synced { .. }))
    );
    assert_eq!(
        rig.rlx.calls(),
        [argv(&[
            "--json",
            "fleet",
            "ls",
            "--all",
            "--project=prj_demo"
        ])]
    );
    assert!(rig.server.alive());
}

#[test]
fn every_action_is_the_rlx_fleet_argv_it_should_be() {
    let Some(rig) = rig() else { return };
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    rig.rlx.forget();
    rig.rlx.answer(
        "tell",
        r#"{"label": "coder-login", "delivered": true, "typed": "yes", "how": "typed"}"#,
        0,
    );
    let p = || "prj_demo".to_owned();
    let l = || "coder-login".to_owned();
    for action in [
        Action::Resume {
            project: p(),
            label: l(),
        },
        Action::Stop {
            project: p(),
            label: l(),
            force: false,
        },
        Action::Restart {
            project: p(),
            label: l(),
        },
        Action::Tell {
            project: p(),
            label: l(),
            text: "please rebase".into(),
        },
        Action::Spawn {
            project: p(),
            role: "tester".into(),
            label: Some("tester-login".into()),
            task: Some("#12".into()),
            account: Some("3".into()),
            prompt: Some("Check the login flow".into()),
        },
    ] {
        let outcome = rig.shell.act(&rig.terminals, &action);
        assert!(outcome.ok, "{action:?}: {outcome:?}");
    }
    assert_eq!(
        rig.rlx.calls(),
        [
            argv(&[
                "--json",
                "fleet",
                "restart",
                "--project=prj_demo",
                "--",
                "coder-login"
            ]),
            argv(&[
                "--json",
                "fleet",
                "stop",
                "--project=prj_demo",
                "--",
                "coder-login"
            ]),
            argv(&[
                "--json",
                "fleet",
                "restart",
                "--project=prj_demo",
                "--",
                "coder-login"
            ]),
            argv(&[
                "--json",
                "fleet",
                "tell",
                "--project=prj_demo",
                "--",
                "coder-login",
                "please rebase"
            ]),
            argv(&[
                "--json",
                "fleet",
                "spawn",
                "--project=prj_demo",
                "--label=tester-login",
                "--task=#12",
                "--account=3",
                "--prompt=Check the login flow",
                "tester"
            ]),
        ]
    );
    // The fake never touched the server: every pane still runs.
    assert_eq!(rig.server.panes().len(), 2);
}

#[test]
fn host_unavailable_s_hint_comes_back_verbatim() {
    let Some(rig) = rig() else { return };
    let hint = "rlxd isn't running: start it with `rlx service start`, then try again.";
    rig.rlx.answer(
        "spawn",
        &format!(r#"{{"error": "host_unavailable", "ref": "fleet.host", "hint": "{}", "detail": "no rlxd socket"}}"#, hint.replace('`', "\\u0060")),
        1,
    );
    let outcome = rig.shell.act(
        &rig.terminals,
        &Action::Spawn {
            project: "prj_demo".into(),
            role: "coder".into(),
            label: None,
            task: None,
            account: None,
            prompt: None,
        },
    );
    assert!(!outcome.ok);
    assert_eq!(outcome.error.as_deref(), Some("host_unavailable"));
    assert_eq!(outcome.hint.as_deref(), Some(hint));

    // rlx caee40c4b on native Windows (`services/fleet.py` `_host_fix`): a new agent's rlxd
    // isn't installed. The hint is the CLI's, shown as it is.
    let hint = "Install rlxd with rlx daemon install";
    rig.rlx.answer(
        "spawn",
        &format!(r#"{{"error": "host_unavailable", "ref": "fleet.host", "hint": "{hint}", "detail": "rlxd is not installed"}}"#),
        1,
    );
    let outcome = rig.shell.act(
        &rig.terminals,
        &Action::Spawn {
            project: "prj_demo".into(),
            role: "coder".into(),
            label: None,
            task: None,
            account: None,
            prompt: None,
        },
    );
    assert_eq!(outcome.error.as_deref(), Some("host_unavailable"));
    assert_eq!(outcome.reference.as_deref(), Some("fleet.host"));
    assert_eq!(outcome.hint.as_deref(), Some(hint));
    assert_eq!(outcome.check, None);

    // rlx 0.11.0 #88, pin (e): a restart or resume whose agent's own host can't be used says
    // so the same way, with the agent's label as `ref` (not fleet.host); caee40c4b's own-host
    // hint for tmux.
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let hint = "Install tmux, then restart the agent";
    rig.rlx.answer(
        "restart",
        &format!(
            r#"{{"error": "host_unavailable", "ref": "manager", "hint": "{hint}", "detail": "no tmux on PATH"}}"#
        ),
        1,
    );
    for action in [
        Action::Restart {
            project: "prj_demo".into(),
            label: "manager".into(),
        },
        Action::Resume {
            project: "prj_demo".into(),
            label: "manager".into(),
        },
    ] {
        let outcome = rig.shell.act(&rig.terminals, &action);
        assert!(!outcome.ok, "{action:?}");
        assert_eq!(outcome.error.as_deref(), Some("host_unavailable"));
        assert_eq!(outcome.reference.as_deref(), Some("manager"));
        assert_eq!(outcome.hint.as_deref(), Some(hint));
        assert_eq!(outcome.detail.as_deref(), Some("no tmux on PATH"));
    }
}

/// `rlx fleet pause --help` as typer renders it for rlx cdf875981 (its usage takes a `[label]`)
/// and for v0.10.4 (options only: there a bare `fleet pause` pauses the whole fleet).
const PAUSE_HELP_0110: &str = include_str!("fixtures/pause-help-cdf875981.txt");
const PAUSE_HELP_0104: &str = include_str!("fixtures/pause-help-0.10.4.txt");
/// What `rlx --json fleet pause <label>` prints: `fleet stop <label>`'s receipt, the row paused.
const PAUSED: &str = r#"{"agent": {"id": "agt_coder", "label": "coder-login",
    "paused_at": "2026-12-13T11:00:00Z"}, "claims_released": [], "release_failed": [],
    "killed": false, "marked_only": false}"#;

fn pause_of(label: &str) -> Action {
    Action::Pause {
        project: "prj_demo".into(),
        label: label.into(),
    }
}

fn help_call() -> Vec<String> {
    argv(&["fleet", "pause", "--help"])
}

fn pause_call(label: &str) -> Vec<String> {
    argv(&["--json", "fleet", "pause", label, "-P", "prj_demo"])
}

#[test]
fn pause_goes_where_rlx_s_help_names_a_label_asked_once_and_is_one_labelled_agent() {
    let Some(rig) = rig() else { return };
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 0);
    rig.rlx.answer("pause", PAUSED, 0);
    assert!(rig.shell.can_pause(&rig.terminals));
    assert!(rig.shell.can_pause(&rig.terminals), "asked again: kept");
    let outcome = rig.shell.act(&rig.terminals, &pause_of("coder-login"));
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(outcome.data["agent"]["paused_at"], "2026-12-13T11:00:00Z");
    let again = rig.shell.act(&rig.terminals, &pause_of("manager"));
    assert!(again.ok, "{again:?}");
    // The help once for the run; each pause exactly its label and project, nothing wider.
    assert_eq!(
        rig.rlx.calls(),
        [
            help_call(),
            pause_call("coder-login"),
            pause_call("manager")
        ]
    );
    // Asked from many threads at once, rlx still answers once. Its help takes a while (300 ms),
    // so a caller that asked before the first answer was in would be a second call.
    rig.rlx.forget();
    std::fs::write(rig.rlx.dir.join("pause-help.run"), "sleep 0.3\n").unwrap();
    let fresh = Arc::new(Shell::default());
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let askers: Vec<_> = (0..4)
        .map(|_| {
            let (shell, terminals) = (fresh.clone(), terminals.clone());
            std::thread::spawn(move || shell.can_pause(&terminals))
        })
        .collect();
    for asker in askers {
        assert!(asker.join().unwrap());
    }
    assert_eq!(rig.rlx.calls(), [help_call()]);
    assert!(rig.server.alive());
}

#[test]
fn help_without_label_failing_or_timing_out_means_no_pause_is_ever_sent() {
    let Some(rig) = rig() else { return };
    // Each case: a fresh core (a new run), the same fake.
    let unsupported = |why: &str| {
        let shell = Shell::default();
        shell.set_pause_help_limit(Duration::from_millis(400));
        rig.rlx.forget();
        let started = Instant::now();
        assert!(!shell.can_pause(&rig.terminals), "{why}");
        assert!(started.elapsed() < Duration::from_secs(10), "{why}: held");
        for _ in 0..2 {
            let outcome = shell.act(&rig.terminals, &pause_of("coder-login"));
            assert!(!outcome.ok, "{why}");
            assert_eq!(outcome.error.as_deref(), Some(actions::PAUSE_UNSUPPORTED));
            assert_eq!(outcome.detail.as_deref(), Some(actions::PAUSE_NEEDS));
        }
        // Only the help, once: never a pause.
        assert_eq!(rig.rlx.calls(), [help_call()], "{why}");
    };
    rig.rlx.answer("pause", PAUSED, 0);
    rig.rlx.answer("pause-help", PAUSE_HELP_0104, 0);
    unsupported("rlx 0.10.4: no LABEL");
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 1);
    unsupported("the help failed");
    rig.rlx.answer("pause-help", "", 0);
    unsupported("the help said nothing");
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 0);
    rig.rlx.hang("pause-help");
    unsupported("the help ran over its limit");
    assert!(rig.server.alive());
}

#[test]
fn a_pause_that_exits_2_is_no_pause_for_the_rest_of_the_run_and_is_not_retried() {
    let Some(rig) = rig() else { return };
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 0);
    // What rlx 0.10.x says to a label it has no argument for, raised while parsing.
    rig.rlx.answer(
        "pause",
        r#"{"error": "usage", "detail": "Got unexpected extra argument (coder-login)"}"#,
        2,
    );
    let outcome = rig.shell.act(&rig.terminals, &pause_of("coder-login"));
    assert!(!outcome.ok);
    assert_eq!(outcome.error.as_deref(), Some(actions::PAUSE_UNSUPPORTED));
    assert_eq!(outcome.detail.as_deref(), Some(actions::PAUSE_NEEDS));
    assert!(!rig.shell.can_pause(&rig.terminals));
    let after = rig.shell.act(&rig.terminals, &pause_of("manager"));
    assert_eq!(after.error.as_deref(), Some(actions::PAUSE_UNSUPPORTED));
    assert_eq!(rig.rlx.calls(), [help_call(), pause_call("coder-login")]);
}

#[test]
fn a_pause_rlx_refuses_comes_back_as_rlx_wrote_it() {
    let Some(rig) = rig() else { return };
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 0);
    for (code, detail, hint) in [
        (
            "no_such_agent",
            "no running agent 'coder-login' in demo-app",
            None,
        ),
        (
            "fleet_error",
            "coder-login is handing over: pause it after",
            None,
        ),
        (
            "fleet_unavailable",
            "tmux isn't on PATH",
            Some("Install tmux, then try again."),
        ),
    ] {
        let hint_json = hint.map_or("null".to_owned(), |h| format!("{h:?}"));
        rig.rlx.answer(
            "pause",
            &format!(r#"{{"error": "{code}", "detail": "{detail}", "hint": {hint_json}}}"#),
            1,
        );
        let outcome = rig.shell.act(&rig.terminals, &pause_of("coder-login"));
        assert!(!outcome.ok, "{code}");
        assert_eq!(outcome.error.as_deref(), Some(code));
        assert_eq!(outcome.detail.as_deref(), Some(detail));
        assert_eq!(outcome.hint.as_deref(), hint);
    }
    // A refusal is rlx's answer, not an rlx without pause.
    assert!(rig.shell.can_pause(&rig.terminals));
    assert_eq!(
        rig.rlx.calls(),
        [
            help_call(),
            pause_call("coder-login"),
            pause_call("coder-login"),
            pause_call("coder-login")
        ]
    );
}

#[test]
fn a_pause_without_its_label_or_project_is_refused_before_rlx_starts() {
    let Some(rig) = rig() else { return };
    rig.rlx.answer("pause-help", PAUSE_HELP_0110, 0);
    rig.rlx.answer("pause", PAUSED, 0);
    for action in [
        pause_of(""),
        pause_of("--all"),
        Action::Pause {
            project: String::new(),
            label: "coder-login".into(),
        },
    ] {
        let outcome = rig.shell.act(&rig.terminals, &action);
        assert_eq!(outcome.error.as_deref(), Some("refused"), "{action:?}");
    }
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());
}

#[test]
fn nothing_that_starts_an_agent_is_sent_while_its_host_is_down() {
    let Some(rig) = rig() else { return };
    // A private server name with no server on it: as if the fleet's tmux server weren't up.
    let down = Socket::parse(&format!("{}-down", rig.server.name)).unwrap();
    let terminals = fleet_terminals(TmuxBackend::new(ToolEnv::current(), vec![down]), &rig.rlx);
    let shell = Shell::default();
    let read = shell.read(&terminals, &ReadRequest::default()).unwrap();
    assert!(!read.server);
    rig.rlx.forget();
    let p = || "prj_demo".to_owned();
    for action in [
        Action::Spawn {
            project: p(),
            role: "coder".into(),
            label: None,
            task: None,
            account: None,
            prompt: None,
        },
        Action::Restart {
            project: p(),
            label: "manager".into(),
        },
        Action::Resume {
            project: p(),
            label: "manager".into(),
        },
    ] {
        let outcome = shell.act(&terminals, &action);
        assert_eq!(
            outcome.error.as_deref(),
            Some("host_not_running"),
            "{action:?}"
        );
        assert_eq!(outcome.detail.as_deref(), Some(START_FLEET));
    }
    assert!(
        rig.rlx.calls().is_empty(),
        "rlx was never asked: {:?}",
        rig.rlx.calls()
    );
    // Stopping needs no host: it goes.
    assert!(
        shell
            .act(
                &terminals,
                &Action::Stop {
                    project: p(),
                    label: "manager".into(),
                    force: false
                }
            )
            .ok
    );
    // With rlxd as the host (rlx 0.11.0 starts it detached), a spawn goes.
    rig.rlx.answer("config-get", r#"{"fleet.host": "rlxd"}"#, 0);
    assert_eq!(
        shell.host(&terminals).unwrap(),
        HostSetting::Set {
            value: "rlxd".into()
        }
    );
    let spawn = || Action::Spawn {
        project: p(),
        role: "coder".into(),
        label: None,
        task: None,
        account: None,
        prompt: None,
    };
    assert!(shell.act(&terminals, &spawn()).ok);

    // fleet.host=rlxd doesn't make a tmux agent's restart or resume safe: rlx starts it again
    // on its OWN host, tmux, so the server must be up.
    rig.rlx.forget();
    for action in [
        Action::Restart {
            project: p(),
            label: "manager".into(),
        },
        Action::Resume {
            project: p(),
            label: "manager".into(),
        },
    ] {
        let outcome = shell.act(&terminals, &action);
        assert_eq!(
            outcome.error.as_deref(),
            Some("host_not_running"),
            "{action:?}"
        );
    }
    // An agent the last listing didn't show: its host isn't known, so it is refused.
    let unknown = shell.act(
        &terminals,
        &Action::Restart {
            project: p(),
            label: "nobody".into(),
        },
    );
    assert_eq!(unknown.error.as_deref(), Some("not_listed"));
    assert_eq!(unknown.detail.as_deref(), Some(NOT_LISTED_AGENT));
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());

    // fleet.host set back to tmux in a terminal since: a spawn asks rlx again (one call) and
    // is refused, though the last answer said rlxd.
    rig.rlx.answer("config-get", r#"{"fleet.host": "tmux"}"#, 0);
    rig.rlx.forget();
    let outcome = shell.act(&terminals, &spawn());
    assert_eq!(outcome.error.as_deref(), Some("host_not_running"));
    assert_eq!(
        rig.rlx.calls(),
        [argv(&["--json", "config", "get", "fleet.host"])]
    );

    // An agent on rlxd restarts on rlxd (rlx starts it detached from its caller), whatever
    // fleet.host says and with no tmux server.
    let mut fleet: serde_json::Value =
        serde_json::from_str(&listing(&rig.server, &rig.manager, &rig.coder)).unwrap();
    fleet["agents"].as_array_mut().unwrap().push(row_0110(
        "coder-pty",
        "coder",
        None,
        Some("0123456789abcdef0123456789abcdef"),
    ));
    rig.rlx.answer("fleet-ls", &fleet.to_string(), 0);
    shell.read(&terminals, &ReadRequest::default()).unwrap();
    rig.rlx.forget();
    let outcome = shell.act(
        &terminals,
        &Action::Restart {
            project: p(),
            label: "coder-pty".into(),
        },
    );
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(
        rig.rlx.calls(),
        [argv(&[
            "--json",
            "fleet",
            "restart",
            "--project=prj_demo",
            "--",
            "coder-pty"
        ])]
    );
}

#[test]
fn a_project_rlx_did_not_answer_for_keeps_its_agents_targets_and_hosts() {
    let Some(rig) = rig() else { return };
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let manager = Target::Tmux(PaneTarget {
        socket: rig.server.socket.clone(),
        pane_id: rig.manager.clone(),
    });
    // rlx fails for the project this time: its agents are unknown, not gone.
    rig.rlx.answer("fleet-ls", "not json", 1);
    let read = rig
        .shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    assert!(read.problem.is_some());
    assert!(!projects(&read)[0].listed);
    // The gate keeps what the last answer listed: the manager's pane still opens.
    let view = rig.terminals.open(&manager, recorder().0).unwrap();
    rig.terminals.close(view);
    // And its host is still known: a restart goes (the server is up).
    rig.rlx.forget();
    let outcome = rig.shell.act(
        &rig.terminals,
        &Action::Restart {
            project: "prj_demo".into(),
            label: "manager".into(),
        },
    );
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(rig.rlx.calls().len(), 1);
}

#[test]
fn a_view_whose_agent_left_the_listing_takes_no_keys_and_no_size() {
    let Some(rig) = rig() else { return };
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let coder = Target::Tmux(PaneTarget {
        socket: rig.server.socket.clone(),
        pane_id: rig.coder.clone(),
    });
    let view = rig.terminals.open(&coder, recorder().0).unwrap();
    let key = || Input::Text { data: "x".into() };
    rig.terminals.write(view, key()).unwrap();
    // rlx ends the coder; the next read drops its pane from the gate. The view is still open
    // (the UI hasn't closed it yet), but it takes no keys and no size.
    let mut fleet: serde_json::Value =
        serde_json::from_str(&listing(&rig.server, &rig.manager, &rig.coder)).unwrap();
    fleet["agents"][1]["agent"]["ended_at"] = serde_json::json!("2026-12-07T11:00:00Z");
    fleet["agents"][1]["state"] = serde_json::json!("exited");
    rig.rlx.answer("fleet-ls", &fleet.to_string(), 0);
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let not_listed = |result: Result<(), TerminalError>| matches!(result, Err(TerminalError::Refused(ref why)) if why == NOT_LISTED);
    assert!(not_listed(rig.terminals.write(view, key())));
    assert!(not_listed(rig.terminals.resize(view, 80, 24)));
    rig.terminals.ack(view, 10);
    rig.terminals.close(view);
    assert!(matches!(
        rig.terminals.write(view, key()),
        Err(TerminalError::Refused(ref why)) if why == NOT_OPENED
    ));
}

#[test]
fn fleet_host_is_read_and_written_only_through_rlx_config() {
    let Some(rig) = rig() else { return };
    // rlx 0.10.2.1: the key is unknown.
    rig.rlx.answer(
        "config-get",
        r#"{"error":"unknown_key","ref":"fleet.host"}"#,
        1,
    );
    assert_eq!(
        rig.shell.host(&rig.terminals).unwrap(),
        HostSetting::Unsupported
    );
    // rlx 0.11.0.
    rig.rlx.answer("config-get", r#"{"fleet.host":"tmux"}"#, 0);
    assert_eq!(
        rig.shell.host(&rig.terminals).unwrap(),
        HostSetting::Set {
            value: "tmux".into()
        }
    );
    rig.rlx
        .answer("config-set-rlxd", r#"{"fleet.host":"rlxd"}"#, 0);
    assert_eq!(
        rig.shell.set_host(&rig.terminals, "rlxd").unwrap(),
        HostSetting::Set {
            value: "rlxd".into()
        }
    );
    rig.rlx.answer(
        "config-set-tmux",
        r#"{"error":"invalid_value","ref":"fleet.host"}"#,
        1,
    );
    // rlx caee40c4b's invalid_value carries no detail: said from its ref, not the bare code.
    assert_eq!(
        rig.shell.set_host(&rig.terminals, "tmux").unwrap(),
        HostSetting::Unknown {
            detail: "fleet.host takes tmux or rlxd.".into()
        }
    );
    assert!(rig.shell.set_host(&rig.terminals, "screen").is_err());
    let calls = rig.rlx.calls();
    assert_eq!(
        calls,
        [
            argv(&["--json", "config", "get", "fleet.host"]),
            argv(&["--json", "config", "get", "fleet.host"]),
            argv(&["--json", "config", "set", "fleet.host", "rlxd"]),
            argv(&["--json", "config", "set", "fleet.host", "tmux"]),
        ]
    );
    // spawn_host from a 0.11.0 listing is read on each refresh.
    let with_host = listing(&rig.server, &rig.manager, &rig.coder).replacen(
        "\"agents\"",
        "\"spawn_host\": \"rlxd\", \"agents\"",
        1,
    );
    rig.rlx.answer("fleet-ls", &with_host, 0);
    let read = rig
        .shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    assert_eq!(projects(&read)[0].spawn_host.as_deref(), Some("rlxd"));
}

#[test]
fn the_board_is_rlx_s_board_for_the_project() {
    let Some(rig) = rig() else { return };
    rig.rlx.answer(
        "board",
        r#"{"project": {"id": "prj_demo"}, "sessions": [], "events": [],
            "tasks": [{"id": "tsk_1", "number": 1, "title": "Fix login", "status": "doing", "claimed_by": "s-1"}]}"#,
        0,
    );
    let board = rig.shell.board(&rig.terminals, "prj_demo").unwrap();
    assert_eq!(board.tasks[0].title, "Fix login");
    assert_eq!(
        rig.rlx.calls(),
        [argv(&["--json", "board", "--project=prj_demo"])]
    );
}

#[test]
fn the_watcher_hears_windows_come_go_and_rename_and_leaves_nothing_behind() {
    let Some(rig) = rig() else { return };
    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    rig.shell.watch(
        &rig.terminals,
        Arc::new(move |notice| {
            let _ = tx.lock().unwrap().send(notice);
        }),
    );
    let pid = rig.shell.watcher_pid().expect("a watcher on the server");
    eventually(Duration::from_secs(5), "the watcher attached", || {
        rig.server.clients().iter().any(|c| c == &pid.to_string())
    });
    let heard = |what: &str| {
        let got = rx.recv_timeout(Duration::from_secs(5));
        assert_eq!(got, Ok(Notice::Windows), "{what}");
        while rx.try_recv().is_ok() {}
    };
    let pane = rig.server.window("asq-demo", "tester-x", "sleep 600");
    heard("a window added");
    rig.server
        .tmux_ok(&["rename-window", "-t", &pane, "tester-y"]);
    heard("a window renamed");
    // Another session's windows too.
    rig.server
        .tmux_ok(&["new-session", "-d", "-s", "asq-other", "sleep 600"]);
    let got = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(got, Notice::Sessions | Notice::Windows), "{got:?}");
    while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}
    rig.server
        .tmux_ok(&["new-window", "-d", "-t", "asq-other", "sleep 600"]);
    heard("a window in another session");
    // It sends no output, sizes nothing and leaves when the UI stops listening.
    rig.shell.unwatch();
    eventually(Duration::from_secs(5), "the watcher detached", || {
        !rig.server.clients().iter().any(|c| c == &pid.to_string())
    });
    assert!(rig.server.alive());
    assert_eq!(
        rig.server
            .panes()
            .iter()
            .filter(|(_, dead, _)| !dead)
            .count(),
        5
    );
}

#[test]
fn a_timed_read_adds_the_projects_whose_panes_changed_and_a_new_fleet_reads_everything() {
    let Some(rig) = rig() else { return };
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let timed = || ReadRequest {
        projects: Some(Vec::new()),
        changed: true,
        if_active: true,
    };
    // Nothing changed on the server: rlx isn't asked at all.
    rig.rlx.forget();
    rig.shell.read(&rig.terminals, &timed()).unwrap();
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());
    // A window in the project's session: that project is read.
    rig.server.window("asq-demo", "tester-x", "sleep 600");
    let read = rig.shell.read(&rig.terminals, &timed()).unwrap();
    assert_eq!(projects(&read).len(), 1);
    assert_eq!(
        rig.rlx.calls(),
        [argv(&[
            "--json",
            "fleet",
            "ls",
            "--all",
            "--project=prj_demo"
        ])]
    );
    // A fleet session no project is known for: every project, after `project list`.
    rig.rlx.forget();
    rig.server
        .tmux_ok(&["new-session", "-d", "-s", "asq-newcomer", "sleep 600"]);
    let read = rig.shell.read(&rig.terminals, &timed()).unwrap();
    assert!(matches!(read.lines.last(), Some(FleetLine::Synced { .. })));
    assert_eq!(rig.rlx.calls()[0], argv(&["--json", "project", "list"]));
    // Its changes after that, while no project claims it, ask rlx nothing.
    rig.rlx.forget();
    rig.server.window("asq-newcomer", "x", "sleep 600");
    rig.shell.read(&rig.terminals, &timed()).unwrap();
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());
}

#[test]
fn a_timed_read_skips_a_project_whose_panes_printed_nothing_since_its_last_read() {
    let Some(rig) = rig() else { return };
    *rig.shell.grace.lock().unwrap() = Some(0);
    // tmux keeps activity in whole seconds: the first read starts a second after the panes did.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let timed = |if_active| ReadRequest {
        projects: Some(vec!["prj_demo".into()]),
        changed: true,
        if_active,
    };
    let ls = [argv(&[
        "--json",
        "fleet",
        "ls",
        "--all",
        "--project=prj_demo",
    ])];
    // Quiet panes: rlx isn't asked.
    rig.rlx.forget();
    let read = rig.shell.read(&rig.terminals, &timed(true)).unwrap();
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());
    assert!(projects(&read).is_empty());
    // An action's read (not if_active) asks anyway.
    rig.shell.read(&rig.terminals, &timed(false)).unwrap();
    assert_eq!(rig.rlx.calls(), ls);
    // The coder's pane prints (its tty echoes a key): the next timed read asks rlx.
    rig.rlx.forget();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    rig.server.tmux_ok(&["send-keys", "-t", &rig.coder, "x"]);
    std::thread::sleep(std::time::Duration::from_millis(200));
    let read = rig.shell.read(&rig.terminals, &timed(true)).unwrap();
    assert_eq!(rig.rlx.calls(), ls);
    assert_eq!(projects(&read).len(), 1);
}

#[test]
fn a_timed_read_never_skips_a_project_with_a_running_rlxd_agent() {
    // An rlxd agent's PTY prints nothing tmux sees: tmux can't tell such a project is quiet.
    let Some(rig) = rig() else { return };
    *rig.shell.grace.lock().unwrap() = Some(0);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let mut fleet: serde_json::Value =
        serde_json::from_str(&listing(&rig.server, &rig.manager, &rig.coder)).unwrap();
    fleet["agents"].as_array_mut().unwrap().push(row_0110(
        "coder-pty",
        "coder",
        None,
        Some("0123456789abcdef0123456789abcdef"),
    ));
    rig.rlx.answer("fleet-ls", &fleet.to_string(), 0);
    rig.shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    let timed = ReadRequest {
        projects: Some(vec!["prj_demo".into()]),
        changed: true,
        if_active: true,
    };
    let ls = [argv(&[
        "--json",
        "fleet",
        "ls",
        "--all",
        "--project=prj_demo",
    ])];
    // Quiet tmux panes, a running rlxd agent: rlx is asked.
    rig.rlx.forget();
    rig.shell.read(&rig.terminals, &timed).unwrap();
    assert_eq!(rig.rlx.calls(), ls);
    // Its agent ended: once read so, the quiet project is skipped again.
    fleet["agents"][3]["agent"]["ended_at"] = serde_json::json!("2026-12-07T11:00:00Z");
    fleet["agents"][3]["state"] = serde_json::json!("exited");
    rig.rlx.answer("fleet-ls", &fleet.to_string(), 0);
    rig.shell.read(&rig.terminals, &timed).unwrap();
    rig.rlx.forget();
    rig.shell.read(&rig.terminals, &timed).unwrap();
    assert!(rig.rlx.calls().is_empty(), "{:?}", rig.rlx.calls());
}

/// A row of `fleet ls` in rlx 0.11.0's pinned shape: every key, the other host's null.
fn row_0110(
    label: &str,
    role: &str,
    tmux: Option<(&str, &str)>,
    pty: Option<&str>,
) -> serde_json::Value {
    serde_json::json!({
        "agent": {"id": format!("agt_{label}"), "project_id": "prj_demo", "label": label,
                  "role": role, "tmux_socket": tmux.map(|t| t.0), "pane_id": tmux.map(|t| t.1),
                  "socket_path": null, "pty_id": pty, "cwd": "/work/demo",
                  "created_at": "2026-12-07T10:00:00Z", "ended_at": null, "paused_at": null},
        "state": "working", "detail": null, "session": null,
        "host": if pty.is_some() { "rlxd" } else { "tmux" },
        "tmux_session": tmux.map(|_| "asq-demo"), "socket_at": null, "held": null
    })
}

/// The listed-target gate through the fleet shell's own path (fleet_read, then the agent view's
/// terminal_open and keys): every read sets it from what the sidebar lists, every project's,
/// rlxd's PTYs included. An agent the sidebar lists opens and takes keys, on tmux and on rlxd;
/// a pane or PTY no listing showed is refused, and so is one whose agent the next read dropped.
#[test]
fn an_agent_the_sidebar_lists_opens_and_takes_keys_on_tmux_and_rlxd_and_no_other_does() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let Some(server) =
        TestServer::start("printf 'TMUX-SIDE\\n'; while read line; do echo \"tmux:$line\"; done")
    else {
        return;
    };
    let pane = server.first_pane();
    let stranger_pane = server.window("asq-demo", "not-an-agent", "sleep 600");
    let pty = rlxd.spawn("printf 'RLXD-SIDE\\n'; while read line; do echo \"rlxd:$line\"; done");
    let stranger_pty = rlxd.spawn("sleep 600");
    let rlx = FakeRlx::new(&server.dir);
    rlx.answer("project-list", PROJECTS, 0);
    let listing = |agents: Vec<serde_json::Value>| {
        serde_json::json!({
            "project": {"id": "prj_demo"}, "name": "demo-app", "codename": "demo",
            "tmux_session": "asq-demo", "spawn_host": "rlxd", "agents": agents
        })
        .to_string()
    };
    rlx.answer(
        "fleet-ls",
        &listing(vec![
            row_0110("manager", "manager", Some((&server.name, &pane)), None),
            row_0110("coder-pty", "coder", None, Some(pty.pty_id.as_str())),
        ]),
        0,
    );
    let terminals = Terminals::with(
        server.backend(),
        rlxd.backend(),
        Some(rlx.bin.clone()),
        None,
    );
    let shell = Shell::default();
    let refused = |target: &Target| matches!(terminals.open(target, recorder().0), Err(TerminalError::Refused(ref why)) if why == NOT_LISTED);
    let tmux_target = Target::Tmux(PaneTarget {
        socket: server.socket.clone(),
        pane_id: pane.clone(),
    });
    let rlxd_target = Target::Rlxd(pty.clone());
    // Before any read nothing is listed, so nothing opens.
    assert!(refused(&tmux_target));
    assert!(refused(&rlxd_target));

    let read = shell.read(&terminals, &ReadRequest::default()).unwrap();
    let demo = projects(&read)[0].clone();
    let listed: Vec<_> = demo
        .agents
        .iter()
        .map(|a| (a.label.as_str(), a.host, a.target.clone()))
        .collect();
    assert_eq!(
        listed,
        [
            ("manager", Host::Tmux, Some(tmux_target.clone())),
            ("coder-pty", Host::Rlxd, Some(rlxd_target.clone())),
        ]
    );
    // rlxd was asked for its PTYs and let go: no view holds it.
    eventually(LIMIT, "rlxd's list connection let go", || {
        rlxd.tui_clients() == 0
    });

    // Each listed agent opens through its own backend and takes keys.
    for (agent, word) in demo.agents.iter().zip(["tmux", "rlxd"]) {
        let (sink, rx) = recorder();
        let view = terminals
            .open(agent.target.as_ref().unwrap(), sink)
            .unwrap();
        let mut shown = Shown::default();
        let side = format!("{}-SIDE", word.to_uppercase());
        shown.until(&rx, LIMIT, |s| {
            s.screens.last().is_some_and(|(_, _, d)| d.contains(&side))
        });
        terminals
            .write(
                view,
                Input::Text {
                    data: "hi\r".into(),
                },
            )
            .unwrap();
        let echo = format!("{word}:hi");
        shown.until(&rx, LIMIT, |s| s.output.contains(&echo));
        terminals.close(view);
        let not_opened = matches!(
            terminals.write(view, Input::Text { data: "x".into() }),
            Err(TerminalError::Refused(ref why)) if why == NOT_OPENED
        );
        assert!(not_opened, "a closed view takes no keys");
    }

    // A pane on the same server, and a PTY of the same rlxd, that no listing showed.
    assert!(refused(&Target::Tmux(PaneTarget {
        socket: server.socket.clone(),
        pane_id: stranger_pane,
    })));
    assert!(refused(&Target::Rlxd(stranger_pty)));

    // A read of another project keeps this one's targets: the gate is every project's.
    shell
        .read(
            &terminals,
            &ReadRequest {
                projects: Some(vec!["prj_other".into()]),
                ..ReadRequest::default()
            },
        )
        .unwrap();
    let view = terminals.open(&rlxd_target, recorder().0).unwrap();
    terminals.close(view);

    // The agent ends (rlx's doing) and the next read drops its target: it is refused from then on.
    rlxd.kill(&pty);
    let mut ended = row_0110("coder-pty", "coder", None, Some(pty.pty_id.as_str()));
    ended["agent"]["ended_at"] = serde_json::json!("2026-12-07T11:00:00Z");
    ended["state"] = serde_json::json!("exited");
    rlx.answer(
        "fleet-ls",
        &listing(vec![
            row_0110("manager", "manager", Some((&server.name, &pane)), None),
            ended,
        ]),
        0,
    );
    let read = shell.read(&terminals, &ReadRequest::default()).unwrap();
    let coder = projects(&read)[0]
        .agents
        .iter()
        .find(|a| a.label == "coder-pty")
        .cloned();
    assert_eq!(coder.and_then(|a| a.target), None);
    assert!(refused(&rlxd_target));
    // And the tmux agent is still listed and opens.
    let view = terminals.open(&tmux_target, recorder().0).unwrap();
    terminals.close(view);
    eventually(LIMIT, "no rlxd connection held", || rlxd.tui_clients() == 0);
}

/// A folder of its own under the temp dir, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(what: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or_default();
        let dir =
            std::env::temp_dir().join(format!("rlxapp-{what}-{}-{nanos:x}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_test_build_told_of_no_server_runs_no_tmux_and_no_rlx_where_rlx_itself_runs_both() {
    // Stand-in tmux and rlx, alone on the tools' PATH, that log each call; a throwaway user home
    // and rlx home.
    let scratch = Scratch::new("guard");
    let bin = scratch.0.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let calls = scratch.0.join("calls");
    for tool in ["tmux", "rlx"] {
        let path = bin.join(tool);
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\necho \"$0 $*\" >> '{}'\necho '{{}}'\nexit 1\n",
                calls.display()
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&path, perms).unwrap();
    }
    let env = ToolEnv::from_pairs([("PATH", bin.as_os_str())])
        .with("HOME", scratch.0.join("user").into_os_string())
        .with(home::HOME_VAR, scratch.0.join("rlx-home").into_os_string());
    let logged = || std::fs::read_to_string(&calls).unwrap_or_default();

    // A test build (an identifier not rlx's) with no RLXAPP_TMUX_SOCKET: every way the UI reaches
    // tmux or rlx says why, calmly, and nothing runs.
    let test_build = Terminals::reaching(
        reach(&format!("{BUNDLE_ID}.check"), None, None),
        env.clone(),
    );
    let quiet = Status::Unavailable {
        reason: TEST_BUILD.into(),
    };
    let shell = Shell::default();
    assert_eq!(test_build.status(), quiet);
    let read = shell.read(&test_build, &ReadRequest::default()).unwrap();
    assert_eq!(
        (read.status, read.server, read.problem, read.lines.len()),
        (quiet.clone(), false, None, 0)
    );
    assert!(
        shell
            .read(
                &test_build,
                &ReadRequest {
                    projects: Some(vec!["prj_demo".into()]),
                    changed: true,
                    ..ReadRequest::default()
                }
            )
            .is_ok()
    );
    assert!(
        matches!(shell.host(&test_build), Err(TerminalError::Unavailable(ref why)) if why == TEST_BUILD)
    );
    assert!(matches!(
        shell.set_host(&test_build, "rlxd"),
        Err(TerminalError::Unavailable(_))
    ));
    assert!(matches!(
        shell.board(&test_build, "prj_demo"),
        Err(TerminalError::Unavailable(_))
    ));
    let spawn = Action::Spawn {
        project: "prj_demo".into(),
        role: "coder".into(),
        label: None,
        task: None,
        account: None,
        prompt: None,
    };
    assert!(!shell.act(&test_build, &spawn).ok);
    shell.watch(&test_build, Arc::new(|_| {}));
    assert_eq!(shell.watcher_pid(), None);
    let pane = Target::Tmux(PaneTarget {
        socket: Socket::parse("asq").unwrap(),
        pane_id: "%1".into(),
    });
    assert!(test_build.open(&pane, recorder().0).is_err());
    assert_eq!(logged(), "", "the test build ran tmux or rlx");

    // rlx itself, over the same stand-ins: both run, so the check above would have seen them.
    let stock = Terminals::reaching(reach(BUNDLE_ID, None, None), env);
    let _ = stock.status();
    let _ = Shell::default().host(&stock);
    let seen = logged();
    assert!(
        seen.contains("/bin/tmux ") && seen.contains("-L asq"),
        "{seen}"
    );
    assert!(
        seen.contains("/bin/rlx --json config get fleet.host"),
        "{seen}"
    );
}

#[test]
fn a_test_build_told_its_private_server_is_a_fleet_asks_the_rlx_on_its_path_and_finds_the_panes() {
    let Some(server) = TestServer::start("sleep 600") else {
        return;
    };
    let manager = server.first_pane();
    let coder = server.window("asq-demo", "coder-login", "sleep 600");
    let path = server
        .tmux_ok(&["display-message", "-p", "#{socket_path}"])
        .trim()
        .to_owned();
    let rlx = FakeRlx::new(&server.dir);
    rlx.answer("project-list", PROJECTS, 0);
    // rlx records the socket's path an agent was spawned on.
    let listed = listing(&server, &manager, &coder).replace(
        r#""socket_path": null"#,
        &format!(r#""socket_path": "{path}""#),
    );
    rlx.answer("fleet-ls", &listed, 0);
    // This process's environment, with the stand-in rlx first on PATH, and throwaway homes.
    let search = std::env::var_os("PATH").unwrap_or_default();
    let dirs = std::iter::once(rlx.dir.clone()).chain(std::env::split_paths(&search));
    let env = ToolEnv::from_pairs([("PATH", std::env::join_paths(dirs).unwrap())])
        .with("HOME", server.dir.join("user").into_os_string())
        .with(home::HOME_VAR, server.dir.join("rlx-home").into_os_string());
    let told = reach(
        "com.example.rlx",
        Some(path.clone().into()),
        Some("1".into()),
    );
    assert!(matches!(told, Reach::PrivateFleet(_)));
    let terminals = Terminals::reaching(told, env);
    let read = Shell::default()
        .read(&terminals, &ReadRequest::default())
        .unwrap();
    assert_eq!(read.status, Status::Ready);
    let socket = Socket::parse(&path).unwrap();
    let targets: Vec<_> = projects(&read)
        .iter()
        .flat_map(|p| p.agents.iter())
        .map(|a| (a.label.clone(), a.target.clone()))
        .collect();
    assert_eq!(
        targets,
        [
            (
                "manager".to_owned(),
                Some(Target::Tmux(PaneTarget {
                    socket: socket.clone(),
                    pane_id: manager
                }))
            ),
            (
                "coder-login".to_owned(),
                Some(Target::Tmux(PaneTarget {
                    socket,
                    pane_id: coder
                }))
            ),
        ]
    );
    assert_eq!(rlx.calls()[0], argv(&["--json", "project", "list"]));
    assert!(server.alive());
}

/// The follow stream's start through the app's builder: `follow` with `build_follow` on shared
/// state, its events on a channel.
fn start_follow(
    shell: &Arc<Shell>,
    terminals: &Arc<Terminals>,
) -> (FollowStart, std::sync::mpsc::Receiver<FollowEvent>) {
    let (tx, rx) = channel();
    let send: follow::Sender = Arc::new(move |event| {
        let _ = tx.send(event);
    });
    let build: follow::Build = {
        let (shell, terminals) = (shell.clone(), terminals.clone());
        Box::new(move |lines, skipped| shell.build_follow(&terminals, lines, skipped))
    };
    (shell.follow(terminals, false, build, send), rx)
}

/// One snapshot line as the follow stream prints it: `fleet ls --all <id>`'s object, its
/// `project` rlx's whole ProjectInfo (rlx fdd9fbcee).
fn follow_line(fleet: &str) -> String {
    let mut line: serde_json::Value = serde_json::from_str(fleet).unwrap();
    line["project"]["onboarded_at"] = serde_json::json!("2026-12-01T10:00:00Z");
    line["project"]["group_id"] = serde_json::json!("grp_work");
    line["project"]["pinned_at"] = serde_json::Value::Null;
    line["project"]["nickname"] = serde_json::Value::Null;
    line.to_string()
}

#[test]
fn the_follow_stream_is_built_as_a_read_is_and_keeps_the_listed_target_gate() {
    let Some(rig) = rig() else { return };
    let fleet = listing(&rig.server, &rig.manager, &rig.coder);
    rig.rlx.stream(
        "follow.ndjson",
        &format!(
            "{}\n{{\"synced\": true, \"projects\": 1}}\n",
            follow_line(&fleet)
        ),
    );
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let shell = Arc::new(Shell::default());
    // `project list` names the groups (a snapshot names its group by id only): once for the
    // start batch, once for a batch bringing a project not seen yet, never per line.
    let lists = || {
        rig.rlx
            .calls()
            .iter()
            .filter(|a| **a == argv(&["--json", "project", "list"]))
            .count()
    };
    rig.rlx.forget();
    let (started, rx) = start_follow(&shell, &terminals);
    assert_eq!(started, FollowStart::Following);
    let FollowEvent::Lines {
        status,
        server,
        problem,
        lines,
        skipped,
    } = rx.recv_timeout(LIMIT).expect("the start batch")
    else {
        panic!("lines first")
    };
    assert_eq!(
        (status, server, problem, skipped),
        (Status::Ready, true, None, 0)
    );
    assert_eq!(lists(), 1);
    let FleetLine::Project { project } = &lines[0] else {
        panic!("{lines:?}")
    };
    assert_eq!(project.group.as_deref(), Some("Work"), "its group's name");
    // The sidebar shows the same thing either way: a polled read's lines are the same.
    let read = rig
        .shell
        .read(&rig.terminals, &ReadRequest::default())
        .unwrap();
    assert_eq!(lines, read.lines);
    let listed = lists();
    let coder = Target::Tmux(PaneTarget {
        socket: rig.server.socket.clone(),
        pane_id: rig.coder.clone(),
    });
    let manager = Target::Tmux(PaneTarget {
        socket: rig.server.socket.clone(),
        pane_id: rig.manager.clone(),
    });
    let opens = |target: &Target| match terminals.open(target, recorder().0) {
        Ok(view) => {
            terminals.close(view);
            true
        }
        Err(_) => false,
    };
    assert!(opens(&coder), "the stream's agents are in the gate");
    // The coder dies as the follower sees it: exited, ended_at not recorded yet.
    let mut dead: serde_json::Value = serde_json::from_str(&fleet).unwrap();
    dead["agents"][1]["state"] = serde_json::json!("exited");
    rig.rlx.stream(
        "follow-0.ndjson",
        &format!("{}\n", follow_line(&dead.to_string())),
    );
    let FollowEvent::Lines { lines, .. } = rx.recv_timeout(LIMIT).expect("the change") else {
        panic!("lines")
    };
    let [FleetLine::Project { project }] = lines.as_slice() else {
        panic!("one project's line: {lines:?}")
    };
    let labels: Vec<_> = project.agents.iter().map(|a| a.label.as_str()).collect();
    assert_eq!(
        labels,
        ["manager"],
        "an exited agent with no dead pane is ended"
    );
    assert_eq!(project.ended, 2);
    assert_eq!(
        project.group.as_deref(),
        Some("Work"),
        "kept, not listed again"
    );
    assert_eq!(lists(), listed);
    assert!(!opens(&coder), "its pane left the gate");
    assert!(opens(&manager));
    // A project the app hasn't seen: `project list` once more, for its group.
    let mut both: serde_json::Value = serde_json::from_str(PROJECTS).unwrap();
    both.as_array_mut().unwrap().push(serde_json::json!({
        "id": "prj_two", "root": "/work/two", "codename": "two", "group_id": "grp_ops",
        "name": "two", "group": "Ops", "pinned": false
    }));
    rig.rlx.answer("project-list", &both.to_string(), 0);
    let two = serde_json::json!({
        "project": {"id": "prj_two", "root": "/work/two", "codename": "two",
                    "onboarded_at": "2026-12-01T10:00:00Z", "group_id": "grp_ops",
                    "pinned_at": null, "nickname": null},
        "name": "two", "codename": "two", "tmux_session": "asq-two", "agents": []
    });
    rig.rlx
        .stream("follow-1.ndjson", &format!("{two}\n{two}\n"));
    let mut added = Vec::new();
    while added.len() < 2 {
        let FollowEvent::Lines { lines, .. } = rx.recv_timeout(LIMIT).expect("the new project")
        else {
            panic!("lines")
        };
        added.extend(lines);
    }
    for line in &added {
        let FleetLine::Project { project } = line else {
            panic!("{added:?}")
        };
        assert_eq!(
            (project.id.as_str(), project.group.as_deref()),
            ("prj_two", Some("Ops"))
        );
    }
    assert_eq!(lists(), listed + 1, "once, not per line");
    // The project goes: so do its agents' panes.
    rig.rlx.stream(
        "follow-2.ndjson",
        "{\"project\": {\"id\": \"prj_demo\"}, \"codename\": \"demo\", \"removed\": true}\n",
    );
    let FollowEvent::Lines { lines, .. } = rx.recv_timeout(LIMIT).expect("the removal") else {
        panic!("lines")
    };
    assert_eq!(
        lines,
        [FleetLine::Removed {
            id: "prj_demo".into()
        }]
    );
    assert!(!opens(&manager));
    // One rlx start for all of it (the polled read above is rig.shell's, before), and it ends
    // when asked.
    let follows = rig
        .rlx
        .calls()
        .iter()
        .filter(|argv| argv.iter().any(|a| a == "--follow"))
        .count();
    assert_eq!(follows, 1);
    let pid = shell.follower_pid().expect("running");
    assert!(shell.stop_follow());
    eventually(Duration::from_secs(3), "the follower is gone", || {
        !std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    });
}

#[test]
fn project_list_failing_while_following_keeps_the_stream_and_each_group_it_had() {
    let Some(rig) = rig() else { return };
    let fleet = listing(&rig.server, &rig.manager, &rig.coder);
    rig.rlx.stream(
        "follow.ndjson",
        &format!(
            "{}\n{{\"synced\": true, \"projects\": 1}}\n",
            follow_line(&fleet)
        ),
    );
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let group = |event: FollowEvent| -> Option<String> {
        let FollowEvent::Lines { lines, problem, .. } = event else {
            panic!("lines: {event:?}")
        };
        assert_eq!(problem, None);
        match &lines[0] {
            FleetLine::Project { project } => project.group.clone(),
            other => panic!("{other:?}"),
        }
    };
    // A fresh run, rlx unable to list its projects: the batch still comes, its group unknown.
    rig.rlx.answer("project-list", "", 1);
    let fresh = Arc::new(Shell::default());
    let (_, rx) = start_follow(&fresh, &terminals);
    assert_eq!(
        group(rx.recv_timeout(LIMIT).expect("the start batch")),
        None
    );
    assert!(fresh.stop_follow());
    // Listed once, then the stream starts again with the list failing: each keeps its group.
    rig.rlx.answer("project-list", PROJECTS, 0);
    let shell = Arc::new(Shell::default());
    let (_, rx) = start_follow(&shell, &terminals);
    assert_eq!(
        group(rx.recv_timeout(LIMIT).unwrap()).as_deref(),
        Some("Work")
    );
    rig.rlx.answer("project-list", "", 1);
    let (_, rx) = start_follow(&shell, &terminals);
    assert_eq!(
        group(rx.recv_timeout(LIMIT).expect("the start batch")).as_deref(),
        Some("Work")
    );
    // The stream goes on: a later change comes, and the follower still runs.
    let mut dead: serde_json::Value = serde_json::from_str(&fleet).unwrap();
    dead["agents"][1]["state"] = serde_json::json!("exited");
    rig.rlx.stream(
        "follow-0.ndjson",
        &format!("{}\n", follow_line(&dead.to_string())),
    );
    assert_eq!(
        group(rx.recv_timeout(LIMIT).expect("the change")).as_deref(),
        Some("Work")
    );
    assert!(shell.follower_pid().is_some());
    assert!(shell.stop_follow());
}

#[test]
fn a_snapshot_out_of_the_fleet_mid_stream_is_a_removal() {
    let Some(rig) = rig() else { return };
    let fleet = listing(&rig.server, &rig.manager, &rig.coder);
    rig.rlx.stream(
        "follow.ndjson",
        &format!(
            "{}\n{{\"synced\": true, \"projects\": 1}}\n",
            follow_line(&fleet)
        ),
    );
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let shell = Arc::new(Shell::default());
    let (_, rx) = start_follow(&shell, &terminals);
    rx.recv_timeout(LIMIT).expect("the start batch");
    let manager = Target::Tmux(PaneTarget {
        socket: rig.server.socket.clone(),
        pane_id: rig.manager.clone(),
    });
    let opens = |target: &Target| match terminals.open(target, recorder().0) {
        Ok(view) => {
            terminals.close(view);
            true
        }
        Err(_) => false,
    };
    assert!(opens(&manager));
    // Its codename gone: out of the fleet, so out of the sidebar, as a read drops it.
    let mut out: serde_json::Value = serde_json::from_str(&follow_line(&fleet)).unwrap();
    out["codename"] = serde_json::Value::Null;
    out["project"]["codename"] = serde_json::Value::Null;
    rig.rlx.stream("follow-0.ndjson", &format!("{out}\n"));
    let FollowEvent::Lines { lines, .. } = rx.recv_timeout(LIMIT).expect("the change") else {
        panic!("lines")
    };
    assert_eq!(
        lines,
        [FleetLine::Removed {
            id: "prj_demo".into()
        }]
    );
    assert!(!opens(&manager), "its agents' panes left the gate");
    assert!(shell.stop_follow());
}

#[test]
fn no_follow_on_a_private_server_or_without_rlx_and_rlx_refusing_it_is_unsupported() {
    let Some(rig) = rig() else { return };
    // A private server with no rlx: its sessions are the projects, read as before.
    let terminals = Arc::new(Terminals::with(
        rig.server.backend(),
        RlxdBackend::new(None),
        None,
        None,
    ));
    let shell = Arc::new(Shell::default());
    assert!(matches!(
        start_follow(&shell, &terminals).0,
        FollowStart::Unsupported { .. }
    ));
    // rlx 0.10.x: a usage error before any line.
    rig.rlx.stream("follow.code", "2");
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let (started, rx) = start_follow(&shell, &terminals);
    assert_eq!(started, FollowStart::Following);
    assert!(matches!(
        rx.recv_timeout(LIMIT).unwrap(),
        FollowEvent::Ended {
            unsupported: true,
            code: Some(2),
            ..
        }
    ));
    assert!(matches!(
        start_follow(&shell, &terminals).0,
        FollowStart::Unsupported { .. }
    ));
    assert_eq!(shell.follower_pid(), None);
}

/// This process's CPU time so far (user + system, every thread), to the nanosecond where the
/// system says it: Linux's per-thread schedstat; on macOS `proc_pid_rusage` through a small
/// python3 helper written to `dir` (ps says only hundredths of a second). The cost check's.
fn own_cpu(dir: &Path) -> Duration {
    #[cfg(target_os = "linux")]
    {
        let _ = dir;
        let mut ns = 0u64;
        for task in std::fs::read_dir("/proc/self/task").unwrap().flatten() {
            let stat = std::fs::read_to_string(task.path().join("schedstat")).unwrap_or_default();
            ns += stat
                .split(' ')
                .next()
                .and_then(|f| f.parse().ok())
                .unwrap_or(0);
        }
        Duration::from_nanos(ns)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let helper = dir.join("cpu.py");
        std::fs::write(
            &helper,
            r#"import ctypes, sys
lib = ctypes.CDLL('/usr/lib/libproc.dylib')
class RU(ctypes.Structure):
    _fields_ = [('uuid', ctypes.c_uint8 * 16), ('user', ctypes.c_uint64),
                ('system', ctypes.c_uint64), ('rest', ctypes.c_uint64 * 10)]
class TB(ctypes.Structure):
    _fields_ = [('numer', ctypes.c_uint32), ('denom', ctypes.c_uint32)]
ru = RU()
if lib.proc_pid_rusage(int(sys.argv[1]), 0, ctypes.byref(ru)) != 0:
    sys.exit(1)
tb = TB()
ctypes.CDLL('/usr/lib/libSystem.dylib').mach_timebase_info(ctypes.byref(tb))
print((ru.user + ru.system) * tb.numer // tb.denom)
"#,
        )
        .unwrap();
        let out = std::process::Command::new("python3")
            .arg("-I")
            .arg(&helper)
            .arg(std::process::id().to_string())
            .output()
            .unwrap();
        let ns: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
        Duration::from_nanos(ns)
    }
}

/// The cost check (docs/architecture.md "Fleet shell", Measured): the app core's own CPU over
/// 60 s with a stand-in rlx at the real cadence (3 projects, 15 agents: the start batch, nothing
/// for 60 s, one change), following vs today's idle polled source (a full read, then a timed
/// read every 30 s, as a focused window's). Run by hand, alone:
/// `cargo test --locked --lib following_a_quiet -- --ignored --nocapture`
#[test]
#[ignore = "two minutes of wall time; run by hand for the docs' numbers"]
fn following_a_quiet_stream_costs_the_app_no_more_than_idle_polled_reads() {
    let Some(rig) = rig() else { return };
    let quiet = Duration::from_secs(60);
    // Three fleet projects of five agents each (the rig's two live ones and three more rows).
    let mut fleet: serde_json::Value =
        serde_json::from_str(&listing(&rig.server, &rig.manager, &rig.coder)).unwrap();
    let extra = fleet["agents"][1].clone();
    for n in 0..2 {
        let mut row = extra.clone();
        row["agent"]["id"] = serde_json::json!(format!("agt_more{n}"));
        row["agent"]["label"] = serde_json::json!(format!("coder-more{n}"));
        fleet["agents"].as_array_mut().unwrap().push(row);
    }
    let one = |id: &str, codename: &str| {
        let mut line: serde_json::Value =
            serde_json::from_str(&follow_line(&fleet.to_string())).unwrap();
        line["project"]["id"] = serde_json::json!(id);
        line["project"]["codename"] = serde_json::json!(codename);
        line["codename"] = serde_json::json!(codename);
        line.to_string()
    };
    let ids = [
        ("prj_demo", "demo"),
        ("prj_two", "two"),
        ("prj_three", "three"),
    ];
    let batch: Vec<String> = ids.iter().map(|(id, c)| one(id, c)).collect();
    rig.rlx.stream(
        "follow.ndjson",
        &format!(
            "{}\n{{\"synced\": true, \"projects\": 3}}\n",
            batch.join("\n")
        ),
    );
    let projects =
        serde_json::json!(ids
        .iter()
        .map(|(id, c)| serde_json::json!({"id": id, "codename": c, "root": format!("/work/{c}"),
            "name": c, "onboarded_at": "2026-12-01T10:00:00Z", "pinned": false}))
        .collect::<Vec<_>>());
    rig.rlx.answer("project-list", &projects.to_string(), 0);

    // Following.
    let terminals = Arc::new(fleet_terminals(rig.server.backend(), &rig.rlx));
    let shell = Arc::new(Shell::default());
    let (_, rx) = start_follow(&shell, &terminals);
    rx.recv_timeout(LIMIT).expect("the start batch");
    rig.rlx.forget();
    let (cpu, wall) = (own_cpu(&rig.server.dir), Instant::now());
    std::thread::sleep(quiet);
    rig.rlx
        .stream("follow-0.ndjson", &format!("{}\n", one("prj_two", "two")));
    rx.recv_timeout(LIMIT).expect("the change");
    let follow_cpu = own_cpu(&rig.server.dir) - cpu;
    let follow_wall = wall.elapsed();
    let follow_rlx = rig.rlx.calls().len();
    shell.stop_follow();

    // Today's idle polled source, focused: a full read, then a timed read every 30 s.
    let shell = Shell::default();
    let terminals = fleet_terminals(rig.server.backend(), &rig.rlx);
    shell.read(&terminals, &ReadRequest::default()).unwrap();
    let timed = ReadRequest {
        projects: Some(ids.iter().map(|(id, _)| (*id).to_owned()).collect()),
        changed: true,
        if_active: true,
    };
    rig.rlx.forget();
    let (cpu, wall) = (own_cpu(&rig.server.dir), Instant::now());
    for _ in 0..2 {
        std::thread::sleep(Duration::from_secs(30));
        shell.read(&terminals, &timed).unwrap();
    }
    let polled_cpu = own_cpu(&rig.server.dir) - cpu;
    let polled_wall = wall.elapsed();
    let polled_rlx = rig.rlx.calls().len();
    let pct = |cpu: Duration, wall: Duration| 100.0 * cpu.as_secs_f64() / wall.as_secs_f64();
    println!(
        "following: {:.4} s CPU in {:.1} s ({:.4} % of a core), {follow_rlx} rlx starts; \
         polled: {:.4} s CPU in {:.1} s ({:.4} %), {polled_rlx} rlx starts",
        follow_cpu.as_secs_f64(),
        follow_wall.as_secs_f64(),
        pct(follow_cpu, follow_wall),
        polled_cpu.as_secs_f64(),
        polled_wall.as_secs_f64(),
        pct(polled_cpu, polled_wall),
    );
    assert!(follow_cpu <= polled_cpu, "following costs the app more");
}

/// A stand-in tmux: `tmux -V` says what the test set (or fails), and each `-V` is a line of
/// `calls`; every other call goes to the real tmux, so the private test server works as ever.
struct StandInTmux {
    dir: PathBuf,
}

impl StandInTmux {
    fn new(dir: &Path, version: Option<&str>) -> Option<Self> {
        let real = crate::terminal::tmux::testkit::tmux()?;
        let dir = dir.join("stand-in-tmux");
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("tmux");
        let d = dir.display();
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = "-V" ]; then
  printf 'V\n' >> "{d}/calls"
  if [ -f "{d}/version" ]; then cat "{d}/version"; exit 0; fi
  exit 1
fi
exec "{real}" "$@"
"#,
            real = real.display()
        );
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&bin, perms).unwrap();
        if let Some(version) = version {
            std::fs::write(dir.join("version"), format!("{version}\n")).unwrap();
        }
        Some(Self { dir })
    }

    /// A backend over `socket` that finds this tmux first.
    fn backend(&self, socket: Socket) -> TmuxBackend {
        let path = std::env::join_paths(std::iter::once(self.dir.clone()).chain(
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
        ))
        .unwrap();
        TmuxBackend::new(ToolEnv::current().with("PATH", path), vec![socket])
    }

    /// How many times `tmux -V` was asked.
    fn asked(&self) -> usize {
        std::fs::read_to_string(self.dir.join("calls"))
            .unwrap_or_default()
            .lines()
            .count()
    }
}

/// `rlx --json doctor` (bare `--json`: the rows as a list) with the fleet's tmux server its own
/// responsible process, and a failing row of something else (exit 1 then), in rlx caee40c4b's
/// words (`services/diagnostics.py` `_host_row`). The narrow doctor's rows are the same rows
/// (rlx 6a7c329e8); this holds one more, which the app reads past.
const DOCTOR_OWN: &str = r#"[
  {"name": "home", "status": "ok", "detail": "~/.rlx is there", "fix": null, "ui_fix": null, "offer": null},
  {"name": "tmux", "status": "fail", "detail": "tmux 3.1 is older than 3.2", "fix": "brew upgrade tmux", "ui_fix": null, "offer": null},
  {"name": "fleet host tmux", "status": "ok", "detail": "the tmux server asq runs (pid 4242); responsible: own", "fix": null, "ui_fix": null, "offer": null}
]"#;
/// The same, with an app responsible for the server: the row warns.
#[cfg(target_os = "macos")]
const APP_OWNS: &str = "the tmux server asq runs (pid 4242); responsible: pid 777 (rlx) — an app's, so quitting that app can end the tmux server asq and every agent on it";

#[cfg(target_os = "macos")]
fn doctor_app_owns() -> String {
    format!(
        r#"[{{"name": "fleet host tmux", "status": "warn", "detail": "{APP_OWNS}", "fix": "Stop the agents on it and start them again: a host rlx starts now is its own", "ui_fix": null, "offer": null}}]"#
    )
}

/// The fleet as rlx caee40c4b lists it (a top-level `spawn_host` when `spawn_host`), its tmux
/// server down, read by a new shell over a stand-in tmux that says `version`.
struct Down {
    rig: Rig,
    tmux: StandInTmux,
    terminals: Terminals,
    shell: Shell,
}

fn down(version: Option<&str>, spawn_host: bool) -> Option<Down> {
    let rig = rig()?;
    let mut fleet: serde_json::Value =
        serde_json::from_str(&listing(&rig.server, &rig.manager, &rig.coder)).unwrap();
    if spawn_host {
        fleet["spawn_host"] = "tmux".into();
    }
    rig.rlx.answer("fleet-ls", &fleet.to_string(), 0);
    rig.rlx.answer("doctor", DOCTOR_OWN, 1);
    // The whole doctor would say the server is its own: an app that fell back to it would look
    // fine but for the calls, which pin the narrow doctor alone.
    rig.rlx.answer("whole-doctor", DOCTOR_OWN, 0);
    let tmux = StandInTmux::new(&rig.server.dir, version)?;
    let terminals = fleet_terminals(tmux.backend(rig.server.socket.clone()), &rig.rlx);
    let shell = Shell::default();
    shell.set_doctor_limit(Duration::from_secs(2));
    let down = Down {
        rig,
        tmux,
        terminals,
        shell,
    };
    down.server_down();
    Some(down)
}

impl Down {
    /// The fleet's tmux server goes down (the test's own private one), and the shell reads.
    fn server_down(&self) -> FleetRead {
        if self.rig.server.alive() {
            self.rig.server.tmux_ok(&["kill-server"]);
        }
        let read = self.read();
        assert!(!read.server);
        read
    }

    /// A full read, which never asks doctor (what was asked before it is forgotten).
    fn read(&self) -> FleetRead {
        self.read_with(&ReadRequest::default())
    }

    /// A read of `project` alone: the others keep what their last listing said.
    #[cfg(target_os = "macos")]
    fn read_only(&self, project: &str) -> FleetRead {
        self.read_with(&ReadRequest {
            projects: Some(vec![project.to_owned()]),
            ..ReadRequest::default()
        })
    }

    fn read_with(&self, request: &ReadRequest) -> FleetRead {
        self.rig.rlx.forget();
        let read = self.shell.read(&self.terminals, request).unwrap();
        let calls = self.rig.rlx.calls();
        assert!(
            calls
                .iter()
                .all(|argv| argv.get(1).map(String::as_str) != Some("doctor")),
            "a read asks no doctor: {calls:?}"
        );
        self.rig.rlx.forget();
        read
    }

    /// rlx's `name` (restart, spawn) starts the fleet's tmux server, as rlx does when none runs.
    fn starts_the_server(&self, name: &str) {
        let real = crate::terminal::tmux::testkit::tmux().unwrap();
        std::fs::write(
            self.rig.rlx.dir.join(format!("{name}.run")),
            format!(
                "'{}' -L '{}' -f /dev/null new-session -d -s asq-demo 'sleep 600'\n",
                real.display(),
                self.rig.server.name
            ),
        )
        .unwrap();
    }

    fn act(&self, action: &Action) -> Outcome {
        self.shell.act(&self.terminals, action)
    }

    /// The verdict of the check that followed `outcome`, once it is in (none followed: None).
    #[cfg(target_os = "macos")]
    fn notice(&self, outcome: &Outcome) -> Option<String> {
        outcome.check.and_then(|id| self.shell.checked(id))
    }
}

fn starts(read: &FleetRead) -> Vec<bool> {
    projects(read).iter().map(|p| p.starts_tmux).collect()
}

/// Each project line's `starts_tmux`, in order.
#[cfg(target_os = "macos")]
fn marks(lines: &[FleetLine]) -> Vec<(String, bool)> {
    lines
        .iter()
        .filter_map(|line| match line {
            FleetLine::Project { project } => Some((project.id.clone(), project.starts_tmux)),
            FleetLine::Removed { .. } | FleetLine::Synced { .. } => None,
        })
        .collect()
}

/// A second fleet project beside prj_demo: prj_ops, with the same agents (tmux, by label) and its
/// own `fleet ls` answer, which never carries `spawn_host`. Its listing.
#[cfg(target_os = "macos")]
fn with_ops(down: &Down) -> String {
    let mut list: serde_json::Value = serde_json::from_str(PROJECTS).unwrap();
    list.as_array_mut().unwrap().push(serde_json::json!({
        "id": "prj_ops", "root": "/work/ops", "codename": "ops", "name": "ops", "pinned": false
    }));
    down.rig.rlx.answer("project-list", &list.to_string(), 0);
    let ops = listing(&down.rig.server, &down.rig.manager, &down.rig.coder)
        .replace("prj_demo", "prj_ops")
        .replace("asq-demo", "asq-ops")
        .replace("/work/demo", "/work/ops")
        .replace("\"demo\"", "\"ops\"")
        .replace("demo-app", "ops")
        .replace("agt_", "agt_ops_");
    down.rig.rlx.answer("fleet-ls-prj_ops", &ops, 0);
    ops
}

/// prj_demo's listing as `down` answers it, with `spawn_host` or without (an older rlx).
#[cfg(target_os = "macos")]
fn demo_listing(down: &Down, spawn_host: bool) -> String {
    let mut fleet: serde_json::Value = serde_json::from_str(&listing(
        &down.rig.server,
        &down.rig.manager,
        &down.rig.coder,
    ))
    .unwrap();
    if spawn_host {
        fleet["spawn_host"] = "tmux".into();
    }
    fleet.to_string()
}

/// Spawn, Restart and Resume of `manager` in `project`.
fn starts_in(project: &str) -> [Action; 3] {
    [
        Action::Spawn {
            project: project.into(),
            role: "coder".into(),
            label: None,
            task: None,
            account: None,
            prompt: None,
        },
        Action::Restart {
            project: project.into(),
            label: "manager".into(),
        },
        Action::Resume {
            project: project.into(),
            label: "manager".into(),
        },
    ]
}

/// Each start in `project` through `shell`, refused as the tmux rule always refused it.
#[cfg(target_os = "macos")]
fn refused_by(shell: &Shell, terminals: &Terminals, project: &str) {
    for action in starts_in(project) {
        let outcome = shell.act(terminals, &action);
        assert_eq!(
            (outcome.error.as_deref(), outcome.detail.as_deref()),
            (Some("host_not_running"), Some(START_FLEET)),
            "{action:?}"
        );
        assert_eq!(outcome.check, None);
    }
}

#[cfg(target_os = "macos")]
fn restart(label: &str) -> Action {
    Action::Restart {
        project: "prj_demo".into(),
        label: label.into(),
    }
}

#[cfg(target_os = "macos")]
fn resume(label: &str) -> Action {
    Action::Resume {
        project: "prj_demo".into(),
        label: label.into(),
    }
}

#[cfg(target_os = "macos")]
fn spawn() -> Action {
    Action::Spawn {
        project: "prj_demo".into(),
        role: "coder".into(),
        label: None,
        task: None,
        account: None,
        prompt: None,
    }
}

/// The narrow doctor, the only one the app runs (rlx 6a7c329e8).
fn doctor_call() -> Vec<String> {
    argv(&["--json", "doctor", "--only", "fleet-hosts"])
}

/// Each action that starts an agent, refused as the tmux rule always refused it, rlx not asked.
fn refused_as_ever(down: &Down) {
    refused_in(down, "prj_demo");
}

/// The same in `project`.
fn refused_in(down: &Down, project: &str) {
    for action in starts_in(project) {
        let outcome = down.act(&action);
        assert_eq!(
            (outcome.error.as_deref(), outcome.detail.as_deref()),
            (Some("host_not_running"), Some(START_FLEET)),
            "{action:?}"
        );
        assert_eq!(outcome.check, None);
    }
    assert!(
        down.rig.rlx.calls().is_empty(),
        "{:?}",
        down.rig.rlx.calls()
    );
}

#[test]
fn the_relaxed_rule_needs_macos_spawn_host_tmux_3_2_and_a_run_not_strict() {
    let asked = std::cell::Cell::new(0);
    let tmux = |version: Option<(u32, u32)>| {
        let asked = &asked;
        move || {
            asked.set(asked.get() + 1);
            version
        }
    };
    assert!(relaxed(true, false, true, tmux(Some((3, 2)))));
    assert!(relaxed(true, false, true, tmux(Some((3, 4)))));
    assert!(relaxed(true, false, true, tmux(Some((4, 0)))));
    assert_eq!(asked.get(), 3);
    // Each one missing: the tmux rule as ever.
    assert!(
        !relaxed(true, false, true, tmux(Some((3, 1)))),
        "tmux 3.1 has no -D"
    );
    assert!(
        !relaxed(true, false, true, tmux(None)),
        "an unknown tmux counts as older"
    );
    asked.set(0);
    assert!(
        !relaxed(false, false, true, tmux(Some((3, 4)))),
        "not macOS"
    );
    assert!(!relaxed(true, true, true, tmux(Some((3, 4)))), "strict");
    assert!(
        !relaxed(true, false, false, tmux(Some((3, 4)))),
        "no spawn_host"
    );
    assert_eq!(asked.get(), 0, "tmux -V is asked only once the rest hold");
}

/// macOS: with rlx caee40c4b (`spawn_host`) and tmux 3.2 or newer, Spawn, Restart and Resume of a
/// tmux agent go while the fleet's tmux server is down. After each, once rlx answered and the
/// server runs, doctor is asked once: the server its own, nothing to tell. Never on a read, never
/// for Stop or Tell; tmux -V once per run.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_tmux_start_goes_with_the_server_down_and_doctor_is_asked_once_after_it() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    let read = down.read();
    assert_eq!(
        starts(&read),
        [true],
        "prj_demo; prj_notes isn't in the fleet"
    );
    assert_eq!(down.tmux.asked(), 1);
    for action in [restart("manager"), resume("manager"), spawn()] {
        down.server_down();
        let name = if matches!(action, Action::Spawn { .. }) {
            "spawn"
        } else {
            "restart"
        };
        down.starts_the_server(name);
        let outcome = down.act(&action);
        assert!(outcome.ok, "{action:?}: {outcome:?}");
        assert!(outcome.check.is_some(), "{action:?}: a check follows");
        assert_eq!(
            down.notice(&outcome),
            None,
            "{action:?}: the server is its own"
        );
        assert!(down.rig.server.alive(), "rlx started it");
        assert_eq!(
            down.rig.rlx.calls(),
            [action.argv().unwrap(), doctor_call()],
            "{action:?}: the action, then doctor once"
        );
        down.rig.rlx.forget();
    }
    // Reads ask no doctor, with the server up (the last start's) or down; Stop and Tell start
    // nothing, so none either.
    for _ in 0..3 {
        assert!(down.read().server);
    }
    down.server_down();
    for _ in 0..3 {
        assert_eq!(starts(&down.read()), [true]);
    }
    for action in [
        Action::Stop {
            project: "prj_demo".into(),
            label: "manager".into(),
            force: false,
        },
        Action::Tell {
            project: "prj_demo".into(),
            label: "manager".into(),
            text: "hello".into(),
        },
    ] {
        let outcome = down.act(&action);
        assert_eq!(outcome.check, None);
        assert_eq!(down.rig.rlx.calls(), [action.argv().unwrap()]);
        down.rig.rlx.forget();
    }
    assert_eq!(down.tmux.asked(), 1, "tmux -V once per run");
}

/// macOS: an app holds the server rlx started (its fallback start): the person is told with the
/// row's detail, and the run is strict from then on, exactly as the tmux rule always was.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_server_an_app_owns_turns_the_run_strict_and_says_so() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    down.rig.rlx.answer("doctor", &doctor_app_owns(), 0);
    down.starts_the_server("restart");
    let outcome = down.act(&restart("manager"));
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(
        down.notice(&outcome),
        Some(format!("rlx doctor: {APP_OWNS}")),
        "the row's detail, as doctor's"
    );
    assert_eq!(
        down.rig.rlx.calls(),
        [restart("manager").argv().unwrap(), doctor_call()]
    );
    // Strict for the rest of the run: the projects say so, and every start is refused again.
    let read = down.server_down();
    assert_eq!(starts(&read), [false]);
    assert_eq!(starts(&down.read()), [false]);
    refused_as_ever(&down);
}

/// macOS: anything but a row that says the server is its own turns the run strict and is said:
/// a row naming another process, an ok row that can't say, no row, doctor failing, doctor's
/// answer unreadable, doctor past its limit.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_doctor_that_cant_say_the_server_is_its_own_turns_the_run_strict() {
    let terminal = "the tmux server asq runs (pid 4242); responsible: pid 31 (sshd)";
    let row = |status: &str, detail: &str| {
        format!(r#"[{{"name": "fleet host tmux", "status": "{status}", "detail": "{detail}"}}]"#)
    };
    let cases: Vec<(String, i32, bool, String)> = vec![
        (row("ok", terminal), 0, false, format!("rlx doctor: {terminal}")),
        (
            row("ok", "the tmux server asq runs (pid 4242)"),
            0,
            false,
            "rlx doctor: the tmux server asq runs (pid 4242)".to_owned(),
        ),
        (
            r#"[{"name": "home", "status": "ok", "detail": "~/.rlx is there"}]"#.to_owned(),
            0,
            false,
            "rlx doctor has no 'fleet host tmux' row, so who owns the fleet's tmux server can't be told.".to_owned(),
        ),
        (
            r#"{"error": "usage"}"#.to_owned(),
            2,
            false,
            "rlx doctor failed (exit 2), so who owns the fleet's tmux server can't be told.".to_owned(),
        ),
        (
            "not json".to_owned(),
            0,
            false,
            "rlx doctor's answer didn't read, so who owns the fleet's tmux server can't be told.".to_owned(),
        ),
        (String::new(), 0, true, actions::DOCTOR_SILENT.to_owned()),
    ];
    for (answer, code, hang, said) in cases {
        let Some(down) = down(Some("tmux 3.4"), true) else {
            return;
        };
        down.rig.rlx.answer("doctor", &answer, code);
        if hang {
            down.rig.rlx.hang("doctor");
        }
        down.starts_the_server("restart");
        let outcome = down.act(&resume("manager"));
        assert!(outcome.ok, "{outcome:?}");
        assert_eq!(
            down.notice(&outcome).as_deref(),
            Some(said.as_str()),
            "{answer}"
        );
        assert_eq!(
            down.rig.rlx.calls(),
            [resume("manager").argv().unwrap(), doctor_call()]
        );
        down.server_down();
        refused_as_ever(&down);
    }
}

/// macOS: a start rlx answered while the server stayed down started nothing, so there is no host
/// to own: no doctor, and the rule stays relaxed.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_start_that_left_the_server_down_asks_no_doctor_and_keeps_the_rule() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    down.rig.rlx.answer(
        "restart",
        r#"{"error": "capacity_memory", "detail": "not enough memory for another agent"}"#,
        1,
    );
    let outcome = down.act(&restart("manager"));
    assert_eq!(outcome.error.as_deref(), Some("capacity_memory"));
    assert_eq!(down.notice(&outcome), None);
    assert!(!down.rig.server.alive());
    assert_eq!(down.rig.rlx.calls(), [restart("manager").argv().unwrap()]);
    down.rig.rlx.forget();
    assert_eq!(starts(&down.read()), [true]);
    // And the next start still goes.
    down.starts_the_server("spawn");
    let outcome = down.act(&spawn());
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(down.notice(&outcome), None);
    assert_eq!(
        down.rig.rlx.calls(),
        [spawn().argv().unwrap(), doctor_call()]
    );
}

/// macOS: the relaxed rule is each project's own, from its own last answered listing. A project
/// whose listing carried no `spawn_host` waits for the server, whatever another project's said;
/// and a project whose next listing has none any more (an older rlx answered) waits again, even
/// when only it was read.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_the_relaxed_rule_goes_by_each_project_s_own_last_listing() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    with_ops(&down);
    assert_eq!(starts(&down.read()), [true, false], "prj_demo, prj_ops");
    refused_in(&down, "prj_ops");
    // prj_demo's next listing has no spawn_host: read on its own (prj_ops keeps its listing).
    down.rig
        .rlx
        .answer("fleet-ls", &demo_listing(&down, false), 0);
    assert_eq!(starts(&down.read_only("prj_demo")), [false]);
    refused_in(&down, "prj_demo");
    assert_eq!(starts(&down.read()), [false, false]);
}

/// macOS: the same through the follow stream: each project's line is marked from its own
/// listing, a later line without `spawn_host` takes it back, and the gate goes by the same.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_the_follow_stream_marks_each_project_from_its_own_listing() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    let ops = with_ops(&down);
    down.rig.rlx.stream(
        "follow.ndjson",
        &format!(
            "{}\n{}\n{{\"synced\": true, \"projects\": 2}}\n",
            follow_line(&demo_listing(&down, true)),
            follow_line(&ops)
        ),
    );
    let terminals = Arc::new(fleet_terminals(
        down.tmux.backend(down.rig.server.socket.clone()),
        &down.rig.rlx,
    ));
    let shell = Arc::new(Shell::default());
    let (started, rx) = start_follow(&shell, &terminals);
    assert_eq!(started, FollowStart::Following);
    let FollowEvent::Lines { server, lines, .. } = rx.recv_timeout(LIMIT).expect("the start batch")
    else {
        panic!("lines first")
    };
    assert!(!server);
    assert_eq!(
        marks(&lines),
        [("prj_demo".to_owned(), true), ("prj_ops".to_owned(), false)]
    );
    refused_by(&shell, &terminals, "prj_ops");
    // prj_demo's next line has no spawn_host: its mark and its gate go back.
    down.rig.rlx.stream(
        "follow-0.ndjson",
        &format!("{}\n", follow_line(&demo_listing(&down, false))),
    );
    let FollowEvent::Lines { lines, .. } = rx.recv_timeout(LIMIT).expect("the change") else {
        panic!("lines")
    };
    assert_eq!(marks(&lines), [("prj_demo".to_owned(), false)]);
    refused_by(&shell, &terminals, "prj_demo");
    assert!(shell.stop_follow());
}

/// macOS: a start rlx didn't answer (let go past the action's limit, still running) with the
/// server still down: rlx may start it later, as the app's, and nothing would check, so the run
/// turns strict and the person is told, with no doctor. Had the server come up by then, doctor
/// is asked as after any start.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_start_rlx_didnt_answer_with_the_server_still_down_turns_the_run_strict() {
    let Some(silent) = down(Some("tmux 3.4"), true) else {
        return;
    };
    let Some(late) = down(Some("tmux 3.4"), true) else {
        return;
    };
    silent.shell.set_action_limit(Duration::from_secs(1));
    silent.rig.rlx.hang("restart");
    let outcome = silent.act(&restart("manager"));
    assert_eq!(outcome.error.as_deref(), Some("no_answer"));
    assert_eq!(
        silent.notice(&outcome).as_deref(),
        Some(actions::ACTION_SILENT)
    );
    assert_eq!(
        actions::ACTION_SILENT,
        "rlx didn't answer, so who owns the fleet's tmux server can't be told."
    );
    assert!(!silent.rig.server.alive());
    assert_eq!(
        silent.rig.rlx.calls(),
        [restart("manager").argv().unwrap()],
        "no doctor: there is no server to ask about"
    );
    silent.rig.rlx.forget();
    assert_eq!(starts(&silent.read()), [false]);
    refused_as_ever(&silent);

    // No answer, but rlx had started the server by then: doctor is asked, and its own is fine.
    late.shell.set_action_limit(Duration::from_secs(1));
    late.starts_the_server("restart");
    late.rig.rlx.hang("restart");
    let outcome = late.act(&restart("manager"));
    assert_eq!(outcome.error.as_deref(), Some("no_answer"));
    assert_eq!(late.notice(&outcome), None, "the server is its own");
    assert!(late.rig.server.alive());
    assert_eq!(
        late.rig.rlx.calls(),
        [restart("manager").argv().unwrap(), doctor_call()]
    );
    late.server_down();
    assert_eq!(starts(&late.read()), [true]);
}

/// macOS: each condition missing, the tmux rule as ever (START_FLEET, rlx not asked): an rlx
/// whose listing has no `spawn_host` (0.10.x), a tmux before 3.2, a tmux whose version can't be
/// read. tmux -V is asked only once a listing had `spawn_host`.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_without_each_condition_the_tmux_rule_applies_as_ever() {
    let Some(old_rlx) = down(Some("tmux 3.4"), false) else {
        return;
    };
    assert_eq!(starts(&old_rlx.read()), [false]);
    refused_as_ever(&old_rlx);
    assert_eq!(
        old_rlx.tmux.asked(),
        0,
        "no spawn_host: tmux is never asked"
    );
    drop(old_rlx);
    for version in [Some("tmux 3.1c"), None, Some("tmux master")] {
        let Some(down) = down(version, true) else {
            return;
        };
        assert_eq!(starts(&down.read()), [false], "{version:?}");
        refused_as_ever(&down);
        assert_eq!(down.tmux.asked(), 1, "{version:?}: asked once, and kept");
    }
}

/// Linux (and every OS but macOS): no responsible process to disclaim, so the tmux rule always
/// applies, whatever rlx and tmux are. tmux -V is never asked.
#[cfg(not(target_os = "macos"))]
#[test]
fn off_macos_the_tmux_rule_always_applies() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    assert_eq!(starts(&down.read()), [false]);
    down.starts_the_server("restart");
    down.starts_the_server("spawn");
    refused_as_ever(&down);
    assert!(!down.rig.server.alive());
    assert_eq!(down.tmux.asked(), 0, "tmux -V is never asked off macOS");
}

// ---- the check after a tmux start: rlx's narrow doctor, on its own ---------------------------

/// `rlx --json doctor --only fleet-hosts` as rlx 6a7c329e8 answers it (fixtures/README.md).
const DOCTOR_ONLY_OWN: &str = include_str!("fixtures/doctor-only-6a7c329e8-own.json");
const DOCTOR_ONLY_APP_OWNS: &str = include_str!("fixtures/doctor-only-6a7c329e8-app-owns.json");
const DOCTOR_ONLY_NO_HOST: &str = include_str!("fixtures/doctor-only-6a7c329e8-no-host.json");

/// Is `pid`, a child this test's shell started, still running? `kill -0` (signal 0: nothing is
/// sent): once it is reaped, no.
fn alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// A scratch folder of this test's own, empty.
fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rlxapp-test-check-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Each Rust file of the app with its code: the file up to its own block of tests
/// (`#[cfg(test)]` then `mod tests {`), or all of it. An out-of-line `mod tests;` is only a
/// declaration, so the code after it is read; test files (`tests.rs`) are left out.
fn app_code() -> Vec<(PathBuf, String)> {
    let mut files = Vec::new();
    let mut dirs = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            let rust = path.extension().is_some_and(|e| e == "rs");
            if !rust || path.file_name().is_some_and(|n| n == "tests.rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            let code = text
                .split("#[cfg(test)]\nmod tests {")
                .next()
                .unwrap_or_default()
                .to_owned();
            files.push((path, code));
        }
    }
    files
}

/// Does a string literal hold `doctor` as an argv word: `"doctor"` itself, or a command line
/// with it (`"--json doctor"`, `"doctor "`, `"doctor --only …"`)? A sentence that names rlx
/// doctor ("rlx doctor didn't answer, …") doesn't.
fn doctor_word(literal: &str) -> bool {
    literal.trim() == "doctor"
        || literal.starts_with("doctor ")
        || literal.ends_with(" doctor")
        || literal.contains(" doctor -")
        || literal.contains("--json doctor")
}

/// The one doctor the app runs is rlx's narrow one (`--json doctor --only fleet-hosts`), from
/// one builder called from one place, the check; no other code of the app has doctor as an
/// argv word. The whole doctor reads one Keychain item per Claude account, so the app never
/// runs it, not even as a fallback.
#[test]
fn the_only_doctor_the_app_runs_is_rlx_s_narrow_one() {
    assert_eq!(actions::doctor_argv(), doctor_call());
    assert_eq!(actions::DOCTOR_ONLY, "fleet-hosts");
    assert!(
        [
            "doctor",
            "--json doctor",
            "doctor ",
            "doctor --only x",
            "rlx doctor"
        ]
        .into_iter()
        .all(doctor_word)
    );
    assert!(!doctor_word(
        "rlx doctor didn't answer, so who owns it can't be told."
    ));
    let (mut named, mut built) = (Vec::new(), Vec::new());
    let files = app_code();
    for (path, code) in &files {
        for (n, line) in code.lines().enumerate() {
            let at = format!("{}:{}: {}", path.display(), n + 1, line.trim());
            // What is between a line's quotes.
            if line.split('"').skip(1).step_by(2).any(doctor_word) {
                named.push(at.clone());
            }
            if line.contains("doctor_argv()") && !line.contains("fn doctor_argv()") {
                built.push(at);
            }
        }
    }
    assert_eq!(named.len(), 1, "{named:#?}");
    assert!(
        named[0].contains("rlx/actions.rs:") && named[0].contains("\"--only\", DOCTOR_ONLY"),
        "{named:#?}"
    );
    assert_eq!(built.len(), 1, "{built:#?}");
    assert!(built[0].contains("rlx/check.rs:"), "{built:#?}");
    // The whole of a file whose tests are declared out of line is read (src/dashboards/mod.rs).
    let (_, dashboards) = files
        .iter()
        .find(|(path, _)| path.ends_with("dashboards/mod.rs"))
        .expect("src/dashboards/mod.rs");
    assert!(dashboards.contains("mod tests;") && dashboards.contains("pub fn put_back_on_exit"));
}

/// Each answer of the narrow doctor and the check's verdict, on every Unix (the check alone;
/// the relaxed rule itself is macOS's): its own, nothing; anything else turns the run strict
/// and says why. Only the narrow doctor is asked, once, whatever it answered: exit 2 (an rlx
/// without `--only`) is a failure like any other, never a fallback to the whole doctor (which
/// here would say "own").
#[test]
fn the_narrow_doctor_s_answer_is_the_check_s_verdict() {
    let dir = scratch("verdicts");
    let rlx = FakeRlx::new(&dir);
    rlx.answer("whole-doctor", DOCTOR_OWN, 0);
    const UNKNOWN: &str = "so who owns the fleet's tmux server can't be told.";
    let app_owns = "rlx doctor: the tmux server asq runs (pid 4242); responsible: pid 88101 (iTerm2) — an app's, so quitting that app can end the tmux server asq and every agent on it";
    let rlxd_only = r#"[{"name": "fleet host rlxd", "status": "ok", "detail": "rlxd runs (pid 4343); responsible: own", "fix": null, "ui_fix": null, "offer": null}]"#;
    let failing = r#"[{"name": "fleet host tmux", "status": "fail", "detail": "the tmux server asq didn't answer", "fix": "x", "ui_fix": null, "offer": null}]"#;
    let cases: [(&str, &str, i32, Option<String>); 8] = [
        ("own", DOCTOR_ONLY_OWN, 0, None),
        (
            "an app owns it",
            DOCTOR_ONLY_APP_OWNS,
            0,
            Some(app_owns.to_owned()),
        ),
        (
            "no host runs",
            DOCTOR_ONLY_NO_HOST,
            0,
            Some(format!(
                "rlx doctor has no 'fleet host tmux' row, {UNKNOWN}"
            )),
        ),
        (
            "rlxd's row only",
            rlxd_only,
            0,
            Some(format!(
                "rlx doctor has no 'fleet host tmux' row, {UNKNOWN}"
            )),
        ),
        (
            "a failing row, exit 1",
            failing,
            1,
            Some("rlx doctor: the tmux server asq didn't answer".to_owned()),
        ),
        (
            "exit 2: no --only",
            r#"{"error": "usage"}"#,
            2,
            Some(format!("rlx doctor failed (exit 2), {UNKNOWN}")),
        ),
        (
            "nothing readable",
            "",
            1,
            Some(format!("rlx doctor's answer didn't read, {UNKNOWN}")),
        ),
        (
            "past its limit",
            "",
            0,
            Some(actions::DOCTOR_SILENT.to_owned()),
        ),
    ];
    for (why, answer, code, said) in cases {
        let shell = Shell::default();
        rlx.forget();
        rlx.answer("doctor", answer, code);
        let hang = why == "past its limit";
        if hang {
            rlx.hang("doctor");
        }
        // Past its limit only when it hangs: the rest answer within a read's own.
        let limit = if hang { Duration::from_secs(1) } else { LIMIT };
        let id = shell.check_doctor(&rlx.bin, limit);
        let pid = hang.then(|| {
            eventually(LIMIT, "the doctor runs", || shell.doctor_pid().is_some());
            shell.doctor_pid().unwrap()
        });
        assert_eq!(shell.checked(id), said, "{why}");
        assert_eq!(shell.checks.strict(), said.is_some(), "{why}: strict");
        assert_eq!(
            rlx.calls(),
            [doctor_call()],
            "{why}: the narrow doctor, once"
        );
        if let Some(pid) = pid {
            eventually(LIMIT, "the doctor past its limit is killed", || !alive(pid));
        }
        assert_eq!(shell.doctor_pid(), None, "{why}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The check's doctor, ended before it answered (what the window hiding and the app quitting
/// call): killed and reaped before `stop_check` returns, on every Unix. A stopped check can't
/// say the server is its own: the run turns strict, and the person is told why.
#[test]
fn a_stopped_check_leaves_no_doctor_running_and_turns_the_run_strict() {
    let dir = scratch("stopped");
    let rlx = FakeRlx::new(&dir);
    rlx.hang("doctor");
    let shell = Shell::default();
    let id = shell.check_doctor(&rlx.bin, Duration::from_secs(60));
    eventually(LIMIT, "the doctor runs", || shell.doctor_pid().is_some());
    let pid = shell.doctor_pid().unwrap();
    let started = Instant::now();
    shell.stop_check();
    assert!(!alive(pid), "killed and reaped before stop_check returned");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(shell.checked(id).as_deref(), Some(check::CHECK_STOPPED));
    assert!(shell.checks.strict());
    assert_eq!(shell.doctor_pid(), None);
    // Nothing pending is no-op.
    shell.stop_check();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Waits until the check's hung doctor runs and has said what it was asked: its pid.
#[cfg(target_os = "macos")]
fn doctor_running(down: &Down) -> u32 {
    eventually(LIMIT, "the doctor runs", || {
        down.shell.doctor_pid().is_some() && down.rig.rlx.calls().contains(&doctor_call())
    });
    down.shell.doctor_pid().unwrap()
}

/// macOS: a start's outcome is given as soon as rlx answers it; the check follows on its own.
/// With a doctor that hangs, the outcome is back while the doctor still runs, and the verdict
/// comes only at the doctor's limit.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_the_outcome_comes_before_a_hung_doctor_ends() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    let limit = Duration::from_secs(4);
    down.shell.set_doctor_limit(limit);
    down.rig.rlx.hang("doctor");
    down.starts_the_server("restart");
    let started = Instant::now();
    let outcome = down.act(&resume("manager"));
    let answered = started.elapsed();
    assert!(outcome.ok, "{outcome:?}");
    let id = outcome.check.expect("a check follows");
    // Back before the doctor ended: it runs only now.
    let pid = doctor_running(&down);
    assert!(
        answered < limit,
        "the outcome waited for doctor: {answered:?}"
    );
    let notice = down.shell.checked(id);
    assert!(started.elapsed() >= limit, "the verdict is the doctor's");
    assert_eq!(notice.as_deref(), Some(actions::DOCTOR_SILENT));
    eventually(LIMIT, "the hung doctor is killed", || !alive(pid));
    assert_eq!(
        down.rig.rlx.calls(),
        [resume("manager").argv().unwrap(), doctor_call()]
    );
    down.server_down();
    refused_as_ever(&down);
}

/// macOS: while a check is pending, no tmux start goes with the server down: each is refused
/// and rlx isn't asked, until the verdict. A start with the server up goes as ever. Ended there
/// (the window hidden), its doctor is gone at once and the run is strict.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_no_tmux_start_goes_with_the_server_down_while_a_check_is_pending() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    down.shell.set_doctor_limit(Duration::from_secs(60));
    down.rig.rlx.hang("doctor");
    down.starts_the_server("restart");
    let outcome = down.act(&resume("manager"));
    assert!(outcome.ok, "{outcome:?}");
    let id = outcome.check.expect("a check follows");
    let pid = doctor_running(&down);
    down.rig.rlx.forget();
    // The server runs (rlx started it): a spawn goes as ever, with no check of its own.
    let spawned = down.act(&spawn());
    assert!(spawned.ok, "{spawned:?}");
    assert_eq!(spawned.check, None);
    assert_eq!(down.rig.rlx.calls(), [spawn().argv().unwrap()]);
    down.rig.rlx.forget();
    // The server goes down again before the verdict (the test's own private one).
    down.rig.server.tmux_ok(&["kill-server"]);
    for action in starts_in("prj_demo") {
        let refused = down.act(&action);
        assert_eq!(
            (refused.error.as_deref(), refused.detail.as_deref()),
            (Some(check::CHECK_PENDING_CODE), Some(check::CHECK_PENDING)),
            "{action:?}"
        );
        assert_eq!(refused.check, None);
    }
    assert!(
        down.rig.rlx.calls().is_empty(),
        "{:?}",
        down.rig.rlx.calls()
    );
    assert!(!down.rig.server.alive());
    down.shell.stop_check();
    assert!(!alive(pid), "killed and reaped before stop_check returned");
    assert_eq!(
        down.shell.checked(id).as_deref(),
        Some(check::CHECK_STOPPED)
    );
    assert_eq!(starts(&down.read()), [false]);
    refused_as_ever(&down);
}

/// macOS: a check is pending from the moment its start is let go, before rlx answers it: a
/// second tmux start meanwhile (a second click on Resume, say) is refused, rlx not asked.
#[cfg(target_os = "macos")]
#[test]
fn on_macos_a_second_tmux_start_while_rlx_still_runs_the_first_is_refused() {
    let Some(down) = down(Some("tmux 3.4"), true) else {
        return;
    };
    down.shell.set_action_limit(Duration::from_secs(5));
    down.rig.rlx.hang("restart");
    std::thread::scope(|scope| {
        let first = scope.spawn(|| down.act(&resume("manager")));
        eventually(LIMIT, "rlx runs the first start", || {
            down.rig.rlx.calls() == [resume("manager").argv().unwrap()]
        });
        for action in [resume("manager"), spawn()] {
            let again = down.act(&action);
            assert_eq!(
                again.error.as_deref(),
                Some(check::CHECK_PENDING_CODE),
                "{action:?}"
            );
        }
        assert_eq!(down.rig.rlx.calls(), [resume("manager").argv().unwrap()]);
        let first = first.join().unwrap();
        assert_eq!(first.error.as_deref(), Some("no_answer"));
        assert_eq!(down.notice(&first).as_deref(), Some(actions::ACTION_SILENT));
    });
}
