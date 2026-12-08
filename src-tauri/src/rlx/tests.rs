//! The fleet shell against a fake rlx (a script that records its argv and answers with recorded
//! rlx 0.10.2.1 shapes, made-up names) and a private tmux server. Never the real rlx, the real
//! home or the fleet's `asq` server.

use super::actions::{Action, HostSetting};
use super::*;
use crate::terminal::backend::Socket;
use crate::terminal::env::ToolEnv;
use crate::terminal::tmux::TmuxBackend;
use crate::terminal::tmux::testkit::{TestServer, eventually, recorder};
use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;

/// A fake rlx in `dir`: each call's argv is a line of `calls` (arguments joined by `\x1f`), and
/// its answer is a file of `dir` picked by the subcommand. `<name>.code` holds an exit code.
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
case "$2 $3" in
  "project list") name=project-list ;;
  "fleet ls") name=fleet-ls ;;
  "config get") name=config-get ;;
  "config set") name=config-set-$5 ;;
  "board "*) name=board ;;
  "fleet "*) name=$3 ;;
  *) name=unknown ;;
esac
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
   "onboarded_at": "2026-12-01T10:00:00Z", "group_id": null, "position": 0, "pinned_at": null,
   "nickname": null, "name": "demo-app", "group": null, "pinned": false},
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
    let terminals = Terminals::with_rlx(server.backend(), rlx.bin.clone());
    Some(Rig {
        server,
        rlx,
        terminals,
        shell: Shell::default(),
        manager,
        coder,
    })
}

fn projects(read: &FleetRead) -> Vec<&FleetProject> {
    read.lines
        .iter()
        .filter_map(|line| match line {
            FleetLine::Project { project } => Some(project),
            FleetLine::Synced { .. } => None,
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
    // Each project's line, then `synced`, as the follow stream will print them.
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
                a.target.as_ref().map(|t| t.pane_id.clone()),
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
}

#[test]
fn nothing_that_starts_an_agent_is_sent_while_its_host_is_down() {
    let Some(rig) = rig() else { return };
    // A private server name with no server on it: as if the fleet's tmux server weren't up.
    let down = Socket::parse(&format!("{}-down", rig.server.name)).unwrap();
    let terminals = Terminals::with_rlx(
        TmuxBackend::new(ToolEnv::current(), vec![down]),
        rig.rlx.bin.clone(),
    );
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
    assert!(
        shell
            .act(
                &terminals,
                &Action::Spawn {
                    project: p(),
                    role: "coder".into(),
                    label: None,
                    task: None,
                    account: None,
                    prompt: None
                }
            )
            .ok
    );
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
    assert!(matches!(
        rig.shell.set_host(&rig.terminals, "tmux").unwrap(),
        HostSetting::Unknown { .. }
    ));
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
