//! The follower against stand-in rlx scripts in a temp dir (never the real rlx, home or
//! server): framing, the start batch, changes, removals, the fallback and the backoff, the start
//! limit and the caps, and that ending it leaves no child. Every test without `cfg(unix)` runs
//! on Windows too, with a `.cmd` stand-in.

use super::*;
use crate::rlx::FleetLine;
use crate::terminal::backend::Status;
use crate::terminal::fleet::Ptys;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, channel};

/// Long enough for a loaded machine.
const WAIT: Duration = Duration::from_secs(15);

/// A stand-in rlx in a temp dir of its own (removed when dropped): it appends its argv to
/// `calls`, then runs `body`.
struct StandIn {
    dir: PathBuf,
    bin: PathBuf,
}

static NEXT: AtomicUsize = AtomicUsize::new(0);

impl StandIn {
    /// `unix` is sh; `windows` is cmd (`{dir}` is the stand-in's folder in both).
    fn new(unix: &str, windows: &str) -> Self {
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let dir =
            std::env::temp_dir().join(format!("rlxapp-follow-test-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.display().to_string();
        #[cfg(unix)]
        let bin = {
            let bin = dir.join("rlx");
            let body = unix.replace("{dir}", &d);
            let script = format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{d}/calls\"\n{body}\n");
            std::fs::write(&bin, script).unwrap();
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
            let _ = windows;
            bin
        };
        #[cfg(windows)]
        let bin = {
            let bin = dir.join("rlx.cmd");
            let body = windows.replace("{dir}", &d);
            let script = format!("@echo off\r\necho %*>> \"{d}\\calls\"\r\n{body}\r\n");
            std::fs::write(&bin, script).unwrap();
            let _ = unix;
            bin
        };
        Self { dir, bin }
    }

    fn write(&self, name: &str, text: &str) {
        let tmp = self.dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, text).unwrap();
        std::fs::rename(tmp, self.dir.join(name)).unwrap();
    }

    fn calls(&self) -> usize {
        std::fs::read_to_string(self.dir.join("calls"))
            .unwrap_or_default()
            .lines()
            .count()
    }

    fn command(&self) -> Command {
        Command::new(&self.bin)
    }
}

impl Drop for StandIn {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Prints `batch.ndjson`, then waits until it is ended, or until its parent (the test) is
/// gone, as rlx does: a short sleep outlives a killed sh by 0.2 s at most, cmd's short pings
/// a killed cmd by a second.
const STREAM_UNIX: &str =
    r#"cat "{dir}/batch.ndjson"; while kill -0 $PPID 2>/dev/null; do sleep 0.2; done"#;
const STREAM_WINDOWS: &str =
    "type \"{dir}\\batch.ndjson\"\r\n:wait\r\nping -n 2 127.0.0.1 > nul\r\ngoto wait";

/// rlx 0.10.x: no `--every-project`, a usage error.
const OLD_UNIX: &str = r#"echo "Error: No such option: --every-project" >&2; exit 2"#;
const OLD_WINDOWS: &str = "echo Error: No such option: --every-project 1>&2\r\nexit /b 2";

/// A start that fails for now (the store busy, say): exit 1 before any line.
const FLAKY_UNIX: &str = r#"echo "Error: the store is busy" >&2; exit 1"#;
const FLAKY_WINDOWS: &str = "echo Error: the store is busy 1>&2\r\nexit /b 1";

/// Builds lines as the core would with no panes: enough to see what the stream said.
fn plain() -> Build {
    Box::new(|lines, skipped| FollowEvent::Lines {
        status: Status::Ready,
        server: false,
        problem: None,
        lines: lines
            .into_iter()
            .map(|line| match line {
                Line::Project(s) => FleetLine::Project {
                    project: listing::project(&s.entry, Some(&s.read), &[], &Ptys::Unknown),
                },
                Line::Removed { id } => FleetLine::Removed { id },
                Line::Synced { projects } => FleetLine::Synced { projects },
            })
            .collect(),
        skipped,
    })
}

fn sink() -> (Sender, Receiver<FollowEvent>) {
    let (tx, rx) = channel();
    (
        Arc::new(move |event| {
            let _ = tx.send(event);
        }),
        rx,
    )
}

/// One project's snapshot line, as `fleet ls --all <id>` prints it (rlx fdd9fbcee's shape).
fn snapshot(id: &str, codename: &str, states: &[&str]) -> String {
    let agents: Vec<serde_json::Value> = states
        .iter()
        .enumerate()
        .map(|(i, state)| {
            serde_json::json!({
                "agent": {"id": format!("{id}-a{i}"), "label": format!("agent-{i}"),
                          "role": "coder", "pane_id": format!("%{i}"), "tmux_socket": "asq",
                          "pty_id": null, "ended_at": null, "created_at": "2026-12-01T10:00:00Z"},
                "state": state, "detail": null, "session": null, "host": "tmux",
                "tmux_session": format!("asq-{codename}"), "socket_at": null, "held": null
            })
        })
        .collect();
    serde_json::json!({
        "project": {"id": id, "root": format!("/work/{codename}"), "linked_repos": [],
                    "codename": codename, "onboarded_at": "2026-12-01T10:00:00Z",
                    "group_id": null, "position": null, "pinned_at": null, "nickname": null},
        "name": codename, "codename": codename, "tmux_session": format!("asq-{codename}"),
        "agents": agents
    })
    .to_string()
}

fn synced(n: usize) -> String {
    format!(r#"{{"synced": true, "projects": {n}}}"#)
}

fn removed(id: &str) -> String {
    format!(r#"{{"project": {{"id": "{id}"}}, "codename": "gone", "removed": true}}"#)
}

fn lines_of(event: &FollowEvent) -> Vec<String> {
    let FollowEvent::Lines { lines, .. } = event else {
        panic!("not lines: {event:?}");
    };
    lines
        .iter()
        .map(|line| match line {
            FleetLine::Project { project } => format!(
                "{}:{}",
                project.id,
                project
                    .agents
                    .iter()
                    .map(|a| a.state.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            FleetLine::Removed { id } => format!("removed:{id}"),
            FleetLine::Synced { projects } => format!("synced:{projects}"),
        })
        .collect()
}

/// Whether the process `pid` (this test's own child) is still there.
fn alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        let out = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .expect("tasklist runs");
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }
}

fn gone_within(pid: u32, limit: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < limit {
        if !alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    !alive(pid)
}

// ---- framing and parsing --------------------------------------------------------------------

#[test]
fn lines_are_framed_across_reads_with_crlf_and_empty_lines_dropped() {
    let mut s = Splitter::new(64);
    assert_eq!(s.push(b"{\"a\":").unwrap(), Vec::<Vec<u8>>::new());
    assert_eq!(s.push(b"1}\r\n\n{\"b\"").unwrap(), [b"{\"a\":1}".to_vec()]);
    assert_eq!(
        s.push(b":2}\n{\"c\":3}\r\n").unwrap(),
        [b"{\"b\":2}".to_vec(), b"{\"c\":3}".to_vec()]
    );
    // A \r split from its \n is still one line ending.
    assert_eq!(s.push(b"{\"d\":4}\r").unwrap(), Vec::<Vec<u8>>::new());
    assert_eq!(s.push(b"\n").unwrap(), [b"{\"d\":4}".to_vec()]);
}

#[test]
fn a_line_over_the_cap_is_refused_whole_or_in_pieces() {
    let mut s = Splitter::new(8);
    assert_eq!(s.push(b"12345678\n").unwrap(), [b"12345678".to_vec()]);
    assert_eq!(s.push(b"12345678\r\n").unwrap(), [b"12345678".to_vec()]);
    assert_eq!(s.push(b"123456789\n"), Err(OverCap));
    let mut s = Splitter::new(8);
    assert_eq!(s.push(b"12345678\r").unwrap(), Vec::<Vec<u8>>::new());
    assert_eq!(
        s.push(b"\n").unwrap(),
        [b"12345678".to_vec()],
        "its \r is no content"
    );
    assert_eq!(s.push(b"12345").unwrap(), Vec::<Vec<u8>>::new());
    assert_eq!(
        s.push(b"6789"),
        Err(OverCap),
        "no newline yet, already over"
    );
}

#[test]
fn each_line_is_a_snapshot_removed_or_synced_and_anything_else_is_none() {
    let Some(Line::Project(s)) = parse(snapshot("prj_a", "amber", &["working"]).as_bytes()) else {
        panic!("a snapshot")
    };
    assert_eq!(s.entry.id, "prj_a");
    assert_eq!(s.entry.codename.as_deref(), Some("amber"));
    assert_eq!(s.entry.display_name(), "amber");
    assert!(s.entry.onboarded_at.is_some());
    assert_eq!(s.read.listing.agents.len(), 1);
    assert!(matches!(
        parse(removed("prj_a").as_bytes()),
        Some(Line::Removed { id }) if id == "prj_a"
    ));
    assert!(matches!(
        parse(synced(3).as_bytes()),
        Some(Line::Synced { projects: 3 })
    ));
    for junk in [
        &b"not json"[..],
        b"[1, 2]",
        br#"{"error": "store_locked", "hint": "try again"}"#,
        br#"{"project": {"id": ""}, "agents": []}"#,
        br#"{"project": {"id": "prj_a"}, "agents": "no"}"#,
    ] {
        assert!(parse(junk).is_none(), "{}", String::from_utf8_lossy(junk));
    }
}

#[test]
fn the_backoff_is_2_5_15_then_60_seconds() {
    let secs: Vec<u64> = (1..=6).map(|n| backoff(n).as_secs()).collect();
    assert_eq!(secs, [2, 5, 15, 60, 60, 60]);
}

// ---- the stream, through a stand-in ----------------------------------------------------------

#[cfg(unix)]
#[test]
fn the_start_batch_comes_whole_with_synced_then_each_change_and_removal() {
    let rlx = StandIn::new(
        r#"cat "{dir}/batch.ndjson"
n=0
while kill -0 $PPID 2>/dev/null; do
  if [ -f "{dir}/more-$n" ]; then cat "{dir}/more-$n"; n=$((n+1)); fi
  sleep 0.05
done"#,
        "",
    );
    // The start batch arrives in pieces, with CRLF and a line that is no JSON.
    let a = snapshot("prj_a", "amber", &["working", "waiting"]);
    let b = snapshot("prj_b", "birch", &["limited"]);
    rlx.write(
        "batch.ndjson",
        &format!("{a}\r\nnot json\n{b}\n{}\n", synced(2)),
    );
    let follow = Follow::default();
    let (send, rx) = sink();
    let started = follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    assert_eq!(started, FollowStart::Following);
    let first = rx.recv_timeout(WAIT).expect("the start batch");
    assert_eq!(
        lines_of(&first),
        ["prj_a:working,waiting", "prj_b:limited", "synced:2"]
    );
    let FollowEvent::Lines { skipped, .. } = first else {
        unreachable!()
    };
    assert_eq!(
        skipped, 1,
        "the line that is no JSON is skipped and counted"
    );
    // A change in one project: a line for that one only.
    let a2 = snapshot("prj_a", "amber", &["working", "attention"]);
    rlx.write("more-0", &format!("{a2}\n"));
    assert_eq!(
        lines_of(&rx.recv_timeout(WAIT).unwrap()),
        ["prj_a:working,attention"]
    );
    // A line split across two writes.
    let gone = removed("prj_b");
    let (head, tail) = gone.split_at(10);
    rlx.write("more-1", head);
    rlx.write("more-2", &format!("{tail}\n"));
    assert_eq!(lines_of(&rx.recv_timeout(WAIT).unwrap()), ["removed:prj_b"]);
    assert_eq!(rlx.calls(), 1, "one rlx start for the whole stream");
    let pid = follow.pid().unwrap();
    assert!(follow.stop());
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert!(
        rx.recv_timeout(Duration::from_millis(300)).is_err(),
        "an end the app asked for sends nothing"
    );
}

#[test]
fn stopping_ends_the_child_within_3_seconds() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    let (send, rx) = sink();
    let started = follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    assert_eq!(started, FollowStart::Following);
    assert_eq!(lines_of(&rx.recv_timeout(WAIT).unwrap()), ["synced:0"]);
    let pid = follow.pid().expect("a child");
    assert!(alive(pid));
    assert!(follow.stop(), "one was running");
    assert!(
        gone_within(pid, Duration::from_secs(3)),
        "the follower's pid {pid} is gone"
    );
    assert_eq!(follow.pid(), None);
    assert!(!follow.stop(), "nothing left to stop");
}

#[test]
fn the_window_pausing_it_ends_the_child_and_says_so() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    rx.recv_timeout(WAIT).expect("the start batch");
    let pid = follow.pid().unwrap();
    follow.pause();
    assert!(gone_within(pid, Duration::from_secs(3)));
    let ended = rx.recv_timeout(WAIT).expect("the UI is told");
    assert!(
        matches!(
            ended,
            FollowEvent::Ended {
                why: EndWhy::Window,
                worked: true,
                unsupported: false,
                retry_ms: None,
                ..
            }
        ),
        "{ended:?}"
    );
    // No death: following again starts at once.
    let (send, _rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Following
    );
    follow.stop();
}

#[test]
fn a_second_follow_ends_the_first_before_it_starts() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    let (send, first_rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    first_rx.recv_timeout(WAIT).expect("the first's batch");
    let first = follow.pid().unwrap();
    let (send, second_rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    // Ended and reaped before the second started: gone at once, not eventually.
    assert!(!alive(first), "the first follower is gone");
    let second = follow.pid().unwrap();
    assert_ne!(first, second);
    second_rx.recv_timeout(WAIT).expect("the second's batch");
    assert!(
        first_rx.recv_timeout(Duration::from_millis(300)).is_err(),
        "the first sends nothing more"
    );
    assert_eq!(rlx.calls(), 2);
    follow.stop();
    assert!(gone_within(second, Duration::from_secs(3)));
}

#[test]
fn exit_2_before_any_line_is_unsupported_for_that_rlx_until_the_user_asks() {
    let rlx = StandIn::new(OLD_UNIX, OLD_WINDOWS);
    let follow = Follow::default();
    let (send, rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Following
    );
    let ended = rx.recv_timeout(WAIT).expect("it ends");
    let FollowEvent::Ended {
        why,
        worked,
        unsupported,
        code,
        retry_ms,
        detail,
    } = ended
    else {
        panic!("{ended:?}")
    };
    assert_eq!((why, worked, unsupported), (EndWhy::Exited, false, true));
    assert_eq!(code, Some(2));
    assert_eq!(retry_ms, None);
    assert!(
        detail.is_some_and(|d| d.contains("--every-project")),
        "stderr is kept"
    );
    // The same rlx again: answered at once, with no process.
    let (send, _rx) = sink();
    assert!(matches!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Unsupported { .. }
    ));
    assert_eq!(rlx.calls(), 1);
    // Another rlx path is tried.
    let other = StandIn::new(OLD_UNIX, OLD_WINDOWS);
    let (send, rx) = sink();
    assert_eq!(
        follow.start(&other.bin, other.command(), false, plain(), send),
        FollowStart::Following
    );
    rx.recv_timeout(WAIT).expect("it ends too");
    assert_eq!(other.calls(), 1);
    // The user asks (Refresh): tried again.
    let (send, rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, rlx.command(), true, plain(), send),
        FollowStart::Following
    );
    rx.recv_timeout(WAIT).expect("it ends again");
    assert_eq!(rlx.calls(), 2);
}

#[test]
fn another_exit_before_any_line_is_backed_off_like_a_death_never_unsupported() {
    let rlx = StandIn::new(FLAKY_UNIX, FLAKY_WINDOWS);
    let follow = Follow::default();
    let mut waits = Vec::new();
    for round in 0..3 {
        if round > 0 {
            // Before its time: a wait and no process; never "unsupported".
            let (send, _rx) = sink();
            let early = follow.start(&rlx.bin, rlx.command(), false, plain(), send);
            assert!(matches!(early, FollowStart::Wait { .. }), "{early:?}");
            assert_eq!(rlx.calls(), round);
            lock(&follow.slot).due = None;
        }
        let (send, rx) = sink();
        assert_eq!(
            follow.start(&rlx.bin, rlx.command(), false, plain(), send),
            FollowStart::Following,
            "the same rlx is tried again once the backoff is up"
        );
        let ended = rx.recv_timeout(WAIT).expect("it ends");
        let FollowEvent::Ended {
            why,
            worked,
            unsupported,
            code,
            retry_ms,
            detail,
        } = ended
        else {
            panic!("{ended:?}")
        };
        assert_eq!(
            (why, worked, unsupported, code),
            (EndWhy::Exited, false, false, Some(1))
        );
        assert!(detail.is_some_and(|d| d.contains("store is busy")));
        waits.push(retry_ms.expect("a retry"));
    }
    assert_eq!(waits, [2_000, 5_000, 15_000]);
    assert_eq!(rlx.calls(), 3);
}

#[cfg(unix)]
#[test]
fn an_end_by_a_signal_or_the_cap_before_any_line_is_backed_off_too() {
    for body in [
        "kill -9 $$".to_owned(),
        format!(
            "head -c {} /dev/zero | tr '\\0' 'x'; while kill -0 $PPID 2>/dev/null; do sleep 0.2; done",
            LINE_CAP + 10
        ),
    ] {
        let rlx = StandIn::new(&body, "");
        let follow = Follow::default();
        let (send, rx) = sink();
        follow.start(&rlx.bin, rlx.command(), false, plain(), send);
        let ended = rx.recv_timeout(WAIT).expect("it ends");
        assert!(
            matches!(
                ended,
                FollowEvent::Ended {
                    worked: false,
                    unsupported: false,
                    code: None,
                    retry_ms: Some(2_000),
                    ..
                }
            ),
            "{body}: {ended:?}"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_death_after_lines_falls_back_and_backs_off_2_5_15_then_60_seconds() {
    // Prints its batch, then dies, every time.
    let rlx = StandIn::new(r#"cat "{dir}/batch.ndjson"; sleep 0.2; exit 1"#, "");
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    let mut waits = Vec::new();
    for round in 0..5 {
        if round > 0 {
            let (send, _rx) = sink();
            // Before its time: no process, a wait.
            let early = follow.start(&rlx.bin, rlx.command(), false, plain(), send);
            assert!(
                matches!(early, FollowStart::Wait { ms } if ms <= waits[round - 1]),
                "{early:?}"
            );
            assert_eq!(rlx.calls(), round);
            lock(&follow.slot).due = None;
        }
        let (send, rx) = sink();
        let started = follow.start(&rlx.bin, rlx.command(), false, plain(), send);
        assert_eq!(started, FollowStart::Following);
        rx.recv_timeout(WAIT).expect("the batch");
        let ended = rx.recv_timeout(WAIT).expect("the death");
        let FollowEvent::Ended {
            why,
            worked,
            unsupported,
            code,
            retry_ms,
            ..
        } = ended
        else {
            panic!("{ended:?}")
        };
        assert_eq!(
            (why, worked, unsupported, code),
            (EndWhy::Exited, true, false, Some(1))
        );
        waits.push(retry_ms.expect("a retry"));
    }
    assert_eq!(waits, [2_000, 5_000, 15_000, 60_000, 60_000]);
    // A retry that fails before any line, not with a usage error, is one more death.
    let early = StandIn::new("exit 1", "");
    lock(&follow.slot).due = None;
    let (send, rx) = sink();
    follow.start(&early.bin, early.command(), false, plain(), send);
    let ended = rx.recv_timeout(WAIT).unwrap();
    assert!(
        matches!(
            ended,
            FollowEvent::Ended {
                unsupported: false,
                retry_ms: Some(60_000),
                ..
            }
        ),
        "{ended:?}"
    );
    // The user asking starts the backoff over.
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), true, plain(), send);
    rx.recv_timeout(WAIT).expect("the batch");
    assert!(matches!(
        rx.recv_timeout(WAIT).unwrap(),
        FollowEvent::Ended {
            retry_ms: Some(2_000),
            ..
        }
    ));
}

#[cfg(unix)]
#[test]
fn a_line_over_the_cap_ends_the_child_and_falls_back() {
    let rlx = StandIn::new(
        &format!(
            r#"cat "{{dir}}/batch.ndjson"; head -c {} /dev/zero | tr '\0' 'x'
while kill -0 $PPID 2>/dev/null; do sleep 0.2; done"#,
            LINE_CAP + 10
        ),
        "",
    );
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    rx.recv_timeout(WAIT).expect("the batch");
    let pid = follow.pid().unwrap();
    let ended = rx.recv_timeout(WAIT).expect("ended at the cap");
    assert!(
        matches!(
            ended,
            FollowEvent::Ended {
                why: EndWhy::Cap,
                worked: true,
                unsupported: false,
                retry_ms: Some(2_000),
                ..
            }
        ),
        "{ended:?}"
    );
    assert!(gone_within(pid, Duration::from_secs(3)));
}

#[test]
fn no_synced_within_the_start_limit_ends_the_child_as_a_death() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    // One snapshot, then nothing more (a wedged tmux server, a locked store).
    rlx.write(
        "batch.ndjson",
        &format!("{}\n", snapshot("prj_a", "alpha", &["working"])),
    );
    let limit = Duration::from_millis(800);
    let follow = Follow::with_limits(limit, BATCH_CAP);
    let (send, rx) = sink();
    let asked = Instant::now();
    assert_eq!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Following
    );
    let pid = follow.pid().expect("a child");
    // The held snapshot never comes alone: the first event is the end.
    let ended = rx.recv_timeout(WAIT).expect("it ends");
    let took = asked.elapsed();
    assert!(
        matches!(
            ended,
            FollowEvent::Ended {
                why: EndWhy::Stalled,
                worked: true,
                unsupported: false,
                code: None,
                retry_ms: Some(2_000),
                ..
            }
        ),
        "{ended:?}"
    );
    assert!(
        took >= limit && took < limit + Duration::from_secs(5),
        "ended after {took:?}, its limit {limit:?}"
    );
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert_eq!(follow.pid(), None);
    // A death: before its backoff, a start waits.
    let (send, _rx) = sink();
    assert!(matches!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Wait { .. }
    ));
    // A stream that syncs in time is left alone past the limit.
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    lock(&follow.slot).due = None;
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    assert_eq!(lines_of(&rx.recv_timeout(WAIT).unwrap()), ["synced:0"]);
    let pid = follow.pid().expect("a child");
    assert!(
        rx.recv_timeout(limit * 2).is_err(),
        "no end for a synced stream"
    );
    assert!(alive(pid));
    assert!(follow.stop());
    assert!(gone_within(pid, Duration::from_secs(3)));
}

#[test]
fn a_spawn_that_fails_is_a_death_never_unsupported() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    rlx.write("batch.ndjson", &format!("{}\n", synced(0)));
    let follow = Follow::default();
    // The same rlx path, but nothing that runs (a folder): the spawn fails on every OS.
    let broken = || Command::new(&rlx.dir);
    let (send, rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, broken(), false, plain(), send),
        FollowStart::Wait { ms: 2_000 }
    );
    assert_eq!(follow.pid(), None);
    assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    lock(&follow.slot).due = None;
    let (send, _rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, broken(), false, plain(), send),
        FollowStart::Wait { ms: 5_000 }
    );
    // It runs again: once due, the same rlx follows.
    lock(&follow.slot).due = None;
    let (send, rx) = sink();
    assert_eq!(
        follow.start(&rlx.bin, rlx.command(), false, plain(), send),
        FollowStart::Following
    );
    assert_eq!(lines_of(&rx.recv_timeout(WAIT).unwrap()), ["synced:0"]);
    assert!(follow.stop());
}

#[test]
fn a_start_batch_over_its_cap_ends_the_child_and_falls_back() {
    let rlx = StandIn::new(STREAM_UNIX, STREAM_WINDOWS);
    // Snapshots and no `synced`, past a 2 KB cap.
    let batch: String = (0..20)
        .map(|i| {
            format!(
                "{}\n",
                snapshot(&format!("prj_{i}"), &format!("p{i}"), &["working"])
            )
        })
        .collect();
    rlx.write("batch.ndjson", &batch);
    let follow = Follow::with_limits(WAIT * 4, 2_000);
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    let ended = rx.recv_timeout(WAIT).expect("ended at the cap");
    assert!(
        matches!(
            ended,
            FollowEvent::Ended {
                why: EndWhy::Cap,
                worked: true,
                unsupported: false,
                retry_ms: Some(2_000),
                ..
            }
        ),
        "{ended:?}"
    );
    assert_eq!(follow.pid(), None);
}

#[cfg(unix)]
#[test]
fn a_stop_while_the_reader_reaps_a_lingering_child_is_not_kept_waiting() {
    // It closes its stdout and stays: the reader reaps it for up to REAP_LIMIT.
    let rlx = StandIn::new(
        "exec 1>&-; while kill -0 $PPID 2>/dev/null; do sleep 0.2; done",
        "",
    );
    let follow = Follow::default();
    let (send, rx) = sink();
    follow.start(&rlx.bin, rlx.command(), false, plain(), send);
    let pid = follow.pid().expect("a child");
    // The reader sees the end and starts reaping.
    std::thread::sleep(Duration::from_millis(300));
    let asked = Instant::now();
    assert!(follow.stop());
    let took = asked.elapsed();
    assert!(took < Duration::from_secs(1), "stop waited {took:?}");
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert!(
        rx.recv_timeout(Duration::from_millis(500)).is_err(),
        "an end the UI asked for says nothing"
    );
}
