//! The rlxd backend against a PRIVATE rlxd on a temp home (testkit), never the real home or its
//! rlxd. Dummy PTYs come from the harness's own cli connection.

use super::conn::NOT_RUNNING;
use super::testkit::{LIMIT, TestRlxd, ptys, temp_home};
use super::{RlxdBackend, too_large};
use crate::terminal::backend::{
    Input, PaneTarget, PtyId, PtyTarget, Status, TerminalBackend, TerminalError, ViewEvent,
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

    // The same output in a tmux pane of the same size: the view's rows are tmux's capture, as
    // tmux's seed takes it (trailing spaces kept).
    if let Some(server) = TestServer::start(ECHO) {
        let pane = server.first_pane();
        eventually(LIMIT, "the pane printed", || {
            server
                .tmux_ok(&["capture-pane", "-p", "-t", &pane])
                .contains("ready")
        });
        let capture = server.tmux_ok(&["capture-pane", "-p", "-e", "-N", "-t", &pane]);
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

/// What a view has been sent so far, as one stream of bytes for a fresh terminal: its last
/// screen, then the output after it.
fn view_bytes(shown: &Shown) -> String {
    let (_, _, screen) = shown.screens.last().expect("a screen");
    format!("{screen}{}", shown.output)
}

/// Waits until `replay` (a fresh terminal written what a view was sent: [`TestRlxd::replay`])
/// shows what `agent` shows: the same rows in their colours, the same cursor, screen and
/// modes, and the same main screen under an alternate one. Fails with both, if it never
/// does. Rows are compared as they show, without `-N`'s allocated widths
/// ([`TestRlxd::screen_with_modes`]).
fn shows_the_same(rlxd: &TestRlxd, replay: &PtyTarget, agent: &PtyTarget) {
    let whole = |pty: &PtyTarget| {
        let s = rlxd.screen_with_modes(pty, false);
        (s.text, s.cursor, s.alternate, s.modes, s.main_screen)
    };
    let start = Instant::now();
    loop {
        let (view, theirs) = (whole(replay), whole(agent));
        if view == theirs {
            return;
        }
        if start.elapsed() > LIMIT {
            assert_eq!(view, theirs, "the view's terminal (left) isn't the agent's");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The first screen a tmux view of `script` in a `cols` x `rows` pane is sent, once the pane
/// shows `ready`; `None` with no tmux to test with.
fn tmux_first_screen(script: &str, cols: u16, rows: u16, ready: &str) -> Option<String> {
    let server = TestServer::start("sleep 600")?;
    let (cols, rows) = (cols.to_string(), rows.to_string());
    let pane = server
        .tmux_ok(&[
            "new-session",
            "-d",
            "-s",
            "same",
            "-x",
            &cols,
            "-y",
            &rows,
            "-P",
            "-F",
            "#{pane_id}",
            script,
        ])
        .trim()
        .to_owned();
    eventually(LIMIT, "the pane printed", || {
        server
            .tmux_ok(&["capture-pane", "-p", "-t", &pane])
            .contains(ready)
    });
    let backend = server.backend();
    let (sink, rx) = recorder();
    let target = PaneTarget {
        socket: server.socket.clone(),
        pane_id: pane,
    };
    let view = backend.open(&target, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend.close(view);
    Some(shown.screens[0].2.clone())
}

/// The reporter's bar (rlx's own #92 test) for `row`: two spaces, then 48 cells each on its
/// own truecolour background. In a 50-wide PTY it reaches the edge, and a capture without
/// `-N` drops its last coloured cell with the trailing spaces.
fn bar(row: u32) -> String {
    let mut text = "  ".to_owned();
    for i in 0..48 {
        text.push_str(&format!("\x1b[48;2;{};{};{row}m ", i * 5, 255 - i * 5));
    }
    text
}

#[test]
fn a_bar_s_last_coloured_cell_is_in_the_first_screen() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let file = rlxd.file("bars");
    let bars: String = (0..10)
        .map(|row| format!("{}\x1b[0m\n", bar(row)))
        .collect();
    std::fs::write(&file, bars).unwrap();
    let script = format!("cat '{}'; printf end; exec sleep 600", file.display());
    let pty = rlxd.spawn_sized(&script, 50, 6);
    printed(&rlxd, &pty, "end");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let (cols, rows, data) = shown.screens[0].clone();
    assert_eq!((cols, rows), (50, 6));
    // Every bar is in it as the program printed it, all 48 coloured cells to the edge: the
    // five on the screen and the five in its history (each after the reset tmux's capture
    // puts at the start of a row that follows a coloured one).
    let shown_rows: Vec<&str> = data.split("\x1b[0m\r\n").collect();
    assert_eq!(shown_rows.len(), 11, "{data:?}");
    for row in 0..10 {
        let printed = shown_rows[row as usize].trim_start_matches("\x1b[49m");
        assert_eq!(printed, bar(row), "bar {row}");
    }
    // A fresh terminal written this first screen shows what the PTY shows, and keeps every
    // bar's last cell in its colour.
    let replay = rlxd.replay(&view_bytes(&shown), 50, 6);
    shows_the_same(&rlxd, &replay, &pty);
    let kept = rlxd.screen_with_modes(&replay, true).text;
    for row in 5..10 {
        assert!(kept.contains(&bar(row)), "bar {row} in {kept:?}");
    }
    // And it is what a tmux view of the same program at the same size is sent, byte for byte.
    if let Some(tmux) = tmux_first_screen(&script, 50, 6, "end") {
        assert_eq!(data, tmux);
    }
    backend.close(view);
}

/// A program that tracks the mouse in SGR form (1000, 1006), sets a scroll region (rows 3 to
/// 6, a header above it and a footer below) and the application keypad, then echoes each line
/// it reads into the region, at its bottom.
const MODES: &str = "stty -echo; \
    printf 'header\\033[10;1Hfooter\\033[3;6r\\033[?1000h\\033[?1006h\\033=\\033[6;1Hready'; \
    while read line; do printf '\\n%s' \"$line\"; done";

#[test]
fn a_view_opened_after_its_program_set_modes_takes_them_on() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn_sized(MODES, 40, 10);
    printed(&rlxd, &pty, "ready");
    let set = rlxd
        .screen_with_modes(&pty, true)
        .modes
        .expect("rlxd says the modes");
    assert!(set.mouse.standard && set.mouse.sgr && set.keypad_app);
    assert_eq!(set.scroll_region, [2, 5]);

    // Opened fresh, after the program set them: the view's first screen sets them too.
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let first = shown.screens[0].2.clone();
    // xterm.js reports clicks (1000) in SGR form (1006), and the region and keypad are on.
    for (mode, what) in [
        ("\x1b[?1000h", "mouse clicks"),
        ("\x1b[?1006h", "SGR mouse"),
        ("\x1b[3;6r", "the scroll region"),
        ("\x1b=", "the application keypad"),
    ] {
        assert!(first.contains(mode), "no {what} in {first:?}");
    }
    assert!(!first.contains("\x1b[?1003h") && !first.contains("\x1b[?1002h"));
    // It is what a tmux view of the same program at the same size is sent.
    if let Some(tmux) = tmux_first_screen(MODES, 40, 10, "ready") {
        assert_eq!(first, tmux);
    }

    // Six lines into the region: it scrolls between the header and the footer.
    for n in 1..=6 {
        let line = Input::Text {
            data: format!("line {n}\r"),
        };
        backend.write(view, line).unwrap();
    }
    shown.until(&rx, LIMIT, |s| s.output.contains("line 6"));
    printed(&rlxd, &pty, "line 6");
    // A fresh terminal written what the view was sent draws it where the agent's does: the
    // last four lines in the region, the header and footer as they were, the same cursor, and
    // the same modes (the mouse in SGR form among them).
    let replay = rlxd.replay(&view_bytes(&shown), 40, 10);
    shows_the_same(&rlxd, &replay, &pty);
    let drawn = rlxd.screen_with_modes(&replay, false);
    let drawn_rows: Vec<&str> = drawn.text.lines().collect();
    assert_eq!(drawn_rows[0], "header");
    assert_eq!(&drawn_rows[2..6], ["line 3", "line 4", "line 5", "line 6"]);
    assert_eq!(drawn_rows[9], "footer");
    let modes = drawn.modes.unwrap();
    assert!(modes.mouse.standard && modes.mouse.sgr && !modes.mouse.any);
    backend.close(view);
}

/// A program that asks for every mouse move (1003) in SGR form (1006), and no other mode.
const MOVES: &str = "stty -echo; printf '\\033[?1003h\\033[?1006hready'; exec sleep 600";

#[test]
fn a_view_opened_after_its_program_asked_for_every_move_reports_moves_and_no_less() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn_sized(MOVES, 40, 10);
    printed(&rlxd, &pty, "ready");
    let set = rlxd
        .screen_with_modes(&pty, true)
        .modes
        .expect("rlxd says the modes");
    // rlxd's mouse.any is 1003 alone: clicks (1000) and drags (1002) were never asked for.
    let mouse = set.mouse;
    assert!(
        mouse.any && mouse.sgr && !mouse.standard && !mouse.button,
        "{mouse:?}"
    );

    // Opened fresh, after the program asked: the view's first screen asks xterm.js for every
    // move (1003, its #{mouse_all_flag}) in SGR form, and not for clicks or drags alone.
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let first = shown.screens[0].2.clone();
    assert!(
        first.contains("\x1b[?1003h") && first.contains("\x1b[?1006h"),
        "{first:?}"
    );
    assert!(
        !first.contains("\x1b[?1000h") && !first.contains("\x1b[?1002h"),
        "{first:?}"
    );
    // It is what a tmux view of the same program at the same size is sent.
    if let Some(tmux) = tmux_first_screen(MOVES, 40, 10, "ready") {
        assert_eq!(first, tmux);
    }

    // A fresh terminal written what the view was sent is in the agent's modes: every move.
    let replay = rlxd.replay(&view_bytes(&shown), 40, 10);
    shows_the_same(&rlxd, &replay, &pty);
    let drawn = rlxd.screen_with_modes(&replay, false).modes.unwrap().mouse;
    assert!(
        drawn.any && drawn.sgr && !drawn.standard && !drawn.button,
        "{drawn:?}"
    );
    backend.close(view);
}

/// A shell-like program that draws its main screen, then a full-screen one on the alternate
/// screen (`?1049h`, which saves the cursor), and on a line read leaves it and goes on where
/// it was.
const ALTERNATE: &str = "stty -echo; printf 'main 1\\nmain 2\\n$ edit'; \
    printf '\\033[?1049h\\033[H\\033[2JFULL SCREEN'; read line; \
    printf '\\033[?1049l done\\n$ '; exec sleep 600";

#[test]
fn a_view_opened_on_the_alternate_screen_gets_the_main_screen_back_when_it_ends() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn_sized(ALTERNATE, 40, 8);
    printed(&rlxd, &pty, "FULL SCREEN");
    let on = rlxd.screen_with_modes(&pty, false);
    assert!(on.alternate);
    let main = on.main_screen.flatten().expect("rlxd says the main screen");
    assert!(main.text.starts_with("main 1\nmain 2\n$ edit"), "{main:?}");

    // Opened while the program is on the alternate screen: the main one goes under it.
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let first = shown.screens[0].2.clone();
    // The main screen, then the cursor it saved (after "$ edit"), then the alternate screen.
    assert!(
        first.starts_with("main 1") && first.contains("\x1b[0m\x1b[3;7H\x1b[?1049h"),
        "{first:?}"
    );

    // The program leaves the alternate screen: the main screen is back, and it goes on from
    // its cursor, in the view as in the agent's terminal.
    backend
        .write(view, Input::Text { data: "q\r".into() })
        .unwrap();
    // All of it: rlxd may stream the program's last write in more than one piece.
    shown.until(&rx, LIMIT, |s| s.output.ends_with("done\r\n$ "));
    printed(&rlxd, &pty, "done");
    let replay = rlxd.replay(&view_bytes(&shown), 40, 8);
    shows_the_same(&rlxd, &replay, &pty);
    let drawn = rlxd.screen_with_modes(&replay, false);
    assert!(!drawn.alternate);
    assert!(
        drawn.text.starts_with("main 1\nmain 2\n$ edit done\n$\n"),
        "{:?}",
        drawn.text
    );
    assert_eq!((drawn.cursor.x, drawn.cursor.y), (2, 3));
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

/// How many numbered lines the resize tests' PTY prints.
const LINES: u32 = 400;

/// A PTY that prints `line 1` to `line LINES`, one every few ms (so a resize lands while it
/// prints), then `done`, and waits.
fn numbered_lines() -> String {
    format!(
        "i=0; while [ $i -lt {LINES} ]; do i=$((i+1)); echo \"line $i\"; sleep 0.005; done; \
         echo done; exec sleep 600"
    )
}

/// `text` without its escape sequences (CSI, and ESC with one more character).
fn plain(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        if chars.next_if_eq(&'[').is_some() {
            // Parameters and intermediates, up to the final byte.
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        } else {
            chars.next();
        }
    }
    out
}

/// The numbers of the `line N` rows in `text`, in order.
fn numbers(text: &str) -> Vec<u32> {
    plain(text)
        .lines()
        .filter_map(|l| l.trim().strip_prefix("line ")?.parse().ok())
        .collect()
}

/// Whether the view has settled at `cols` x `rows` after the PTY's size changed: its last
/// screen is at that size and has the PTY's history from its first line (the refetch drew it,
/// or a resync), and the program's `done` has been shown.
fn settled(s: &Shown, cols: u16, rows: u16) -> bool {
    s.screens.last().is_some_and(|(c, r, data)| {
        (*c, *r) == (cols, rows)
            && numbers(data).first() == Some(&1)
            && (data.contains("done") || s.output.contains("done"))
    })
}

/// Opens a view of a fresh [`numbered_lines`] PTY once it has printed past a screen (so it has
/// history), before it is done.
fn view_of_numbered_lines(
    rlxd: &TestRlxd,
    backend: &RlxdBackend,
) -> (
    PtyTarget,
    crate::terminal::backend::ViewId,
    std::sync::mpsc::Receiver<ViewEvent>,
    Shown,
) {
    let pty = rlxd.spawn(&numbered_lines());
    eventually(LIMIT, "the pty printed past a screen", || {
        numbers(&rlxd.screen(&pty).text)
            .last()
            .is_some_and(|n| *n >= 40)
    });
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    let first = numbers(&shown.screens[0].2);
    assert_eq!(first.first(), Some(&1), "the first screen has the history");
    assert!(
        !shown.screens[0].2.contains("done"),
        "the program is still printing when the view opens"
    );
    (pty, view, rx, shown)
}

/// The view, settled at `cols` x `rows`, shows every line once: a fresh terminal of that size
/// written what it was sent ([`TestRlxd::replay`]) holds `line 1` to `line LINES` in order,
/// none twice and none lost, in its history and on its screen, and shows what the agent's
/// terminal shows.
fn every_line_once(rlxd: &TestRlxd, shown: &Shown, pty: &PtyTarget, cols: u16, rows: u16) {
    let replay = rlxd.replay(&view_bytes(shown), cols, rows);
    eventually(LIMIT, "the replay printed", || {
        rlxd.screen(&replay).text.contains("done")
    });
    let all = rlxd.screen_with_history(&replay);
    assert_eq!((all.cols, all.rows), (cols, rows));
    assert_eq!(
        numbers(&all.text),
        (1..=LINES).collect::<Vec<_>>(),
        "every line once, in order: {:?}",
        all.text
    );
    shows_the_same(rlxd, &replay, pty);
}

/// The size changed while the program was still printing: it hasn't said `done`.
fn still_printing(rlxd: &TestRlxd, pty: &PtyTarget) {
    let now = rlxd.screen(pty).text;
    assert!(
        !now.contains("done"),
        "the size changed after the output: {now:?}"
    );
}

/// The screens a view was sent that carry the PTY's history from its first line.
fn with_history(shown: &Shown) -> usize {
    shown
        .screens
        .iter()
        .filter(|(_, _, data)| numbers(data).first() == Some(&1))
        .count()
}

#[test]
fn another_client_s_resize_is_followed_and_the_view_keeps_its_history_and_every_line_once() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let backend = rlxd.backend();
    let (pty, view, rx, mut shown) = view_of_numbered_lines(&rlxd, &backend);
    // A second client (rlx's TUI, or `rlxd attach`) resizes the PTY while it prints.
    rlxd.call(
        "pty.resize",
        serde_json::json!({"pty_id": pty.pty_id.as_str(), "cols": 100, "rows": 30}),
    );
    still_printing(&rlxd, &pty);
    shown.until(&rx, 2 * LIMIT, |s| settled(s, 100, 30));
    assert!(shown.ended.is_none());
    // rlxd's snapshot of the new size was drawn first, without history.
    assert!(
        shown
            .screens
            .iter()
            .any(|(c, r, d)| (*c, *r) == (100, 30) && numbers(d).first() != Some(&1)),
        "no snapshot of the new size: {:?}",
        shown.screens.iter().map(|s| (s.0, s.1)).collect::<Vec<_>>()
    );
    every_line_once(&rlxd, &shown, &pty, 100, 30);
    backend.close(view);
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
}

#[test]
fn a_drag_of_ten_sizes_in_under_a_second_ends_at_the_last_with_the_history() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let backend = rlxd.backend();
    let (pty, view, rx, mut shown) = view_of_numbered_lines(&rlxd, &backend);
    let before = with_history(&shown);
    // rlx's TUI, its window's edge dragged: it claims each size on its own connection, one
    // every 60 ms from the start (a schedule, so a slow reply shortens the next wait rather
    // than stretching the drag).
    let mut tui = rlxd.cli();
    let start = Instant::now();
    for i in 1..=10u16 {
        let at = start + Duration::from_millis(60) * u32::from(i - 1);
        std::thread::sleep(at.saturating_duration_since(Instant::now()));
        let params =
            serde_json::json!({"pty_id": pty.pty_id.as_str(), "cols": 80 + i, "rows": 24 + i});
        let reply = tui
            .request("pty.claim_size", params.as_object().cloned().unwrap())
            .unwrap();
        assert!(reply.is_ok(), "{}", reply.line);
    }
    assert!(start.elapsed() < Duration::from_secs(1), "a drag under 1 s");
    still_printing(&rlxd, &pty);
    shown.until(&rx, 2 * LIMIT, |s| settled(s, 90, 34));
    assert!(shown.ended.is_none());
    // Redrawn with history once after the drag (twice at most, on a machine slow enough to
    // pause the drag for longer than the quiet time), never once per size.
    let refetched = with_history(&shown) - before;
    assert!(
        (1..=2).contains(&refetched),
        "{refetched} redraws with history"
    );
    every_line_once(&rlxd, &shown, &pty, 90, 34);
    drop(tui);
    backend.close(view);
}

#[test]
fn fit_is_followed_and_the_view_keeps_its_history_and_every_line_once() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let backend = rlxd.backend();
    let (pty, view, rx, mut shown) = view_of_numbered_lines(&rlxd, &backend);
    // ⋯ → Fit, while it prints: the PTY is sized, and the view redrawn with its history.
    backend.resize(view, 100, 30).unwrap();
    still_printing(&rlxd, &pty);
    let listed = rlxd.list();
    assert_eq!((listed[0].cols, listed[0].rows), (100, 30));
    shown.until(&rx, 2 * LIMIT, |s| settled(s, 100, 30));
    assert!(shown.ended.is_none());
    every_line_once(&rlxd, &shown, &pty, 100, 30);
    backend.close(view);
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
}

#[test]
fn a_pty_killed_right_at_the_start_ends_the_view() {
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(&numbered_lines());
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    rlxd.kill(&pty);
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| s.ended.is_some());
    assert!(!shown.screens.is_empty());
    let reason = shown.ended.clone().unwrap();
    assert!(
        reason.starts_with("The agent's program ended")
            || reason.starts_with("The agent's terminal is gone"),
        "{reason}"
    );
    // Nothing is held, and nothing comes after the end.
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    assert!(!backend.connected());
    std::thread::sleep(Duration::from_millis(500));
    assert!(rx.try_recv().is_err());
    backend.close(view);
}

#[test]
fn a_pty_killed_while_its_view_is_far_behind_ends_the_view() {
    let script = "stty -echo; printf ready; read line; head -c 5000000 /dev/zero | tr '\\0' x; \
        echo; exec sleep 600";
    let Some(rlxd) = TestRlxd::start() else {
        return;
    };
    let pty = rlxd.spawn(script);
    printed(&rlxd, &pty, "ready");
    let backend = rlxd.backend();
    let (sink, rx) = recorder();
    let view = backend.open(&pty, sink).unwrap();
    let mut shown = Shown::default();
    shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
    backend
        .write(
            view,
            Input::Text {
                data: "go\r".into(),
            },
        )
        .unwrap();
    // Nothing is acknowledged: the view falls behind, and is sent nothing more.
    let mut sent = 0;
    let start = Instant::now();
    while sent <= HIGH_WATER - (1 << 20) {
        assert!(start.elapsed() < 3 * LIMIT, "only {sent} units came");
        if let Ok(ViewEvent::Output { data }) = rx.recv_timeout(Duration::from_secs(1)) {
            sent += data.encode_utf16().count();
        }
    }
    rlxd.kill(&pty);
    let mut shown = Shown::default();
    shown.until(&rx, 3 * LIMIT, |s| s.ended.is_some());
    let reason = shown.ended.clone().unwrap();
    assert!(
        reason.starts_with("The agent's program ended")
            || reason.starts_with("The agent's terminal is gone"),
        "{reason}"
    );
    eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    assert!(!backend.connected());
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
