//! One tmux control-mode client per agent session: the pipe a view's screen, output and keys
//! go through (docs/architecture.md "Terminals").
//!
//! - It attaches as `tmux -u -N -C attach-session -E -t $session -f
//!   ignore-size,no-output,pause-after=5`. `-N` never starts a server; `-E` leaves the
//!   session's environment alone; `ignore-size` keeps it out of window sizing, so no agent's
//!   window changes size because a view is small; `no-output` keeps it silent until its first
//!   view, which turns that off before anything is captured.
//! - `%output` (`%extended-output` under pause-after) is streamed to the views of its pane.
//!   A pane no view shows is paused for this client (never `off`, which can freeze a pane:
//!   the allowlist refuses it), so 15 busy agents cost nothing while one is on screen.
//! - A view's screen is `list-panes` facts and `capture-pane`, chained down the same pipe.
//!   tmux answers in order, so output before the answer is in the capture and output after
//!   it is not: the view drops the first and streams the second.
//! - The reader thread never waits on a view (sinks don't block) and a view that falls
//!   behind (unacknowledged output over [`HIGH_WATER`]) stops being sent output, then is
//!   given a fresh screen once it catches up. tmux is never held back by the app.
//! - Closing the last view closes the client's stdin: tmux detaches it, and nothing else
//!   changes. The app exiting or crashing closes the pipes the same way.

use super::screen::{FACTS_FORMAT, Facts, SEED_HISTORY, Utf8Carry, seed, unescape_output};
use crate::terminal::allowlist::{Cmd, PASTE_PREFIX, is_pane_id};
use crate::terminal::backend::{Input, Sink, Socket, TerminalError, ViewEvent, ViewId};
use crate::terminal::env::ToolEnv;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// Unacknowledged output (UTF-16 code units) a view may have before it stops being sent more.
pub const HIGH_WATER: usize = 4 << 20;
/// How long tmux lets this client fall behind on a pane before pausing it for this client
/// (and only this client), rather than holding the output for it.
pub const PAUSE_AFTER_SECONDS: u32 = 5;
/// The flags the client attaches with.
pub const CLIENT_FLAGS: &str = "ignore-size,no-output,pause-after=5";
/// Bytes per `send-keys -H`: tmux 3.7+ refuses a command of over 1000 arguments.
const HEX_CHUNK: usize = 256;
/// Characters per `set-buffer` line of a paste.
const PASTE_CHUNK: usize = 16 * 1024;

static PASTES: AtomicU64 = AtomicU64::new(0);

/// One command's answer: whether tmux ran it, and what it printed.
#[derive(Debug, Clone)]
pub struct Reply {
    pub ok: bool,
    pub lines: Vec<String>,
}

type Done = Box<dyn FnOnce(Result<Vec<Reply>, Reply>) + Send>;

/// Commands sent on one line, chained: each answered by one block, and none after the first
/// that fails (tmux runs none of them).
struct Pending {
    expected: usize,
    replies: Vec<Reply>,
    done: Option<Done>,
}

struct View {
    pane: String,
    sink: Sink,
    /// The screen this view waits for, by its request's number; output is dropped until then.
    awaiting: Option<u64>,
    carry: Utf8Carry,
    out: Vec<u8>,
    unacked: usize,
    lagging: bool,
}

#[derive(Default)]
struct State {
    alive: bool,
    reason: Option<String>,
    pending: VecDeque<Pending>,
    views: HashMap<ViewId, View>,
    /// Panes paused for this client.
    muted: HashSet<String>,
    /// `no-output` has been turned off.
    output_on: bool,
    /// Each shown pane's window, for `%layout-change` and `%window-close`.
    window_of: HashMap<String, String>,
    next_request: u64,
}

pub struct ControlClient {
    state: Arc<Mutex<State>>,
    /// The writer: held while a line is written, and while its answer is queued, so answers
    /// match commands.
    stdin: Mutex<Option<ChildStdin>>,
    pid: u32,
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ControlClient {
    /// Attaches to `session` (`$` and digits) on `socket`. Never starts a server: with none
    /// running the client exits at once, and the views it would have had are ended.
    pub fn start(
        tmux: &Path,
        env: &ToolEnv,
        socket: &Socket,
        session: &str,
    ) -> Result<Arc<Self>, TerminalError> {
        let attach = Cmd::new("attach-session")?
            .args(["-E", "-t", session, "-f", CLIENT_FLAGS])
            .to_argv()?;
        let mut command = env.command(tmux);
        command
            .args(["-u", "-N"])
            .args(socket.flags())
            .arg("-C")
            .args(attach)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|e| TerminalError::Unavailable(format!("tmux could not start: {e}")))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| TerminalError::Tmux("no stdout".into()))?;
        let state = Arc::new(Mutex::new(State {
            alive: true,
            ..State::default()
        }));
        let client = Arc::new(Self {
            state: state.clone(),
            stdin: Mutex::new(stdin),
            pid: child.id(),
        });
        let weak = Arc::downgrade(&client);
        std::thread::Builder::new()
            .name("tmux-control-read".into())
            .spawn(move || read_pipe(stdout, child, state, weak))
            .map_err(|e| TerminalError::Tmux(format!("no reader thread: {e}")))?;
        Ok(client)
    }

    pub fn alive(&self) -> bool {
        lock(&self.state).alive
    }

    /// The `tmux -C` process's id (tests).
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn view_count(&self) -> usize {
        lock(&self.state).views.len()
    }

    /// Sends `commands` on one line; `done` gets their answers.
    fn send(&self, commands: &[Cmd], done: Option<Done>) -> Result<(), TerminalError> {
        if commands.is_empty() {
            return Ok(()); // an empty line would detach the client
        }
        let mut line = commands
            .iter()
            .map(Cmd::to_line)
            .collect::<Result<Vec<_>, _>>()?
            .join(" ; ");
        line.push('\n');
        let mut stdin = self.stdin.lock().unwrap_or_else(|p| p.into_inner());
        let Some(pipe) = stdin.as_mut() else {
            return Err(TerminalError::Tmux("the client has closed".into()));
        };
        {
            let mut state = lock(&self.state);
            if !state.alive {
                let reason = state.reason.clone().unwrap_or_else(|| "it ended".into());
                return Err(TerminalError::Tmux(format!(
                    "the client has ended: {reason}"
                )));
            }
            state.pending.push_back(Pending {
                expected: commands.len(),
                replies: Vec::new(),
                done,
            });
        }
        if let Err(error) = pipe.write_all(line.as_bytes()).and_then(|_| pipe.flush()) {
            // The client is gone; the reader ends every view and answer when it sees so.
            return Err(TerminalError::Tmux(format!(
                "the client has ended: {error}"
            )));
        }
        Ok(())
    }

    /// Starts showing `pane` in `view`: its screen, then its output.
    pub fn add_view(
        self: &Arc<Self>,
        view: ViewId,
        pane: &str,
        sink: Sink,
    ) -> Result<(), TerminalError> {
        let mut first = Vec::new();
        {
            let mut state = lock(&self.state);
            if !state.output_on {
                state.output_on = true;
                first.push(Cmd::new("refresh-client")?.args(["-f", "!no-output"]));
            }
            if state.muted.remove(pane) {
                first.push(
                    Cmd::new("refresh-client")?.args(["-A".to_owned(), format!("{pane}:continue")]),
                );
            }
            state.views.insert(
                view,
                View {
                    pane: pane.to_owned(),
                    sink,
                    awaiting: None,
                    carry: Utf8Carry::default(),
                    out: Vec::new(),
                    unacked: 0,
                    lagging: false,
                },
            );
        }
        for command in first {
            self.send(&[command], None)?;
        }
        self.resync(view)
    }

    /// Stops showing `view`. Its pane is paused for this client when no other view shows it.
    /// Returns how many views are left.
    pub fn remove_view(&self, view: ViewId) -> usize {
        let (pause, left) = {
            let mut state = lock(&self.state);
            let Some(gone) = state.views.remove(&view) else {
                return state.views.len();
            };
            let shown = state.views.values().any(|v| v.pane == gone.pane);
            let pause = !shown && state.alive && state.muted.insert(gone.pane.clone());
            (pause.then_some(gone.pane), state.views.len())
        };
        if let Some(pane) = pause
            && left > 0
            && let Ok(command) = Cmd::new("refresh-client")
        {
            let _ = self.send(
                &[command.args(["-A".to_owned(), format!("{pane}:pause")])],
                None,
            );
        }
        left
    }

    /// Detaches: closes stdin, and tmux ends the client. Nothing else changes in tmux.
    pub fn close(&self) {
        let mut stdin = self.stdin.lock().unwrap_or_else(|p| p.into_inner());
        stdin.take();
    }

    /// Asks for `view`'s screen again; output is dropped until it comes.
    pub fn resync(self: &Arc<Self>, view: ViewId) -> Result<(), TerminalError> {
        let (pane, request) = {
            let mut state = lock(&self.state);
            state.next_request += 1;
            let request = state.next_request;
            let Some(v) = state.views.get_mut(&view) else {
                return Ok(());
            };
            v.awaiting = Some(request);
            v.carry.clear();
            v.out.clear();
            v.unacked = 0;
            v.lagging = false;
            (v.pane.clone(), request)
        };
        let commands = [
            Cmd::new("list-panes")?.args(["-t", &pane, "-F", FACTS_FORMAT]),
            Cmd::new("capture-pane")?.args([
                "-p".to_owned(),
                "-e".to_owned(),
                "-N".to_owned(),
                "-S".to_owned(),
                format!("-{SEED_HISTORY}"),
                "-t".to_owned(),
                pane.clone(),
            ]),
            Cmd::new("capture-pane")?.args(["-a", "-q", "-p", "-e", "-N", "-t", &pane]),
        ];
        let state = Arc::downgrade(&self.state);
        let done: Done = Box::new(move |answer| {
            let Some(state) = state.upgrade() else { return };
            let event = match answer {
                Ok(replies) => match Facts::find(&replies[0].lines, &pane) {
                    Some(facts) => {
                        let data = seed(&facts, &replies[1].lines, &replies[2].lines);
                        let mut s = lock(&state);
                        s.window_of.insert(pane.clone(), facts.window_id.clone());
                        Some((
                            ViewEvent::Screen {
                                cols: facts.cols,
                                rows: facts.rows,
                                data,
                            },
                            false,
                        ))
                    }
                    None => Some((
                        ViewEvent::Ended {
                            reason: format!("pane {pane} is gone"),
                        },
                        true,
                    )),
                },
                Err(reply) => Some((
                    ViewEvent::Ended {
                        reason: reply.lines.join(" ").trim().to_owned(),
                    },
                    true,
                )),
            };
            let Some((event, ended)) = event else { return };
            let sink = {
                let mut s = lock(&state);
                let Some(v) = s.views.get_mut(&view) else {
                    return;
                };
                if v.awaiting != Some(request) {
                    return; // a newer screen was asked for
                }
                v.awaiting = None;
                let sink = v.sink.clone();
                if ended {
                    s.views.remove(&view);
                }
                sink
            };
            sink(event);
        });
        self.send(&commands, Some(done))
    }

    /// Types `input` into `view`'s pane.
    pub fn write(self: &Arc<Self>, view: ViewId, input: Input) -> Result<(), TerminalError> {
        let pane = self.pane_of(view)?;
        match input {
            Input::Text { data } => self.send_bytes(&pane, data.as_bytes()),
            Input::Bytes { data } => self.send_bytes(&pane, &data),
            Input::Key { name } => {
                if !is_key_name(&name) {
                    return Err(TerminalError::Refused(format!(
                        "{name:?} is not a key name"
                    )));
                }
                self.send(&[Cmd::new("send-keys")?.args(["-t", &pane, &name])], None)
            }
            Input::Paste { data } => self.paste(&pane, &data),
        }
    }

    fn send_bytes(&self, pane: &str, bytes: &[u8]) -> Result<(), TerminalError> {
        for chunk in bytes.chunks(HEX_CHUNK) {
            // tmux can't take a NUL as -H 00; C-Space by name sends one.
            let hex = chunk
                .iter()
                .filter(|b| **b != 0)
                .map(|b| format!("{b:02x}"));
            let command = Cmd::new("send-keys")?.args(["-t", pane, "-H"]).args(hex);
            if command.arguments().len() > 3 {
                self.send(&[command], None)?;
            }
        }
        Ok(())
    }

    /// A paste as a paste: staged in a buffer of the app's own, then `paste-buffer -p -d`, so
    /// tmux brackets it when the program asked and newlines go as a terminal sends them. All
    /// down the same pipe as the keys, so nothing typed after it can arrive before it.
    fn paste(self: &Arc<Self>, pane: &str, data: &str) -> Result<(), TerminalError> {
        if data.is_empty() {
            return Ok(());
        }
        let name = format!(
            "{PASTE_PREFIX}{}-{}",
            std::process::id(),
            PASTES.fetch_add(1, Ordering::Relaxed)
        );
        let mut start = 0;
        let mut first = true;
        while start < data.len() {
            let mut end = (start + PASTE_CHUNK).min(data.len());
            while !data.is_char_boundary(end) {
                end -= 1;
            }
            let mut command = Cmd::new("set-buffer")?;
            if !first {
                command = command.arg("-a");
            }
            command = command.args(["-b", &name, "--", &data[start..end]]);
            self.send(&[command], None)?;
            first = false;
            start = end;
        }
        let paste = Cmd::new("paste-buffer")?.args(["-p", "-d", "-b", &name, "-t", pane]);
        let cleanup = Cmd::new("delete-buffer")?.args(["-b", &name]);
        let client = Arc::downgrade(self);
        let done: Done = Box::new(move |answer| {
            // It never pasted (the pane went): don't leave the text in tmux.
            if answer.is_err()
                && let Some(client) = client.upgrade()
            {
                let _ = client.send(&[cleanup], None);
            }
        });
        self.send(&[paste], Some(done))
    }

    /// Sizes `view`'s pane's window: the user asked for it.
    pub fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let pane = self.pane_of(view)?;
        let cols = cols.clamp(10, 1000).to_string();
        let rows = rows.clamp(4, 1000).to_string();
        let command = Cmd::new("resize-window")?.args(["-t", &pane, "-x", &cols, "-y", &rows]);
        self.send(&[command], None)
    }

    /// `view` has written `bytes` more of its output.
    pub fn ack(self: &Arc<Self>, view: ViewId, bytes: usize) {
        let caught_up = {
            let mut state = lock(&self.state);
            let Some(v) = state.views.get_mut(&view) else {
                return;
            };
            v.unacked = v.unacked.saturating_sub(bytes);
            v.lagging && v.unacked == 0
        };
        if caught_up {
            let _ = self.resync(view);
        }
    }

    fn pane_of(&self, view: ViewId) -> Result<String, TerminalError> {
        lock(&self.state)
            .views
            .get(&view)
            .map(|v| v.pane.clone())
            .ok_or_else(|| TerminalError::NotFound(format!("view {view}")))
    }
}

/// A tmux key name: modifiers (`C-`, `M-`, `S-`), then a name (`Enter`, `F5`, `BSpace`) or
/// one printable character. Anything else would be typed as text by send-keys.
pub fn is_key_name(name: &str) -> bool {
    let mut rest = name;
    while rest.len() > 2
        && let Some(after) = ["C-", "M-", "S-"].iter().find_map(|m| rest.strip_prefix(m))
    {
        rest = after;
    }
    let mut chars = rest.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) => c.is_ascii_graphic(),
        (Some(c), Some(_)) => {
            c.is_ascii_alphabetic()
                && rest.len() <= 12
                && rest.chars().all(|c| c.is_ascii_alphanumeric())
        }
        _ => false,
    }
}

/// What a line from tmux is.
#[derive(Debug, PartialEq, Eq)]
enum Line<'a> {
    Begin { tag: &'a [u8], mine: bool },
    Output { pane: &'a str, data: &'a [u8] },
    LayoutChange { window: &'a str },
    WindowClose { window: &'a str },
    Pause { pane: &'a str },
    Exit { reason: &'a str },
    Other,
}

/// The first space-separated word of `rest`, and what follows it.
fn word(rest: &[u8]) -> (&str, &[u8]) {
    let end = rest.iter().position(|b| *b == b' ').unwrap_or(rest.len());
    let w = std::str::from_utf8(&rest[..end]).unwrap_or_default();
    (w, rest.get(end + 1..).unwrap_or_default())
}

fn strip<'b>(line: &'b [u8], prefix: &[u8]) -> Option<&'b [u8]> {
    line.strip_prefix(prefix)
}

fn parse_line(line: &[u8]) -> Line<'_> {
    if let Some(tag) = strip(line, b"%begin ") {
        return Line::Begin {
            tag,
            mine: tag.ends_with(b" 1"),
        };
    }
    if let Some(rest) = strip(line, b"%output ") {
        let (pane, data) = word(rest);
        return Line::Output { pane, data };
    }
    if let Some(rest) = strip(line, b"%extended-output ") {
        let (pane, rest) = word(rest);
        // `%extended-output %N <age> ... : <data>`
        let at = rest.windows(3).position(|w| w == b" : ");
        let data = at.map(|i| &rest[i + 3..]).unwrap_or_default();
        return Line::Output { pane, data };
    }
    if let Some(rest) = strip(line, b"%layout-change ") {
        return Line::LayoutChange {
            window: word(rest).0,
        };
    }
    for prefix in [&b"%window-close "[..], b"%unlinked-window-close "] {
        if let Some(rest) = strip(line, prefix) {
            return Line::WindowClose {
                window: word(rest).0,
            };
        }
    }
    if let Some(rest) = strip(line, b"%pause ") {
        return Line::Pause { pane: word(rest).0 };
    }
    if line == b"%exit" {
        return Line::Exit { reason: "" };
    }
    if let Some(rest) = strip(line, b"%exit ") {
        return Line::Exit {
            reason: std::str::from_utf8(rest).unwrap_or_default(),
        };
    }
    Line::Other
}

/// The reader thread: every line tmux writes, until it ends.
fn read_pipe(
    stdout: std::process::ChildStdout,
    mut child: Child,
    state: Arc<Mutex<State>>,
    client: std::sync::Weak<ControlClient>,
) {
    let mut reader = BufReader::with_capacity(256 * 1024, stdout);
    let mut raw = Vec::with_capacity(4096);
    let mut block: Option<(Vec<u8>, bool, Vec<String>)> = None;
    loop {
        raw.clear();
        match reader.read_until(b'\n', &mut raw) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if raw.last() == Some(&b'\n') {
            raw.pop();
        }
        if let Some((tag, mine, lines)) = &mut block {
            let end = [&b"%end "[..], b"%error "]
                .iter()
                .find_map(|p| raw.strip_prefix(*p).map(|rest| (rest, *p == b"%end ")));
            match end {
                Some((rest, ok)) if rest == tag.as_slice() => {
                    let reply = Reply {
                        ok,
                        lines: std::mem::take(lines),
                    };
                    let mine = *mine;
                    block = None;
                    if mine {
                        answer(&state, reply);
                    }
                }
                _ => lines.push(String::from_utf8_lossy(&raw).into_owned()),
            }
            continue;
        }
        let mut followups: Vec<Followup> = Vec::new();
        match parse_line(&raw) {
            Line::Begin { tag, mine } => block = Some((tag.to_vec(), mine, Vec::new())),
            Line::Output { pane, data } => {
                let mut s = lock(&state);
                let mut shown = false;
                for v in s.views.values_mut().filter(|v| v.pane == pane) {
                    shown = true;
                    if v.awaiting.is_none() && !v.lagging {
                        v.out.extend_from_slice(&unescape_output(data));
                    }
                }
                if !shown && is_pane_id(pane) && s.muted.insert(pane.to_owned()) {
                    followups.push(Followup::Pause(pane.to_owned()));
                }
            }
            Line::LayoutChange { window } => {
                let s = lock(&state);
                for (id, v) in &s.views {
                    if s.window_of.get(&v.pane).map(String::as_str) == Some(window) {
                        followups.push(Followup::Resync(*id));
                    }
                }
            }
            Line::WindowClose { window } => {
                let mut s = lock(&state);
                let gone: Vec<ViewId> = s
                    .views
                    .iter()
                    .filter(|(_, v)| s.window_of.get(&v.pane).map(String::as_str) == Some(window))
                    .map(|(id, _)| *id)
                    .collect();
                for id in gone {
                    if let Some(v) = s.views.remove(&id) {
                        followups.push(Followup::End(v.sink, "the agent's window closed".into()));
                    }
                }
            }
            Line::Pause { pane } => {
                // pause-after: this client fell behind on a shown pane. Continue, re-seed.
                let s = lock(&state);
                let shown: Vec<ViewId> = s
                    .views
                    .iter()
                    .filter(|(_, v)| v.pane == pane)
                    .map(|(id, _)| *id)
                    .collect();
                if !shown.is_empty() {
                    followups.push(Followup::Continue(pane.to_owned()));
                    followups.extend(shown.into_iter().map(Followup::Resync));
                }
            }
            Line::Exit { reason } => {
                let mut s = lock(&state);
                s.reason = Some(if reason.is_empty() {
                    "the session ended".into()
                } else {
                    reason.to_owned()
                });
            }
            Line::Other => {}
        }
        if !followups.is_empty()
            && let Some(client) = client.upgrade()
        {
            for followup in followups {
                followup.run(&client);
            }
        }
        if reader.buffer().is_empty() {
            let behind = flush(&state);
            if !behind.is_empty()
                && let Some(client) = client.upgrade()
            {
                for view in behind {
                    let _ = client.resync(view);
                }
            }
        }
    }
    flush(&state);
    // The client ended: every view and every answer still waited for is told.
    let (sinks, pending, reason) = {
        let mut s = lock(&state);
        s.alive = false;
        let reason = s
            .reason
            .clone()
            .unwrap_or_else(|| "the tmux server is gone".into());
        let sinks: Vec<Sink> = s.views.drain().map(|(_, v)| v.sink).collect();
        (sinks, std::mem::take(&mut s.pending), reason)
    };
    for p in pending {
        if let Some(done) = p.done {
            done(Err(Reply {
                ok: false,
                lines: vec![reason.clone()],
            }));
        }
    }
    for sink in sinks {
        sink(ViewEvent::Ended {
            reason: reason.clone(),
        });
    }
    // Reap the tmux client process (it has exited, or is about to with its pipes closed).
    let _ = child.wait();
}

enum Followup {
    Pause(String),
    Continue(String),
    Resync(ViewId),
    End(Sink, String),
}

impl Followup {
    fn run(self, client: &Arc<ControlClient>) {
        let refresh = |pane: String, state: &str| {
            Cmd::new("refresh-client").map(|c| c.args(["-A".to_owned(), format!("{pane}:{state}")]))
        };
        match self {
            Self::Pause(pane) => {
                if let Ok(command) = refresh(pane, "pause") {
                    let _ = client.send(&[command], None);
                }
            }
            Self::Continue(pane) => {
                if let Ok(command) = refresh(pane, "continue") {
                    let _ = client.send(&[command], None);
                }
            }
            Self::Resync(view) => {
                let _ = client.resync(view);
            }
            Self::End(sink, reason) => sink(ViewEvent::Ended { reason }),
        }
    }
}

/// One block answered: it goes to the oldest command waiting.
fn answer(state: &Mutex<State>, reply: Reply) {
    let finished = {
        let mut s = lock(state);
        let Some(front) = s.pending.front_mut() else {
            return;
        };
        if !reply.ok {
            let done = s.pending.pop_front().and_then(|p| p.done);
            done.map(|d| (d, Err(reply)))
        } else {
            front.replies.push(reply);
            if front.replies.len() >= front.expected {
                s.pending
                    .pop_front()
                    .and_then(|p| p.done.map(|d| (d, Ok(p.replies))))
            } else {
                None
            }
        }
    };
    if let Some((done, answer)) = finished {
        done(answer);
    }
}

/// Sends each view what its pane printed since the last flush. A view that would go over
/// [`HIGH_WATER`] is sent nothing more until it has acknowledged everything it was sent
/// ([`ControlClient::ack`]), then given a fresh screen. Returns the views that fell behind
/// with nothing left to acknowledge: they need that screen now.
fn flush(state: &Mutex<State>) -> Vec<ViewId> {
    let mut events = Vec::new();
    let mut behind = Vec::new();
    {
        let mut s = lock(state);
        for (id, v) in s.views.iter_mut() {
            if v.out.is_empty() {
                continue;
            }
            let bytes = std::mem::take(&mut v.out);
            let text = v.carry.push(&bytes);
            if text.is_empty() {
                continue;
            }
            // Counted as the UI counts what it wrote: UTF-16 code units. Only what is sent is
            // counted, since only that can be acknowledged.
            let units = text.encode_utf16().count();
            if v.unacked + units > HIGH_WATER {
                v.lagging = true;
                v.carry.clear();
                if v.unacked == 0 {
                    behind.push(*id);
                }
                continue;
            }
            v.unacked += units;
            events.push((v.sink.clone(), ViewEvent::Output { data: text }));
        }
    }
    for (sink, event) in events {
        sink(event);
    }
    behind
}

/// The flags the fleet watcher attaches with: out of window sizing, and sent no output.
pub const WATCH_FLAGS: &str = "ignore-size,no-output";

/// What the fleet watcher heard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    /// A window was added, closed or renamed, in any session of the server.
    Windows,
    /// A session was created, closed or renamed.
    Sessions,
    /// The watcher ended: its session or the server went, or it was closed.
    Ended,
}

/// What a notification line means to the watcher.
pub fn notice(line: &[u8]) -> Option<Notice> {
    let name = line.split(|b| *b == b' ').next().unwrap_or_default();
    match name {
        b"%window-add"
        | b"%unlinked-window-add"
        | b"%window-close"
        | b"%unlinked-window-close"
        | b"%window-renamed"
        | b"%unlinked-window-renamed" => Some(Notice::Windows),
        b"%sessions-changed" | b"%session-renamed" => Some(Notice::Sessions),
        _ => None,
    }
}

/// A control client that only listens (the fleet shell's refresh, docs/architecture.md
/// "Fleet shell"): attached to one session with ignore-size and no-output, it sends no
/// command after its attach and is sent no output, and tmux tells it when a window comes, goes
/// or is renamed in any session of the server, and when sessions change. Closing it (or the
/// app ending) closes its stdin, and tmux drops it; nothing else changes.
pub struct Watcher {
    stdin: Mutex<Option<ChildStdin>>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    pid: u32,
}

impl Watcher {
    /// Attaches to `session` (`$` and digits) on `socket` and calls `on` for each notice, from
    /// its reader thread (`on` must not block). Never starts a server.
    pub fn start(
        tmux: &Path,
        env: &ToolEnv,
        socket: &Socket,
        session: &str,
        on: Arc<dyn Fn(Notice) + Send + Sync>,
    ) -> Result<Self, TerminalError> {
        let attach = Cmd::new("attach-session")?
            .args(["-E", "-t", session, "-f", WATCH_FLAGS])
            .to_argv()?;
        let mut child = env
            .command(tmux)
            .args(["-u", "-N"])
            .args(socket.flags())
            .arg("-C")
            .args(attach)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| TerminalError::Unavailable(format!("tmux could not start: {e}")))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| TerminalError::Tmux("no stdout".into()))?;
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let flag = alive.clone();
        let pid = child.id();
        std::thread::Builder::new()
            .name("tmux-fleet-watch".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut raw = Vec::new();
                let mut in_block = false;
                loop {
                    raw.clear();
                    match reader.read_until(b'\n', &mut raw) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    if raw.last() == Some(&b'\n') {
                        raw.pop();
                    }
                    // A command's answer (the attach's own) is a block: nothing in it is a
                    // notification.
                    if raw.starts_with(b"%begin ") {
                        in_block = true;
                    } else if in_block {
                        in_block = !(raw.starts_with(b"%end ") || raw.starts_with(b"%error "));
                    } else if raw.starts_with(b"%exit") {
                        break;
                    } else if let Some(heard) = notice(&raw) {
                        on(heard);
                    }
                }
                flag.store(false, Ordering::SeqCst);
                on(Notice::Ended);
                let _ = child.wait();
            })
            .map_err(|e| TerminalError::Tmux(format!("no reader thread: {e}")))?;
        Ok(Self {
            stdin: Mutex::new(stdin),
            alive,
            pid,
        })
    }

    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// The `tmux -C` process's id (tests).
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Detaches: closes stdin, and tmux drops the client.
    pub fn close(&self) {
        self.stdin.lock().unwrap_or_else(|p| p.into_inner()).take();
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_read_as_tmux_writes_them() {
        assert_eq!(
            parse_line(b"%begin 1796507268 321 1"),
            Line::Begin {
                tag: b"1796507268 321 1",
                mine: true
            }
        );
        assert_eq!(
            parse_line(b"%begin 1796507268 319 0"),
            Line::Begin {
                tag: b"1796507268 319 0",
                mine: false
            }
        );
        assert_eq!(
            parse_line(b"%output %1 tick 2\\015\\012"),
            Line::Output {
                pane: "%1",
                data: b"tick 2\\015\\012"
            }
        );
        assert_eq!(
            parse_line(b"%extended-output %1 0 : tick 18\\015\\012"),
            Line::Output {
                pane: "%1",
                data: b"tick 18\\015\\012"
            }
        );
        assert_eq!(
            parse_line(b"%layout-change @1 fade,50x8,0,0,1 fade,50x8,0,0,1 "),
            Line::LayoutChange { window: "@1" }
        );
        assert_eq!(
            parse_line(b"%unlinked-window-close @4"),
            Line::WindowClose { window: "@4" }
        );
        assert_eq!(parse_line(b"%exit"), Line::Exit { reason: "" });
        assert_eq!(
            parse_line(b"%exit too far behind"),
            Line::Exit {
                reason: "too far behind"
            }
        );
        assert_eq!(parse_line(b"%session-changed $0 proj"), Line::Other);
    }

    #[test]
    fn key_names_are_tmux_s_and_nothing_else() {
        for good in [
            "Enter", "C-c", "M-x", "S-Up", "C-M-a", "F5", "BSpace", "C-Space", "/", "C-\\",
        ] {
            assert!(is_key_name(good), "{good}");
        }
        for bad in [
            "",
            "hello world",
            "C-",
            "Enter;",
            "abc def",
            "\u{1b}",
            "VeryLongKeyNameIndeed",
        ] {
            assert!(!is_key_name(bad), "{bad:?}");
        }
    }

    /// A state with one view, 1, whose sink records what it is sent.
    fn one_view(unacked: usize) -> (Mutex<State>, Arc<Mutex<Vec<ViewEvent>>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let record = sent.clone();
        let mut state = State::default();
        state.views.insert(
            1,
            View {
                pane: "%1".into(),
                sink: Arc::new(move |event| record.lock().unwrap().push(event)),
                awaiting: None,
                carry: Utf8Carry::default(),
                out: Vec::new(),
                unacked,
                lagging: false,
            },
        );
        (Mutex::new(state), sent)
    }

    fn pend(state: &Mutex<State>, bytes: &[u8]) {
        lock(state)
            .views
            .get_mut(&1)
            .unwrap()
            .out
            .extend_from_slice(bytes);
    }

    #[test]
    fn a_view_counts_only_what_it_was_sent() {
        let (state, sent) = one_view(0);
        pend(&state, b"hello");
        assert!(flush(&state).is_empty());
        assert_eq!(lock(&state).views[&1].unacked, 5);
        assert_eq!(sent.lock().unwrap().len(), 1);

        // Over the high-water mark: not sent, so not counted, and the view waits to catch up.
        let (state, sent) = one_view(HIGH_WATER - 10);
        pend(&state, &[b'x'; 100]);
        assert!(
            flush(&state).is_empty(),
            "it still has output to acknowledge"
        );
        let s = lock(&state);
        let v = &s.views[&1];
        assert_eq!((v.unacked, v.lagging), (HIGH_WATER - 10, true));
        assert!(sent.lock().unwrap().is_empty());
    }

    #[test]
    fn a_view_behind_with_nothing_to_acknowledge_is_resynced_at_once() {
        let (state, sent) = one_view(0);
        pend(&state, &vec![b'x'; HIGH_WATER + 1]);
        assert_eq!(flush(&state), [1]);
        let s = lock(&state);
        let v = &s.views[&1];
        assert_eq!((v.unacked, v.lagging), (0, true));
        assert!(sent.lock().unwrap().is_empty());
    }
}
