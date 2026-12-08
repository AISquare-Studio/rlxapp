//! The rlxd backend against a PRIVATE rlxd on a temp home (testkit), never the real home or its
//! rlxd. Dummy PTYs come from the harness's own cli connection.

use super::conn::NOT_RUNNING;
use super::testkit::{LIMIT, TestRlxd, ptys, temp_home};
use super::{RlxdBackend, too_large};
use crate::terminal::backend::{
    Input, PtyId, PtyTarget, Status, TerminalBackend, TerminalError, ViewEvent,
};
use crate::terminal::tmux::control::HIGH_WATER;
use crate::terminal::tmux::testkit::{Shown, TestServer, eventually, recorder};
use rlxd_client::proto::MAX_PTY_WRITE;
use std::io::BufRead;
use std::time::{Duration, Instant};

/// A PTY that prints a coloured line, then echoes every line it reads (tmux's tests' ECHO).
const ECHO: &str =
    "printf '\\033[31mRED\\033[0m ready\\n'; while read line; do echo \"got:$line\"; done";

/// A PTY that writes every byte it receives to `file`, raw. It prints "raw" once its terminal
/// is raw: a key sent before that (C-c) would be the shell's signal.
fn recorder_script(file: &std::path::Path, bracketed: bool) -> String {
    let bracket = if bracketed {
        "printf '\\033[?2004h'; "
    } else {
        ""
    };
    format!(
        "{bracket}stty raw -echo; printf raw; exec cat > '{}'",
        file.display()
    )
}

fn received(path: &std::path::Path) -> Vec<u8> {
    std::fs::read(path).unwrap_or_default()
}

fn printed(rlxd: &TestRlxd, pty: &PtyTarget, text: &str) {
    eventually(LIMIT, "the pty printed", || {
        rlxd.screen(pty).text.contains(text)
    });
}

/// The rows a Screen event's data writes, as screen::seed wrote them.
fn screen_rows(data: &str, rows: u16) -> Vec<String> {
    let body = data.rsplit_once("\x1b[0m").map(|(b, _)| b).unwrap_or(data);
    let lines: Vec<String> = body.split("\x1b[0m\r\n").map(str::to_owned).collect();
    lines[lines.len().saturating_sub(usize::from(rows))..].to_vec()
}

#[test]
fn lists_the_ptys_of_its_home() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let a = rlxd.spawn("sleep 600");
    let b = rlxd.spawn("sleep 600");
    let backend = rlxd.backend();
    assert_eq!(backend.status(), Status::Ready);
    let listed = backend.list_panes().unwrap();
    let ids: Vec<_> = listed.iter().map(|p| p.pty_id.as_str()).collect();
    assert_eq!(ids, [a.pty_id.as_str(), b.pty_id.as_str()]);
    assert_eq!((listed[0].cols, listed[0].rows), (80, 24));
}

#[test]
fn open_shows_the_current_screen_with_colours_as_tmux_captures_it_then_streams() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(ECHO);
    printed(&rlxd, &pty, "ready");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let (cols, rows, data) = shown.screens[0].clone();
    assert_eq!((cols, rows), (80, 24));
    assert!(data.contains("\x1b[31mRED"), "no colour in {data:?}");
    assert!(data.contains(" ready"));

    // The same output in a tmux pane of the same size: the view's rows are tmux's capture.
    if let Some(server) = TestServer::start(ECHO) {
        let pane = server.first_pane();
        eventually(LIMIT, "the pane printed", || {
            server
                .tmux_ok(&["capture-pane", "-p", "-t", &pane])
                .contains("ready")
        });
        let capture = server.tmux_ok(&["capture-pane", "-p", "-e", "-t", &pane]);
        let tmux_rows: Vec<String> = capture
            .strip_suffix('\n')
            .unwrap_or(&capture)
            .split('\n')
            .map(str::to_owned)
            .collect();
        assert_eq!(screen_rows(&data, rows), tmux_rows);
    }

    // Typed text and a named key arrive; the PTY's answer streams back.
    let text = Input::Text {
        data: "héllo".into(),
    };
    backend.write(view, text).unwrap();
    let enter = Input::Key {
        name: "Enter".into(),
    };
    backend.write(view, enter).unwrap();
    shown.until(&rx, LIMIT, |s| s.output.contains("got:héllo"));
    backend.close(view);
}

#[test]
fn typed_text_named_keys_and_pastes_arrive_as_bytes() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let file = rlxd.file("received");
    let pty = rlxd.spawn(&recorder_script(&file, false));
    printed(&rlxd, &pty, "raw");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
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
    // The bytes tmux's own test expects for the same input: rlxd encodes as tmux does.
    let want: &[u8] = b"h\xc3\xa9 ~$;\x1b[A\x03\x1bx\r\x1b[15~\x7f\ta\rb\x1b[M !!";
    eventually(LIMIT, "every byte arrived", || received(&file) == want);
    // Bytes that aren't text, and a name that isn't a key, are refused: nothing is sent.
    assert!(matches!(
        backend.write(view, Input::Bytes { data: vec![0xff] }),
        Err(TerminalError::Refused(_))
    ));
    assert!(matches!(
        backend.write(
            view,
            Input::Key {
                name: "hello world".into()
            }
        ),
        Err(TerminalError::Refused(_))
    ));
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(received(&file), want);
    backend.close(view);
}

#[test]
fn a_paste_is_bracketed_when_the_program_asked_for_it() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let file = rlxd.file("bracketed");
    let pty = rlxd.spawn(&recorder_script(&file, true));
    printed(&rlxd, &pty, "raw");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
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
fn a_write_over_128_kib_is_refused_whole_never_split() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let file = rlxd.file("big");
    let pty = rlxd.spawn(&recorder_script(&file, false));
    printed(&rlxd, &pty, "raw");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    // Exactly the cap, in UTF-8 bytes, goes.
    let at_cap = "x".repeat(MAX_PTY_WRITE);
    backend.write(view, Input::Paste { data: at_cap }).unwrap();
    eventually(LIMIT, "the paste at the cap arrived", || {
        received(&file).len() == MAX_PTY_WRITE
    });
    // One byte more is refused, with a message, and nothing of it is sent: never split.
    let over = "x".repeat(MAX_PTY_WRITE + 1);
    assert_eq!(
        backend.write(view, Input::Paste { data: over.clone() }),
        Err(TerminalError::Refused(too_large(
            "paste",
            MAX_PTY_WRITE + 1
        )))
    );
    assert_eq!(
        backend.write(view, Input::Text { data: over }),
        Err(TerminalError::Refused(too_large("text", MAX_PTY_WRITE + 1)))
    );
    // Counted in bytes, not characters: 65,537 two-byte characters are over.
    let wide = "é".repeat(MAX_PTY_WRITE / 2 + 1);
    assert!(matches!(
        backend.write(view, Input::Paste { data: wide }),
        Err(TerminalError::Refused(_))
    ));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(received(&file).len(), MAX_PTY_WRITE);
    backend.close(view);
}

#[test]
fn resize_sizes_the_pty_and_the_view_follows() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(ECHO);
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend.resize(view, 100, 30).unwrap();
    shown.until(&rx, LIMIT, |s| {
        s.screens
            .last()
            .is_some_and(|(c, r, _)| (*c, *r) == (100, 30))
    });
    let listed = rlxd.list();
    assert_eq!((listed[0].cols, listed[0].rows), (100, 30));
    backend.close(view);
}

#[test]
fn opening_a_view_never_resizes_the_pty() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(ECHO);
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    let listed = rlxd.list();
    assert_eq!((listed[0].cols, listed[0].rows), (80, 24));
    backend.close(view);
}

#[test]
fn a_view_of_a_pty_whose_program_ends_says_so() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn("read line; printf 'bye\\n'; exit 3");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend
        .write(view, Input::Text { data: "x\r".into() })
        .unwrap();
    shown.until(&rx, LIMIT, |s| s.ended.is_some());
    assert_eq!(
        shown.ended.as_deref(),
        Some("The agent's program ended (exit status 3).")
    );
    // rlxd keeps the PTY (as remain-on-exit keeps a pane): it is still listed, exited.
    assert!(rlxd.list()[0].exited);
    // Opened again, its last screen shows, and it says it has ended.
    let (sink, rx) = recorder();
    let again = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| s.ended.is_some());
    assert!(shown.screens[0].2.contains("bye"));
    backend.close(view);
    backend.close(again);
}

/// A view that falls behind (output not acknowledged, over HIGH_WATER) is sent nothing more;
/// once it has acknowledged what it was sent, it gets a fresh screen and streams again.
#[test]
fn a_view_that_fell_behind_recovers_once_it_has_acknowledged_what_it_was_sent() {
    let script = "stty -echo; while read line; do if [ \"$line\" = big ]; then \
        head -c 5000000 /dev/zero | tr '\\0' x; echo; else echo \"got:$line\"; fi; done";
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(script);
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());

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

    // Everything sent is acknowledged: a fresh screen, then the PTY's output again.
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
fn closing_views_leaves_rlxd_and_its_ptys_running() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    rlxd.spawn(ECHO);
    rlxd.spawn("sleep 600");
    let before = ptys(&rlxd.list());
    let pid = rlxd.pid();
    let backend = rlxd.backend();
    let mut views = Vec::new();
    for pty in rlxd.list() {
        let (sink, rx) = recorder();
        let target = PtyTarget {
            pty_id: PtyId::parse(&pty.pty_id).unwrap(),
        };
        views.push(backend.open(&target, sink).unwrap());
        Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    }
    // Two streams and the request connection.
    assert_eq!(rlxd.tui_clients(), 3);
    for view in views {
        backend.close(view);
    }
    eventually(LIMIT, "the app's connections closed", || {
        rlxd.tui_clients() == 0
    });
    assert!(!backend.connected());
    assert_eq!(rlxd.pid(), pid, "rlxd is the one that was running");
    assert_eq!(ptys(&rlxd.list()), before, "every pty is as it was");
    drop(backend);
    assert_eq!(ptys(&rlxd.list()), before);
}

#[test]
fn a_quiet_view_outlasts_the_reply_limit() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(ECHO);
    printed(&rlxd, &pty, "ready");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    // Its stream waited at most the limit for its first frame, and as long as it likes after.
    std::thread::sleep(super::conn::REPLY_LIMIT + Duration::from_secs(1));
    backend
        .write(
            view,
            Input::Text {
                data: "still\r".into(),
            },
        )
        .unwrap();
    shown.until(&rx, LIMIT, |s| s.output.contains("got:still"));
    assert!(shown.ended.is_none());
    backend.close(view);
}

#[test]
fn the_connection_is_held_only_while_a_view_is_open() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn("sleep 600");
    let backend = rlxd.backend();
    // Made, it connects to nothing.
    assert_eq!(rlxd.tui_clients(), 0);
    // Asked with no view open, it connects, asks, and lets go: rlxd sees no tui client.
    assert_eq!(backend.status(), Status::Ready);
    backend.list_panes().unwrap();
    assert!(!backend.connected());
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    // A view holds its stream and the request connection until it closes.
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| !s.screens.is_empty());
    assert_eq!(rlxd.tui_clients(), 2);
    backend.list_panes().unwrap();
    assert!(backend.connected());
    backend.close(view);
    assert!(!backend.connected());
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    // A list asked for while nothing holds a connection doesn't keep one.
    backend.list_panes().unwrap();
    assert!(!backend.connected());
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
}

#[test]
fn a_view_whose_pty_ends_holds_no_connection_though_it_is_still_open() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let a = rlxd.spawn("sleep 600");
    let b = rlxd.spawn("read line; exit 3");
    let backend = rlxd.backend();
    let mut shown = Vec::new();
    let mut views = Vec::new();
    for pty in [&a, &b] {
        let (sink, rx) = recorder();
        views.push(backend.open(pty, sink).unwrap());
        let mut s = Shown::default();
        s.until(&rx, LIMIT, |s| !s.screens.is_empty());
        shown.push((s, rx));
    }
    // Two streams and the request connection.
    assert_eq!(rlxd.tui_clients(), 3);
    // a's PTY is killed (rlx's doing; the test's cli connection here). Its view, still open
    // (the app hasn't closed it), says so; its stream is gone, and b's view holds the rest.
    rlxd.kill(&a);
    let (s, rx) = &mut shown[0];
    s.until(rx, LIMIT, |s| s.ended.is_some());
    eventually(LIMIT, "b's stream and the request connection", || {
        rlxd.tui_clients() == 2
    });
    assert!(backend.connected());
    // b's program ends: with no list and no close after, nothing is held.
    backend
        .write(views[1], Input::Text { data: "x\r".into() })
        .unwrap();
    let (s, rx) = &mut shown[1];
    s.until(rx, LIMIT, |s| s.ended.is_some());
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    assert!(!backend.connected());
    // A write to an ended view says why, and holds nothing after.
    assert!(matches!(
        backend.write(views[0], Input::Text { data: "x".into() }),
        Err(TerminalError::NotFound(_))
    ));
    assert!(matches!(
        backend.write(views[1], Input::Text { data: "x".into() }),
        Err(TerminalError::Refused(_))
    ));
    assert!(!backend.connected());
    // Opened again, b (kept, exited) shows its last screen, says it ended, and holds nothing.
    let (sink, rx) = recorder();
    let again = backend.open(&b, sink).unwrap();
    Shown::default().until(&rx, LIMIT, |s| s.ended.is_some());
    assert!(!backend.connected());
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    for view in views.into_iter().chain([again]) {
        backend.close(view);
    }
    assert_eq!(rlxd.tui_clients(), 0);
}

/// rlxd processes running now, by pid (`ps`), but the harness's own private ones (the other
/// tests start and stop theirs meanwhile): what the not-running test compares.
fn rlxd_pids() -> Vec<String> {
    let harness = std::env::var(super::testkit::RLXD_VAR).unwrap_or_default();
    let out = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=,args="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut words = l.split_whitespace();
            let pid = words.next()?;
            let program = words.next()?;
            let rlxd = program == "rlxd" || program.ends_with("/rlxd");
            (rlxd && (harness.is_empty() || program != harness)).then(|| pid.to_owned())
        })
        .collect()
}

#[test]
fn with_no_rlxd_it_says_so_and_starts_none() {
    // No binary is needed: nothing serves this home, and nothing may start to.
    let home = temp_home("none");
    let before = rlxd_pids();
    let backend = RlxdBackend::new(Some(home.clone()));
    let not_running = TerminalError::Unavailable(NOT_RUNNING.into());
    assert_eq!(
        backend.status(),
        Status::Unavailable {
            reason: NOT_RUNNING.into()
        }
    );
    assert_eq!(backend.list_panes(), Err(not_running.clone()));
    let pty = PtyTarget {
        pty_id: PtyId::parse("0123456789abcdef0123456789abcdef").unwrap(),
    };
    assert_eq!(backend.open(&pty, recorder().0), Err(not_running));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(rlxd_pids(), before, "no rlxd process appeared");
    // No rlxd serves the home: none made its lock, its socket or its token.
    assert_eq!(
        std::fs::read_dir(&home).unwrap().count(),
        0,
        "nothing was made in the home"
    );
    assert!(!rlxd_client::Home::at(&home).socket().exists());
    std::fs::remove_dir_all(&home).unwrap();
}

/// Run by `the_app_*` as a separate process: holds a view of every PTY of the home named by
/// RLXAPP_TEST_CHILD_HOME, says READY, then quits or waits to be killed.
#[test]
#[ignore = "a child process of the app-exit tests"]
fn child_app_holding_rlxd_views() {
    let Some(home) = std::env::var_os("RLXAPP_TEST_CHILD_HOME") else {
        return;
    };
    let backend = RlxdBackend::new(Some(home.into()));
    let mut receivers = Vec::new();
    for pty in backend.list_panes().unwrap() {
        let (sink, rx) = recorder();
        let target = PtyTarget {
            pty_id: PtyId::parse(&pty.pty_id).unwrap(),
        };
        backend.open(&target, sink).unwrap();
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
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    rlxd.spawn(ECHO);
    rlxd.spawn("sleep 600");
    let before = ptys(&rlxd.list());
    let pid = rlxd.pid();
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "terminal::rlxd::tests::child_app_holding_rlxd_views",
            "--exact",
            "--ignored",
            "--nocapture",
        ])
        .env("RLXAPP_TEST_CHILD_HOME", rlxd.home())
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
    // Two streams and the request connection.
    assert_eq!(rlxd.tui_clients(), 3);
    if quit {
        let mut stdin = child.stdin.take().unwrap();
        std::io::Write::write_all(&mut stdin, b"quit\n").unwrap();
    } else {
        child.kill().unwrap(); // a crash or a force quit: SIGKILL, no cleanup
    }
    child.wait().unwrap();
    eventually(LIMIT, "the dead app's connections are gone", || {
        rlxd.tui_clients() == 0
    });
    assert_eq!(rlxd.pid(), pid, "rlxd survives the app");
    assert_eq!(
        ptys(&rlxd.list()),
        before,
        "every pty survives the app: same ids, pids, none exited"
    );
}

#[test]
fn the_app_crashing_leaves_rlxd_and_its_ptys_running() {
    app_exits(false);
}

#[test]
fn the_app_quitting_leaves_rlxd_and_its_ptys_running() {
    app_exits(true);
}
