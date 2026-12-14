//! The fleet live: ONE long-lived `rlx --json fleet ls --all --every-project --follow` child
//! (rlx 0.11.0, rlx fdd9fbcee), owned here. docs/architecture.md "Fleet shell" has the whole
//! picture; src/fleet/source.ts `FollowFleetSource` is the UI's side.
//!
//! - **What it prints.** NDJSON: a snapshot per sidebar project (exactly what `rlx --json fleet
//!   ls --all <id>` prints), then `{"synced": true, "projects": N}` once; after that a line only
//!   when a project's app-visible facts change, or it is added (a snapshot) or gone
//!   (`{"project": {"id"}, "codename", "removed": true}`). Bare `--json`: the objects a read
//!   decodes. A line that isn't one of the three is skipped and counted, never fatal.
//! - **One at a time.** [`Follow::start`] ends any follower it has (kill, then reap) before it
//!   starts the next, under one lock: never two fleet-list children from this path.
//! - **Lifetime.** The child runs while the window shows: the UI ends it when the window hides,
//!   the core when the window is closed to hidden or minimised ([`Follow::pause`], which tells
//!   the UI), and at exit. Ending it kills the app's own [`Child`] and waits for it; nothing is
//!   found by name. rlx also ends by itself when its parent goes, on every OS (rlx fdd9fbcee).
//! - **Fallback.** Exit 2 before any line ([`USAGE`]: rlx 0.10.x refuses `--every-project` as a
//!   usage error) makes that rlx [`FollowStart::Unsupported`] for the app's run (the rlx path is
//!   fixed per run): the UI reads as it did before, and follow is asked again only when the user
//!   asks (`retry`). Any other end is a death: before the first line (another exit, a signal,
//!   a spawn that failed: a start that failed for now), no `synced` within the start limit
//!   ([`EndWhy::Stalled`], a read's own limit), over a cap, or after lines. The UI reads at once,
//!   and following may start again after [`backoff`] (2 s, 5 s, 15 s, then 60 s).
//! - **Read-only.** It starts nothing (no tmux, rlxd or rlx service) and writes nothing; rlx's
//!   follower is read-only, as `fleet ls` is.

use super::listing::{self, ProjectEntry};
use serde::{Deserialize, Serialize};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The follow stream's argv (after the rlx path).
pub const FOLLOW_ARGS: [&str; 6] = [
    "--json",
    "fleet",
    "ls",
    "--all",
    "--every-project",
    "--follow",
];

/// rlx's exit code for a usage error: before any line, this rlx has no `--follow`.
pub const USAGE: i32 = 2;

/// The longest line read: over it the child is ended and the UI falls back.
pub const LINE_CAP: usize = 4 * 1024 * 1024;

/// The most the start batch holds until its `synced` (its lines' bytes): over it the child is
/// ended, as over [`LINE_CAP`].
pub const BATCH_CAP: usize = 64 * 1024 * 1024;

/// How much of the child's stderr is kept (the rest is read and dropped, so it never blocks).
const STDERR_CAP: usize = 8 * 1024;

/// A stream that lived this long after its `synced` line starts the backoff over when it dies.
const STABLE: Duration = Duration::from_secs(60);

/// How long a child that closed its stdout gets to exit before it is killed.
const REAP_LIMIT: Duration = Duration::from_secs(3);

/// How long to wait before following again after the `deaths`-th death in a row.
#[must_use]
pub fn backoff(deaths: u32) -> Duration {
    Duration::from_secs(match deaths {
        0 | 1 => 2,
        2 => 5,
        3 => 15,
        _ => 60,
    })
}

/// What [`Follow::start`] did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum FollowStart {
    /// A child runs: its lines come as events.
    Following,
    /// No follow here (an rlx without it, no rlx, a private server): read instead.
    Unsupported { reason: String },
    /// The stream died lately, or this start failed (its spawn): follow again after `ms`.
    Wait { ms: u64 },
}

/// Why a stream ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EndWhy {
    /// The child exited by itself (or closed its stdout).
    Exited,
    /// A line ran over [`LINE_CAP`], or the start batch over [`BATCH_CAP`]: the child was ended.
    Cap,
    /// No `synced` within the start limit (a read's own, 15 s): the child was ended.
    Stalled,
    /// The window was closed to hidden or minimised: the core ended it. Start again when the
    /// window shows; it is no death.
    Window,
}

/// An event for the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FollowEvent {
    /// Lines, built as a read builds them. The start batch comes as one, ending in `synced`.
    #[serde(rename_all = "camelCase")]
    Lines {
        status: crate::terminal::backend::Status,
        server: bool,
        problem: Option<String>,
        lines: Vec<super::FleetLine>,
        /// Lines skipped so far in this stream (not JSON, or not one of the three kinds).
        skipped: usize,
    },
    /// The stream ended (never sent for an end the UI asked for).
    #[serde(rename_all = "camelCase")]
    Ended {
        why: EndWhy,
        /// It had printed a line.
        worked: bool,
        /// This rlx has no follow (exit 2 before any line): read instead for the app's run.
        unsupported: bool,
        code: Option<i32>,
        /// A death (any other end, before the first line or after): follow again after this long.
        retry_ms: Option<u64>,
        /// The start of its stderr, when it said something.
        detail: Option<String>,
    },
}

/// One line, parsed.
pub enum Line {
    Project(Box<Snapshot>),
    Removed { id: String },
    Synced { projects: usize },
}

/// A project's snapshot: its entry (as `project list` would give it) and its `fleet ls`.
pub struct Snapshot {
    pub entry: ProjectEntry,
    pub read: listing::Read,
}

#[derive(Deserialize)]
struct Head {
    #[serde(default)]
    synced: Option<bool>,
    #[serde(default)]
    projects: Option<usize>,
    #[serde(default)]
    removed: Option<bool>,
    #[serde(default)]
    project: Option<HeadProject>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    codename: Option<String>,
}

/// A snapshot's `project`: rlx's ProjectInfo (rlx fdd9fbcee), the keys read here.
#[derive(Deserialize)]
struct HeadProject {
    id: String,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    codename: Option<String>,
    #[serde(default)]
    nickname: Option<String>,
    #[serde(default)]
    onboarded_at: Option<String>,
    #[serde(default)]
    pinned_at: Option<String>,
}

/// One line of the stream, or None when it is none of the three kinds.
pub fn parse(line: &[u8]) -> Option<Line> {
    let head: Head = serde_json::from_slice(line).ok()?;
    if head.synced == Some(true) {
        return Some(Line::Synced {
            projects: head.projects.unwrap_or(0),
        });
    }
    let project = head.project?;
    if project.id.is_empty() {
        return None;
    }
    if head.removed == Some(true) {
        return Some(Line::Removed { id: project.id });
    }
    let read = listing::parse(line)?;
    let entry = ProjectEntry {
        codename: head.codename.or(project.codename),
        name: head.name,
        nickname: project.nickname,
        root: project.root,
        pinned: Some(project.pinned_at.is_some()),
        // The line names its group by id only: the core keeps the name `project list` gave.
        group: None,
        onboarded_at: project.onboarded_at,
        id: project.id,
    };
    Some(Line::Project(Box::new(Snapshot { entry, read })))
}

/// A line longer than the cap.
#[derive(Debug, PartialEq, Eq)]
pub struct OverCap;

/// Splits a byte stream into lines: a line may come in pieces, ends with `\n` or `\r\n`, and
/// may be no longer than `cap`. Empty lines are dropped.
pub struct Splitter {
    pending: Vec<u8>,
    cap: usize,
}

impl Splitter {
    pub fn new(cap: usize) -> Self {
        Self {
            pending: Vec::new(),
            cap,
        }
    }

    /// The lines `chunk` completes.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, OverCap> {
        let mut lines = Vec::new();
        let mut rest = chunk;
        while let Some(at) = rest.iter().position(|b| *b == b'\n') {
            let (piece, after) = rest.split_at(at);
            if self.pending.len() + piece.len() > self.cap + 1 {
                return Err(OverCap);
            }
            let mut line = std::mem::take(&mut self.pending);
            line.extend_from_slice(piece);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if line.len() > self.cap {
                return Err(OverCap);
            }
            if !line.is_empty() {
                lines.push(line);
            }
            rest = &after[1..];
        }
        self.pending.extend_from_slice(rest);
        // A line still coming may hold the cap and a `\r` (its `\n` in the next read), no more.
        let over = self.pending.len() > self.cap
            && !(self.pending.len() == self.cap + 1 && self.pending.last() == Some(&b'\r'));
        if over {
            return Err(OverCap);
        }
        Ok(lines)
    }
}

/// Where a stream's events go (the UI's channel).
pub type Sender = Arc<dyn Fn(FollowEvent) + Send + Sync>;

/// Builds each batch of parsed lines into the UI's event (the core's builder: tmux's panes,
/// rlxd's PTYs, the listed-target gate), with how many lines were skipped so far.
pub type Build = Box<dyn FnMut(Vec<Line>, usize) -> FollowEvent + Send>;

/// The follower slot: at most one child.
#[derive(Default)]
pub struct Follow {
    slot: Arc<Mutex<Slot>>,
    limits: Limits,
}

/// How long a start may take to its `synced`, and how much its batch may hold.
#[derive(Clone, Copy)]
struct Limits {
    start: Duration,
    batch: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            start: super::LIST_LIMIT,
            batch: BATCH_CAP,
        }
    }
}

#[derive(Default)]
struct Slot {
    /// Bumped on every start and every end the app asks for: a reader of another generation
    /// sends nothing more.
    generation: u64,
    running: Option<Running>,
    /// The rlx path that refused `--follow` (exit 2 before any line): no follow for it.
    unsupported: Option<PathBuf>,
    /// Deaths in a row, and when following may start again.
    deaths: u32,
    due: Option<Instant>,
}

struct Running {
    child: Child,
    rlx: PathBuf,
    send: Sender,
    /// It printed a line.
    lines: bool,
    synced_at: Option<Instant>,
    stderr: Arc<Mutex<Vec<u8>>>,
    /// Its stderr was read to the end.
    stderr_done: Arc<AtomicBool>,
    /// Dropped at `synced` (or with the stream): the start limit's watch ends.
    watch: Option<mpsc::Sender<()>>,
    /// The start limit ended it: [`stall`] says so, and the reader says nothing more.
    stalled: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Ends the app's own child: kill, then reap.
fn end_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn millis(wait: Duration) -> u64 {
    u64::try_from(wait.as_millis()).unwrap_or(u64::MAX)
}

impl Slot {
    /// Ends the running child, if any, sending nothing.
    fn end_running(&mut self) -> Option<Running> {
        self.generation += 1;
        let mut running = self.running.take()?;
        end_child(&mut running.child);
        Some(running)
    }

    /// Counts a death (a stream that lived [`STABLE`] past its `synced` starts the count over),
    /// and says how long until following may start again.
    fn died(&mut self, synced_at: Option<Instant>) -> Duration {
        if synced_at.is_some_and(|at| at.elapsed() >= STABLE) {
            self.deaths = 0;
        }
        self.deaths += 1;
        let wait = backoff(self.deaths);
        self.due = Some(Instant::now() + wait);
        wait
    }
}

impl Follow {
    /// A follower with its own start limit and batch cap (tests).
    #[cfg(test)]
    pub fn with_limits(start: Duration, batch: usize) -> Self {
        Self {
            slot: Arc::default(),
            limits: Limits { start, batch },
        }
    }

    /// Starts following with `command` (the rlx at `rlx`, its environment set; its argv is
    /// added here), after ending any follower there is. `retry`: the user asked, so an rlx
    /// found unsupported, or a death's backoff, doesn't hold it back.
    pub fn start(
        &self,
        rlx: &Path,
        mut command: Command,
        retry: bool,
        build: Build,
        send: Sender,
    ) -> FollowStart {
        let mut slot = lock(&self.slot);
        slot.end_running();
        if retry {
            slot.unsupported = None;
            slot.deaths = 0;
            slot.due = None;
        } else {
            if slot.unsupported.as_deref() == Some(rlx) {
                return FollowStart::Unsupported {
                    reason: "This rlx has no fleet ls --follow.".into(),
                };
            }
            if let Some(due) = slot.due {
                let left = due.saturating_duration_since(Instant::now());
                if !left.is_zero() {
                    return FollowStart::Wait {
                        ms: millis(left).max(1),
                    };
                }
            }
        }
        command
            .args(FOLLOW_ARGS)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let spawned = command.spawn().ok().and_then(|mut child| {
            match (child.stdout.take(), child.stderr.take()) {
                (Some(stdout), Some(stderr)) => Some((child, stdout, stderr)),
                _ => {
                    end_child(&mut child);
                    None
                }
            }
        });
        // A spawn that failed (the system short of processes, the binary being replaced) is a
        // start that failed for now: a death, never "unsupported". The UI's reads say why.
        let Some((child, stdout, stderr)) = spawned else {
            let wait = slot.died(None);
            return FollowStart::Wait { ms: millis(wait) };
        };
        slot.generation += 1;
        let generation = slot.generation;
        let kept = Arc::new(Mutex::new(Vec::new()));
        let stderr_done = Arc::new(AtomicBool::new(false));
        {
            let (kept, done) = (kept.clone(), stderr_done.clone());
            std::thread::spawn(move || {
                keep_stderr(stderr, &kept);
                done.store(true, Ordering::Release);
            });
        }
        let (watch, watching) = mpsc::channel::<()>();
        slot.running = Some(Running {
            child,
            rlx: rlx.to_owned(),
            send,
            lines: false,
            synced_at: None,
            stderr: kept,
            stderr_done,
            watch: Some(watch),
            stalled: false,
        });
        drop(slot);
        // The start limit: no `synced` by then (a wedged tmux server, a locked store), and the
        // child is ended as a death, as a read that long gives up.
        let (slot, limit) = (self.slot.clone(), self.limits.start);
        std::thread::spawn(move || {
            if watching.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
                stall(&slot, generation);
            }
        });
        let (slot, batch_cap) = (self.slot.clone(), self.limits.batch);
        std::thread::spawn(move || read_stream(&slot, generation, stdout, build, batch_cap));
        FollowStart::Following
    }

    /// Ends the follower, if one runs, sending nothing (the UI asked). Whether one ran.
    pub fn stop(&self) -> bool {
        lock(&self.slot).end_running().is_some()
    }

    /// Ends the follower because the window was closed to hidden or minimised, and tells the
    /// UI ([`EndWhy::Window`]) so it follows again when the window shows.
    pub fn pause(&self) {
        let mut slot = lock(&self.slot);
        if let Some(running) = slot.end_running() {
            (running.send)(FollowEvent::Ended {
                why: EndWhy::Window,
                worked: running.lines,
                unsupported: false,
                code: None,
                retry_ms: None,
                detail: None,
            });
        }
    }

    /// The running child's pid (tests).
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        lock(&self.slot).running.as_ref().map(|r| r.child.id())
    }
}

/// Reads all of stderr, keeping the first [`STDERR_CAP`] bytes.
fn keep_stderr(mut stderr: ChildStderr, kept: &Mutex<Vec<u8>>) {
    let mut buf = [0u8; 4096];
    loop {
        match stderr.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                let mut kept = lock(kept);
                let room = STDERR_CAP.saturating_sub(kept.len());
                kept.extend_from_slice(&buf[..n.min(room)]);
            }
        }
    }
}

/// The start limit passed with no `synced`: the child is ended, and it is a death.
/// The child is ended under the lock but stays in the slot while its stderr's last words come,
/// so a start, stop or window pause meanwhile still finds it (and says what it says).
fn stall(slot: &Mutex<Slot>, generation: u64) {
    let (kept, done) = {
        let mut guard = lock(slot);
        if guard.generation != generation {
            return;
        }
        let Some(running) = guard.running.as_mut() else {
            return;
        };
        if running.synced_at.is_some() {
            return;
        }
        running.stalled = true;
        end_child(&mut running.child);
        (running.stderr.clone(), running.stderr_done.clone())
    };
    let detail = stderr_text(&kept, &done);
    report(slot, generation, EndWhy::Stalled, None, detail);
}

/// The reader: frames and parses the lines, holds the start batch until `synced`, builds and
/// sends each batch, and at the end reaps the child and says how it ended.
fn read_stream(
    slot: &Mutex<Slot>,
    generation: u64,
    mut stdout: ChildStdout,
    mut build: Build,
    batch_cap: usize,
) {
    let current = || lock(slot).generation == generation;
    let mut splitter = Splitter::new(LINE_CAP);
    let mut held: Vec<Line> = Vec::new();
    let mut held_bytes = 0usize;
    let mut synced = false;
    let mut skipped = 0usize;
    let mut buf = vec![0u8; 64 * 1024];
    let why = loop {
        let n = match stdout.read(&mut buf) {
            Ok(0) => break EndWhy::Exited,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break EndWhy::Exited,
        };
        let raw = match splitter.push(&buf[..n]) {
            Ok(raw) => raw,
            Err(OverCap) => break EndWhy::Cap,
        };
        let mut parsed = Vec::with_capacity(raw.len());
        for line in raw {
            match parse(&line) {
                Some(parsed_line) => {
                    if !synced {
                        held_bytes += line.len();
                    }
                    parsed.push(parsed_line);
                }
                None => skipped += 1,
            }
        }
        if parsed.is_empty() {
            continue;
        }
        let ends_batch = parsed.iter().any(|l| matches!(l, Line::Synced { .. }));
        {
            let mut slot = lock(slot);
            if slot.generation != generation {
                return;
            }
            if let Some(running) = slot.running.as_mut() {
                if running.stalled {
                    return;
                }
                running.lines = true;
                if ends_batch && running.synced_at.is_none() {
                    running.synced_at = Some(Instant::now());
                    running.watch = None;
                }
            }
        }
        if held_bytes > batch_cap {
            break EndWhy::Cap;
        }
        // The start batch is sent whole, with its `synced`: the UI drops what it didn't name.
        let batch = if synced {
            parsed
        } else {
            held.extend(parsed);
            if !ends_batch {
                continue;
            }
            synced = true;
            std::mem::take(&mut held)
        };
        if !current() {
            return;
        }
        let event = build(batch, skipped);
        let slot = lock(slot);
        match slot.running.as_ref() {
            Some(running) if slot.generation == generation && !running.stalled => {
                (running.send)(event);
            }
            _ => return,
        }
    };
    // The end. The child stays in the slot (a start or stop meanwhile ends it, and this reader
    // then says nothing), but the lock is held only for each look: reaping a child that lingers
    // (up to REAP_LIMIT) and its stderr's last words never keep a stop or a start waiting.
    let reaping = Instant::now();
    let code = loop {
        {
            let mut guard = lock(slot);
            if guard.generation != generation {
                return;
            }
            let Some(running) = guard.running.as_mut().filter(|r| !r.stalled) else {
                return;
            };
            match running.child.try_wait() {
                Ok(Some(status)) if why != EndWhy::Cap => break status.code(),
                Ok(None) if why != EndWhy::Cap && reaping.elapsed() < REAP_LIMIT => {}
                _ => {
                    end_child(&mut running.child);
                    break None;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let (kept, done) = {
        let guard = lock(slot);
        match guard.running.as_ref() {
            Some(running) if guard.generation == generation && !running.stalled => {
                (running.stderr.clone(), running.stderr_done.clone())
            }
            _ => return,
        }
    };
    let detail = stderr_text(&kept, &done);
    report(slot, generation, why, code, detail);
}

/// Says how the stream of `generation` ended (a death, or rlx without follow), unless a start,
/// stop or pause took it meanwhile. Only the one that ended it reports: the start limit for a
/// stall, the reader otherwise.
fn report(
    slot: &Mutex<Slot>,
    generation: u64,
    why: EndWhy,
    code: Option<i32>,
    detail: Option<String>,
) {
    let mut slot = lock(slot);
    if slot.generation != generation {
        return;
    }
    match slot.running.as_ref() {
        Some(running) if running.stalled == (why == EndWhy::Stalled) => {}
        _ => return,
    }
    let Some(running) = slot.running.take() else {
        return;
    };
    // Only a usage error before any line says this rlx has no follow; any other early end is
    // a start that failed for now, and is backed off like a death.
    let refused = !running.lines && why == EndWhy::Exited && code == Some(USAGE);
    let event = if refused {
        slot.unsupported = Some(running.rlx.clone());
        FollowEvent::Ended {
            why,
            worked: false,
            unsupported: true,
            code,
            retry_ms: None,
            detail,
        }
    } else {
        let wait = slot.died(running.synced_at);
        FollowEvent::Ended {
            why,
            worked: running.lines,
            unsupported: false,
            code,
            retry_ms: Some(millis(wait)),
            detail,
        }
    };
    (running.send)(event);
}

/// The child's stderr, as text, when it said something. Its reader may still be draining it
/// (a grandchild can hold the pipe open): it gets a moment, no more.
fn stderr_text(kept: &Mutex<Vec<u8>>, done: &AtomicBool) -> Option<String> {
    let start = Instant::now();
    while !done.load(Ordering::Acquire) && start.elapsed() < Duration::from_millis(200) {
        std::thread::sleep(Duration::from_millis(10));
    }
    let text = String::from_utf8_lossy(&lock(kept)).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests;
