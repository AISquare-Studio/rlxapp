//! The tmux backend against a private throwaway server (testkit), never rlx's fleet.

use super::testkit::{Shown, TestServer, eventually, recorder};
use crate::terminal::backend::{
    Input, PaneTarget, Socket, Status, TerminalBackend, TerminalError, ViewEvent,
};
use crate::terminal::env::ToolEnv;
use crate::terminal::tmux::TmuxBackend;
use crate::terminal::tmux::control::HIGH_WATER;
use std::io::BufRead;
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(10);

/// A pane that prints a coloured line, then echoes every line it reads.
const ECHO: &str =
    "printf '\\033[31mRED\\033[0m ready\\n'; while read line; do echo \"got:$line\"; done";

fn target(server: &TestServer, pane: &str) -> PaneTarget {
    PaneTarget {
        socket: server.socket.clone(),
        pane_id: pane.to_owned(),
    }
}

/// A pane that writes every byte it receives to `file`, raw.
fn recorder_script(file: &std::path::Path, bracketed: bool) -> String {
    let bracket = if bracketed {
        "printf '\\033[?2004h'; "
    } else {
        ""
    };
    format!("{bracket}stty raw -echo; exec cat > '{}'", file.display())
}

fn received(path: &std::path::Path) -> Vec<u8> {
    std::fs::read(path).unwrap_or_default()
}

#[test]
fn lists_the_panes_of_a_server() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let second = server.window("asq-demo", "agent-b", "sleep 600");
    let backend = server.backend();
    assert_eq!(backend.status(), Status::Ready);
    let panes = backend.list_panes().unwrap();
    let windows: Vec<_> = panes
        .iter()
        .map(|p| (p.window.as_str(), p.session.as_str()))
        .collect();
    assert_eq!(windows, [("agent-a", "asq-demo"), ("agent-b", "asq-demo")]);
    let b = panes.iter().find(|p| p.target.pane_id == second).unwrap();
    assert_eq!((b.cols, b.rows, b.dead), (80, 24, false));
    assert_eq!(b.target.socket, server.socket);
}

#[test]
fn open_shows_the_current_screen_with_colours_then_streams_output() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let pane = server.first_pane();
    eventually(LIMIT, "the pane printed", || {
        server
            .tmux_ok(&["capture-pane", "-p", "-t", &pane])
            .contains("RED ready")
    });
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let (cols, rows, data) = &shown.screens[0];
    assert_eq!((*cols, *rows), (80, 24));
    assert!(data.contains("\x1b[31mRED"), "no colour in {data:?}");
    assert!(data.contains(" ready"));

    // Typed text and a named key arrive; the pane's answer streams back.
    backend
        .write(
            view,
            Input::Text {
                data: "héllo".into(),
            },
        )
        .unwrap();
    backend
        .write(
            view,
            Input::Key {
                name: "Enter".into(),
            },
        )
        .unwrap();
    shown.until(&rx, LIMIT, |s| s.output.contains("got:héllo"));
    backend.close(view);
}

/// The first screen a view of `pane` is sent, once tmux shows the pane asked for `mode`.
fn first_screen(server: &TestServer, pane: &str, mode: &str) -> String {
    eventually(LIMIT, "the pane set its mouse mode", || {
        server
            .tmux_ok(&["display-message", "-p", "-t", pane, mode])
            .trim()
            == "1"
    });
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(server, pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend.close(view);
    shown.screens[0].2.clone()
}

#[test]
fn a_view_turns_on_the_mouse_modes_its_pane_asked_for_and_no_other() {
    // Clicks only (1000): xterm.js must not report every move into the agent (1003).
    let Some(server) = TestServer::start("printf '\\033[?1000h'; sleep 600") else {
        return;
    };
    let clicks = server.first_pane();
    let seed = first_screen(&server, &clicks, "#{mouse_standard_flag}");
    assert!(seed.contains("\x1b[?1000h"), "no 1000 in {seed:?}");
    assert!(!seed.contains("\x1b[?1003h"), "1003 in {seed:?}");
    assert!(!seed.contains("\x1b[?1002h"), "1002 in {seed:?}");

    // Drags (1002): on, and not every move (1003) nor clicks only (1000).
    let drags = server.window(
        "asq-demo",
        "agent-drags",
        "printf '\\033[?1002h'; sleep 600",
    );
    let seed = first_screen(&server, &drags, "#{mouse_button_flag}");
    assert!(seed.contains("\x1b[?1002h"), "no 1002 in {seed:?}");
    assert!(!seed.contains("\x1b[?1003h"), "1003 in {seed:?}");
    assert!(!seed.contains("\x1b[?1000h"), "1000 in {seed:?}");

    // Every move (1003): on, and only it.
    let moves = server.window(
        "asq-demo",
        "agent-moves",
        "printf '\\033[?1003h'; sleep 600",
    );
    let seed = first_screen(&server, &moves, "#{mouse_all_flag}");
    assert!(seed.contains("\x1b[?1003h"), "no 1003 in {seed:?}");
    assert!(!seed.contains("\x1b[?1000h"), "1000 in {seed:?}");
}

#[test]
fn typed_text_named_keys_and_pastes_arrive_as_bytes() {
    let Some(server) = TestServer::start("sleep 600") else {
        return;
    };
    let file = server.file("received");
    let pane = server.window("asq-demo", "agent-raw", &recorder_script(&file, false));
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());

    backend
        .write(
            view,
            Input::Text {
                data: "hé ~$;".into(),
            },
        )
        .unwrap();
    for key in ["Up", "C-c", "M-x", "Enter", "F5", "BSpace", "Tab"] {
        backend
            .write(view, Input::Key { name: key.into() })
            .unwrap();
    }
    backend
        .write(
            view,
            Input::Paste {
                data: "a\nb".into(),
            },
        )
        .unwrap();
    backend
        .write(
            view,
            Input::Bytes {
                data: vec![0x1b, b'[', b'M', 32, 33, 33],
            },
        )
        .unwrap();
    let want: &[u8] = b"h\xc3\xa9 ~$;\x1b[A\x03\x1bx\r\x1b[15~\x7f\ta\rb\x1b[M !!";
    eventually(LIMIT, "every byte arrived", || received(&file) == want);
    // The paste buffer was the app's own and is gone.
    assert!(!server.tmux_ok(&["list-buffers"]).contains("rlxapp-paste"));
    backend.close(view);
}

#[test]
fn a_paste_is_bracketed_when_the_program_asked_for_it() {
    let Some(server) = TestServer::start("sleep 600") else {
        return;
    };
    let file = server.file("bracketed");
    let pane = server.window("asq-demo", "agent-paste", &recorder_script(&file, true));
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    // Big enough to be staged in several set-buffer lines.
    let text: String = "line ~ \"quoted\" $HOME ;\n".repeat(2000);
    backend
        .write(view, Input::Paste { data: text.clone() })
        .unwrap();
    let want = format!("\x1b[200~{}\x1b[201~", text.replace('\n', "\r"));
    eventually(LIMIT, "the bracketed paste arrived", || {
        received(&file) == want.as_bytes()
    });
    backend.close(view);
}

#[test]
fn resize_sizes_the_window_and_the_view_follows() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let pane = server.first_pane();
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend.resize(view, 100, 30).unwrap();
    shown.until(&rx, LIMIT, |s| {
        s.screens
            .last()
            .is_some_and(|(c, r, _)| (*c, *r) == (100, 30))
    });
    let size = server.tmux_ok(&[
        "list-panes",
        "-t",
        &pane,
        "-F",
        "#{pane_width}x#{pane_height}",
    ]);
    assert_eq!(size.trim(), "100x30");
    backend.close(view);
}

#[test]
fn opening_a_view_never_resizes_the_agent_s_window() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let pane = server.first_pane();
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    let size = server.tmux_ok(&[
        "list-panes",
        "-t",
        &pane,
        "-F",
        "#{pane_width}x#{pane_height}",
    ]);
    assert_eq!(size.trim(), "80x24");
    backend.close(view);
}

#[test]
fn a_busy_pane_no_view_shows_sends_nothing_to_the_shown_one() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    server.window(
        "asq-demo",
        "agent-busy",
        "while true; do echo busy; sleep 0.01; done",
    );
    let pane = server.first_pane();
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    std::thread::sleep(Duration::from_millis(400));
    shown.until(&rx, LIMIT, |_| true);
    while let Ok(event) = rx.try_recv() {
        assert!(!format!("{event:?}").contains("busy"), "{event:?}");
    }
    backend.close(view);
}

/// A view that falls behind (output not acknowledged, over HIGH_WATER) is sent nothing more;
/// once it has acknowledged what it was sent, it gets a fresh screen and streams again. (It
/// used to count output it was never sent, so it never caught up: no output, keys typed blind.)
#[test]
fn a_view_that_fell_behind_recovers_once_it_has_acknowledged_what_it_was_sent() {
    let script = "stty -echo; while read line; do if [ \"$line\" = big ]; then \
        head -c 5000000 /dev/zero | tr '\\0' x; echo; else echo \"got:$line\"; fi; done";
    let Some(server) = TestServer::start(script) else {
        return;
    };
    let pane = server.first_pane();
    let backend = server.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&target(&server, &pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());

    // 5,000,000 characters, none acknowledged: the view is sent up to HIGH_WATER, then nothing.
    let enter = || Input::Key {
        name: "Enter".into(),
    };
    backend
        .write(view, Input::Text { data: "big".into() })
        .unwrap();
    backend.write(view, enter()).unwrap();
    let mut sent = 0;
    let start = Instant::now();
    loop {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(ViewEvent::Output { data }) => sent += data.encode_utf16().count(),
            Ok(other) => panic!("only output was expected, not {other:?}"),
            Err(_) if sent > HIGH_WATER - (1 << 20) => break,
            Err(_) => assert!(start.elapsed() < 3 * LIMIT, "only {sent} units came"),
        }
    }
    assert!(sent <= HIGH_WATER, "{sent} units sent unacknowledged");

    // Everything sent is acknowledged: a fresh screen, then the pane's output again.
    backend.ack(view, sent);
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend
        .write(
            view,
            Input::Text {
                data: "after".into(),
            },
        )
        .unwrap();
    backend.write(view, enter()).unwrap();
    shown.until(&rx, LIMIT, |s| {
        s.output.contains("got:after")
            || s.screens
                .last()
                .is_some_and(|(_, _, d)| d.contains("got:after"))
    });
    backend.close(view);
}

#[test]
fn closing_views_leaves_the_server_and_its_panes_running() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let other = server.window("asq-demo", "agent-b", "sleep 600");
    let before = server.panes();
    let backend = server.backend();
    let mut views = Vec::new();
    for pane in [server.first_pane(), other.clone()] {
        let (sink, rx) = recorder();
        views.push(backend.open(&target(&server, &pane), sink).unwrap());
        Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    }
    assert_eq!(server.clients().len(), 1, "one control client per session");
    for view in views {
        backend.close(view);
    }
    eventually(LIMIT, "the control client detached", || {
        server.clients().is_empty()
    });
    assert!(server.alive());
    assert_eq!(server.panes(), before, "every pane is as it was");
    drop(backend);
    assert!(server.alive());
}

/// Run by `the_app_exiting_*` as a separate process: holds two views on the server named by
/// RLXAPP_TEST_CHILD_SOCKET, says READY, then quits or waits to be killed.
#[test]
#[ignore = "a child process of the app-exit tests"]
fn child_app_holding_views() {
    let Some(name) = std::env::var_os("RLXAPP_TEST_CHILD_SOCKET") else {
        return;
    };
    let socket = Socket::parse(name.to_str().unwrap()).unwrap();
    let backend = TmuxBackend::new(ToolEnv::current(), vec![socket.clone()]);
    let panes = backend.list_panes().unwrap();
    let mut receivers = Vec::new();
    for pane in &panes {
        let (sink, rx) = recorder();
        backend.open(&pane.target, sink).unwrap();
        Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
        receivers.push(rx);
    }
    println!("READY");
    std::io::Write::flush(&mut std::io::stdout()).unwrap();
    if std::env::var_os("RLXAPP_TEST_CHILD_QUIT").is_some() {
        // Told to quit (a line on stdin): a quit that runs no cleanup at all.
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
        std::process::exit(0);
    }
    std::thread::sleep(Duration::from_secs(120));
}

fn app_exits(quit: bool) {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    server.window("asq-demo", "agent-b", "sleep 600");
    let before = server.panes();
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "terminal::tmux::tests::child_app_holding_views",
            "--exact",
            "--ignored",
            "--nocapture",
        ])
        .env("RLXAPP_TEST_CHILD_SOCKET", &server.name)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if quit {
        command.env("RLXAPP_TEST_CHILD_QUIT", "1");
    }
    let mut child = command.spawn().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut lines = std::io::BufReader::new(stdout).lines();
    assert!(
        lines.any(|l| l.is_ok_and(|l| l.trim() == "READY")),
        "the child app never opened its views"
    );
    assert_eq!(server.clients().len(), 1);
    if quit {
        let mut stdin = child.stdin.take().unwrap();
        std::io::Write::write_all(&mut stdin, b"quit\n").unwrap();
    } else {
        child.kill().unwrap(); // a crash or a force quit: SIGKILL, no cleanup
    }
    child.wait().unwrap();
    eventually(LIMIT, "the dead app's control client is gone", || {
        server.clients().is_empty()
    });
    assert!(server.alive(), "the server survives the app");
    assert_eq!(server.panes(), before, "every pane survives the app");
}

#[test]
fn the_app_crashing_leaves_the_server_and_its_panes_running() {
    app_exits(false);
}

#[test]
fn the_app_quitting_leaves_the_server_and_its_panes_running() {
    app_exits(true);
}

#[test]
fn with_no_server_it_says_so_and_starts_none() {
    let Some(_tmux) = super::testkit::tmux() else {
        return;
    };
    let name = format!("rlxapp-test-{}-none", std::process::id());
    let socket = Socket::parse(&name).unwrap();
    let backend = TmuxBackend::new(ToolEnv::current(), vec![socket.clone()]);
    assert_eq!(backend.status(), Status::NoFleet);
    assert_eq!(backend.list_panes(), Err(TerminalError::NoFleet));
    let (sink, _rx) = recorder();
    let opened = backend.open(
        &PaneTarget {
            socket: socket.clone(),
            pane_id: "%0".into(),
        },
        sink,
    );
    assert_eq!(opened, Err(TerminalError::NoFleet));
    // Nothing answers there now either: no server was started.
    let probe = std::process::Command::new(super::testkit::tmux().unwrap())
        .args(["-N", "-L", &name, "list-sessions"])
        .output()
        .unwrap();
    assert!(!probe.status.success());
}

#[test]
fn a_view_of_a_pane_that_goes_away_ends() {
    let Some(server) = TestServer::start(ECHO) else {
        return;
    };
    let pane = server.window("asq-demo", "agent-short", "sleep 600");
    let backend = server.backend();
    let (sink, rx) = recorder();
    backend.open(&target(&server, &pane), sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    // The harness (standing in for `rlx fleet stop`) ends the agent's window.
    server.tmux_ok(&[concat!("kill", "-window"), "-t", "asq-demo:agent-short"]);
    shown.until(&rx, LIMIT, |s| s.ended.is_some());
    assert!(server.alive());
}

#[test]
fn tmux_s_version_is_read_as_rlx_reads_it_and_anything_else_is_unknown() {
    use super::parse_version;
    for (said, version) in [
        ("tmux 3.4\n", Some((3, 4))),
        ("tmux 3.2a", Some((3, 2))),
        ("tmux 3.1c", Some((3, 1))),
        ("tmux next-3.6", Some((3, 6))),
        ("tmux 10.12", Some((10, 12))),
        ("tmux master", None),
        ("tmux 3", None),
        ("", None),
    ] {
        assert_eq!(parse_version(said), version, "{said:?}");
    }
}
