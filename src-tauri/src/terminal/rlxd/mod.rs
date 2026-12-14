//! The rlxd backend: fleet agents on rlxd's PTY host (rlx 0.11.0, handoff 1.8), shown and
//! driven over the home's rlxd socket as role `tui` (docs/architecture.md "Terminals", the
//! rlxd part).
//!
//! Binding rules, as tmux's are:
//!
//! 1. It never starts or stops rlxd, and never spawns or kills a PTY: every request is a
//!    method off the allowlist ([`crate::terminal::allowlist::RLXD_METHODS`]). Lifecycle is
//!    `rlx fleet …`'s.
//! 2. It connects lazily. The request connection is held only while a view of a live PTY is
//!    open, and each such view holds its stream's connection. Listing PTYs (or a write, or a
//!    status) with no such view connects, asks, and lets go; once the last view closes or its
//!    PTY ends, it holds nothing, so rlx's cleanup can wind rlxd down.
//! 3. With no rlxd serving the home, it says [`conn::NOT_RUNNING`] and starts nothing; an rlxd
//!    too old for PTYs, or of another protocol, is [`conn::NEEDS`].
//! 4. A PTY is resized only by the explicit ⋯ action ([`TerminalBackend::resize`]), never
//!    because a view is small: a plain `pty.resize` ([`resize_params`]), never
//!    `unless_owned`, and never `pty.claim_size`.
//! 5. ([`super::Terminals`]) A view opens only a PTY the last agent list showed.
//! 6. Typing is `pty.write {text | keys | paste}`: keys by tmux's names (as TmuxBackend sends
//!    them), a paste as a paste. A write over 128 KiB is refused whole, never split: a split
//!    bracketed paste is two pastes.
//! 7. A view's stream is `pty.subscribe {read_only: false}`: the snapshot, then `pty.output`
//!    and `pty.exited`. It starts from `pty.screen` with history, as tmux's view starts from
//!    its capture, and output already in a screen (by `seq`) is dropped. Every screen is asked
//!    for whole: its trailing spaces and the program's modes, with the main screen under an
//!    alternate one ([`screen_params`], [`subscribe_params`]). A `daemon.gap` is a resync. The
//!    view's ack and high-water contract is tmux's ([`HIGH_WATER`]): a view that falls behind is
//!    sent nothing more, then a fresh screen once it has acknowledged what it was sent.
//! 8. A fresh snapshot mid-stream (the PTY's new size, whoever gave it, or rlxd's catch-up for
//!    a stream that lagged) carries no history. It is drawn at once, so the view follows the
//!    size live, and the view is then owed its history ([`Owed`]): once the snapshots have
//!    stopped for [`QUIET`] (or [`CAP`] after the first of a steady run), it is redrawn once
//!    from `pty.screen` with history, as a resync is ([`refetch`]). A snapshot the view
//!    already has (its seq not past the last screen's, at the same size) is dropped: after a
//!    resync, a snapshot rlxd took before the resync's screen is dropped, and one it took after
//!    is drawn, then redrawn with history. A refetch that fails leaves the
//!    snapshot and the view goes on; an exited snapshot ends the view with no refetch after
//!    it; closing or ending the view drops a pending one, and its thread ends with it.

pub mod conn;
pub mod screen;
#[cfg(all(test, unix))]
pub(crate) mod testkit;
#[cfg(all(test, unix))]
mod tests;

use crate::terminal::allowlist::Method;
use crate::terminal::backend::{
    Input, PtyId, PtyTarget, Sink, Status, TerminalBackend, TerminalError, ViewEvent, ViewId,
};
use crate::terminal::tmux::control::{HIGH_WATER, is_key_name};
use crate::terminal::tmux::screen::Utf8Carry;
use conn::{Closer, Conn, Frame, NEEDS, Refusal};
use rlxd_client::Home;
use rlxd_client::proto::{
    Data, ErrorBody, Event, MAX_PTY_WRITE, Params, PtyExited, PtyInfo, PtyList, PtyOutput,
    PtyResizeParams, PtyScreen, PtyScreenParams, PtySubscribeParams, check_pty_key_name, codes,
    event_types,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// What the screen says when there is no home to find rlxd at.
pub const NO_HOME: &str = "No rlx home: set RLX_HOME, or give this user a home directory.";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// A write too large for one `pty.write`, in words for the user.
pub fn too_large(what: &str, bytes: usize) -> String {
    format!(
        "That {what} is {} KiB: rlxd takes at most {} KiB at once, and it is never split. \
         Nothing was sent.",
        bytes.div_ceil(1024),
        MAX_PTY_WRITE / 1024
    )
}

/// rlxd's refusal of a request, for the user.
fn refused(error: ErrorBody) -> TerminalError {
    match error.code.as_str() {
        codes::UNKNOWN_METHOD | codes::INCOMPATIBLE_PROTOCOL => {
            TerminalError::Unavailable(NEEDS.into())
        }
        codes::UNKNOWN_PTY => TerminalError::NotFound("The agent's terminal".into()),
        codes::PTY_EXITED => {
            TerminalError::Refused("The agent's program has ended: nothing was sent.".into())
        }
        codes::WRITE_TOO_LARGE | codes::FRAME_TOO_LARGE => {
            let bytes = match &error.detail {
                Some(rlxd_client::proto::Detail::Object(d)) => {
                    d.get("bytes").and_then(Value::as_u64).unwrap_or(0) as usize
                }
                _ => 0,
            };
            TerminalError::Refused(too_large("write", bytes.max(MAX_PTY_WRITE + 1)))
        }
        codes::PTY_BUSY => TerminalError::Refused(
            "The agent isn't reading its input: nothing was sent. Try again once it does.".into(),
        ),
        _ => TerminalError::Rlxd(error.message),
    }
}

/// How long the snapshots of a size change must have stopped before the view asks for its
/// history again: rlxd sends one at most every 100 ms while a window's edge is dragged.
const QUIET: Duration = Duration::from_millis(250);
/// The longest a steady run of snapshots puts that off, counted from the run's first.
const CAP: Duration = Duration::from_secs(2);

/// One open view.
struct View {
    pty: PtyId,
    state: Mutex<ViewState>,
    /// Wakes the view's [`refetch`], which waits on `state`, when the view is closed or ended.
    wake: Condvar,
    /// Shuts the stream's connection, so its reader ends.
    closer: Closer,
    /// Its stream has ended (the PTY's program, or the stream): it holds no connection.
    /// Apart from `state`, so [`Shared::holds`] reads it under `inner` alone (lock order).
    over: AtomicBool,
    /// Its refetch threads (tests: there is never more than one at once).
    #[cfg(test)]
    refetchers: Refetchers,
}

/// A view's refetch threads, counted apart from `ViewState::refetching` (the flag that keeps
/// them to one), so a test sees how many ran at once whatever that flag says.
#[cfg(test)]
#[derive(Default)]
struct Refetchers {
    /// Running now.
    live: std::sync::atomic::AtomicUsize,
    /// The most that ever ran at once.
    most: std::sync::atomic::AtomicUsize,
}

impl View {
    /// Closed by the app: nothing more is sent, not even an end, and a pending refetch is
    /// dropped (its thread ends).
    fn close(&self) {
        {
            let mut state = lock(&self.state);
            state.closed = true;
            state.owed = None;
        }
        self.wake.notify_all();
    }
}

/// The view shows a mid-stream snapshot, which has no history: it is owed its screen with
/// history ([`refetch`]).
#[derive(Clone, Copy, Debug)]
struct Owed {
    /// The first snapshot since the view last had its history.
    since: Instant,
    /// The latest.
    last: Instant,
}

impl Owed {
    /// When the history is asked for: once the snapshots have stopped for [`QUIET`], and at
    /// most [`CAP`] after the first.
    fn due(self) -> Instant {
        (self.last + QUIET).min(self.since + CAP)
    }
}

struct ViewState {
    sink: Sink,
    /// Output up to this seq is in the last screen the view was sent.
    after: u64,
    /// The last screen's size, `(cols, rows)`.
    size: (u16, u16),
    carry: Utf8Carry,
    unacked: usize,
    lagging: bool,
    /// Closed by the app: nothing more is sent, not even an end.
    closed: bool,
    /// Its end has been sent.
    ended: bool,
    /// The last screen was a mid-stream snapshot, and no screen with history has come since.
    owed: Option<Owed>,
    /// The view's [`refetch`] thread is running: there is at most one.
    refetching: bool,
}

impl ViewState {
    /// A fresh state for a view that is sent `sink` its events, from a screen at `after` of
    /// `size`.
    fn new(sink: Sink, after: u64, size: (u16, u16)) -> Self {
        Self {
            sink,
            after,
            size,
            carry: Utf8Carry::default(),
            unacked: 0,
            lagging: false,
            closed: false,
            ended: false,
            owed: None,
            refetching: false,
        }
    }

    /// A whole screen with its history (`pty.screen`'s): the view is reset to it, caught up,
    /// and owed nothing.
    fn screen(&mut self, screen: &PtyScreen) {
        if self.closed || self.ended {
            return;
        }
        self.after = screen.seq;
        self.size = (screen.cols, screen.rows);
        self.carry.clear();
        self.unacked = 0;
        self.lagging = false;
        self.owed = None;
        (self.sink)(ViewEvent::Screen {
            cols: screen.cols,
            rows: screen.rows,
            data: screen::seed(screen),
        });
        if screen.exited {
            self.end(screen::ended(
                screen.status,
                screen.signal,
                screen.error.as_deref(),
            ));
        }
    }

    /// A fresh `pty.snapshot` mid-stream: a screen without history. One the view already has
    /// (its seq not past the last screen's, at the same size) is dropped: drawn again it would
    /// only drop the history the view shows. Any other is drawn at once, so the view follows a
    /// new size live, and the view is then owed its history, unless the snapshot ended it.
    /// Returns whether it is owed.
    fn snapshot(&mut self, snapshot: &PtyScreen) -> bool {
        if self.closed || self.ended {
            return false;
        }
        let had = snapshot.seq <= self.after && (snapshot.cols, snapshot.rows) == self.size;
        if had {
            if snapshot.exited {
                self.end(screen::ended(
                    snapshot.status,
                    snapshot.signal,
                    snapshot.error.as_deref(),
                ));
            }
            return false;
        }
        let since = self.owed.map(|owed| owed.since);
        self.screen(snapshot);
        if self.ended {
            return false;
        }
        let now = Instant::now();
        self.owed = Some(Owed {
            since: since.unwrap_or(now),
            last: now,
        });
        true
    }

    /// Output the PTY wrote, unless the last screen has it or the view is behind. Returns
    /// whether the view fell behind with nothing to acknowledge, so it needs a screen now.
    fn output(&mut self, seq: u64, bytes: &[u8]) -> bool {
        if self.closed || self.ended || self.lagging || seq <= self.after {
            return false;
        }
        let text = self.carry.push(bytes);
        if text.is_empty() {
            return false;
        }
        // Counted as the UI counts what it wrote, UTF-16 code units, and only what is sent.
        let units = text.encode_utf16().count();
        if self.unacked + units > HIGH_WATER {
            self.lagging = true;
            self.carry.clear();
            return self.unacked == 0;
        }
        self.unacked += units;
        (self.sink)(ViewEvent::Output { data: text });
        false
    }

    /// The view's end, with its reason: a pending refetch is dropped.
    fn end(&mut self, reason: String) {
        if self.closed || self.ended {
            return;
        }
        self.ended = true;
        self.owed = None;
        (self.sink)(ViewEvent::Ended { reason });
    }
}

#[derive(Default)]
struct Inner {
    views: HashMap<ViewId, Arc<View>>,
    next_view: ViewId,
}

/// What the views' readers share with the backend.
struct Shared {
    home: Option<Home>,
    /// The request connection: held only while [`Shared::holds`].
    control: Mutex<Option<Conn>>,
    inner: Mutex<Inner>,
}

impl Shared {
    fn home(&self) -> Result<&Home, TerminalError> {
        self.home
            .as_ref()
            .ok_or_else(|| TerminalError::Unavailable(NO_HOME.into()))
    }

    /// Whether a connection may be held: a view whose stream hasn't ended is open.
    fn holds(&self) -> bool {
        lock(&self.inner)
            .views
            .values()
            .any(|v| !v.over.load(Ordering::SeqCst))
    }

    /// `view`'s stream has ended: its connection is shut (the closer's handle would keep it
    /// open until the view closes), and the request connection is let go of unless another
    /// view holds it.
    fn over(&self, view: &View) {
        view.closer.close();
        view.over.store(true, Ordering::SeqCst);
        self.release();
    }

    /// One request on the request connection, opened if it isn't (and closed again after, if
    /// nothing holds it). Lock order: a view's state, then this connection, then `inner`.
    fn call(&self, method: &str, params: Params) -> Result<Data, TerminalError> {
        let method = Method::new(method)?;
        let home = self.home()?;
        let mut control = lock(&self.control);
        if control.is_none() {
            // Its replies are limited from its hello on (Conn::open).
            *control = Some(Conn::open(home)?);
        }
        let answer = match control.as_mut() {
            Some(conn) => conn.request(method, params),
            None => return Err(TerminalError::Rlxd("no connection".into())),
        };
        if matches!(answer, Err(Refusal::Failed(_))) || !self.holds() {
            // Broken (opened again on the next call), or nothing holds it: let it go.
            *control = None;
        }
        answer.map_err(|refusal| match refusal {
            Refusal::Said(error) => refused(error),
            Refusal::Failed(error) => error,
        })
    }

    /// `pty_id`'s screen with [`screen::SEED_HISTORY`] lines of history.
    fn screen(&self, pty: &PtyId) -> Result<PtyScreen, TerminalError> {
        let data = self.call("pty.screen", screen_params(pty)?)?;
        read(data)
    }

    /// Lets the request connection go when nothing holds it.
    fn release(&self) {
        if !self.holds() {
            lock(&self.control).take();
        }
    }

    /// Asks for `view`'s screen again, and sends it: the view is caught up from there.
    fn resync(&self, view: &View) -> Result<(), TerminalError> {
        let mut state = lock(&view.state);
        if state.closed || state.ended {
            return Ok(());
        }
        // Held across the request, so the reader drops output the screen has (by its seq) and
        // sends what comes after it.
        let screen = self.screen(&view.pty)?;
        state.screen(&screen);
        Ok(())
    }
}

/// `pty.screen`'s params for `pty`: the screen with [`screen::SEED_HISTORY`] lines of history,
/// asked for whole, as tmux's seed captures a pane. `keep_trailing_spaces` (rlx 0.11.0 #92)
/// keeps each row's trailing spaces, as `capture-pane -e -p -N` does, so a cell an SGR
/// coloured at a row's end isn't dropped; `include_modes` (#95) adds the modes the program set
/// and the main screen under an alternate one ([`screen::seed`]). An rlxd from before them
/// ignores both. Never `limit`: it keeps only the FIRST rows of what would be printed, so a
/// view (opened, resynced or refetched) would get its oldest history and not its screen.
fn screen_params(pty: &PtyId) -> Result<Params, TerminalError> {
    let params = PtyScreenParams::new(pty.as_str())
        .map_err(|e| TerminalError::Rlxd(format!("pty.screen: {e}")))?
        .with_scrollback(screen::SEED_HISTORY)
        .with_keep_trailing_spaces(true)
        .with_include_modes(true);
    params_of("pty.screen", &params)
}

/// `pty.subscribe`'s params for a view of `pty`: it may type (`read_only: false`), and every
/// snapshot of its stream (the first, and each after output it missed) is asked for whole, as
/// [`screen_params`] asks.
fn subscribe_params(pty: &PtyId) -> Result<Params, TerminalError> {
    let params = PtySubscribeParams::new(pty.as_str(), false)
        .map_err(|e| TerminalError::Rlxd(format!("pty.subscribe: {e}")))?
        .with_keep_trailing_spaces(true)
        .with_include_modes(true);
    params_of("pty.subscribe", &params)
}

/// `pty.resize`'s params: the explicit Fit, a person's click, which always works. A plain
/// resize, exactly `{pty_id, cols, rows}`: never `unless_owned` (which leaves a size another
/// client owns alone), and the app never claims a size (`pty.claim_size` is off the allowlist).
fn resize_params(pty: &PtyId, cols: u16, rows: u16) -> Result<Params, TerminalError> {
    let params = PtyResizeParams::new(pty.as_str(), cols.clamp(10, 1000), rows.clamp(4, 1000))
        .map_err(|e| TerminalError::Rlxd(format!("pty.resize: {e}")))?;
    params_of("pty.resize", &params)
}

/// rlxd-proto's params for `method`, as a request's.
fn params_of<T: serde::Serialize>(method: &str, params: &T) -> Result<Params, TerminalError> {
    match serde_json::to_value(params) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(TerminalError::Rlxd(format!(
            "{method}: its params could not be written"
        ))),
    }
}

/// A reply's or an event's data, read as rlxd-proto's type (which checks it).
fn read<T: serde::de::DeserializeOwned>(data: Data) -> Result<T, TerminalError> {
    serde_json::from_value(Value::Object(data))
        .map_err(|e| TerminalError::Rlxd(format!("rlxd sent what this app can't read: {e}")))
}

/// What a view's reader does with one event of its stream.
#[derive(Debug, PartialEq, Eq)]
enum Step {
    Go,
    /// A snapshot was drawn: the view is owed its history ([`refetch_later`]).
    Refetch,
    /// Output was lost: the view needs a screen.
    Resync,
    /// Nothing more will come.
    End(String),
}

fn step(view: &View, event: Event) -> Step {
    match event.r#type.as_str() {
        event_types::PTY_SNAPSHOT => match read::<PtyScreen>(event.data) {
            Ok(snapshot) => {
                let mut state = lock(&view.state);
                let owed = state.snapshot(&snapshot);
                if state.ended {
                    Step::End(String::new())
                } else if owed {
                    Step::Refetch
                } else {
                    Step::Go
                }
            }
            Err(error) => Step::End(error.to_string()),
        },
        event_types::PTY_OUTPUT => match read::<PtyOutput>(event.data) {
            Ok(output) => {
                let bytes = rlxd_client::proto::b64::decode(&output.bytes_b64).unwrap_or_default();
                if lock(&view.state).output(event.seq, &bytes) {
                    Step::Resync
                } else {
                    Step::Go
                }
            }
            Err(_) => Step::Resync,
        },
        event_types::PTY_EXITED => match read::<PtyExited>(event.data) {
            Ok(exited) => Step::End(screen::ended(
                Some(exited.status),
                exited.signal,
                exited.error.as_deref(),
            )),
            Err(_) => Step::End(screen::ended(None, None, None)),
        },
        // rlxd sends a pty stream a fresh snapshot instead of a gap, but a gap means output
        // was lost all the same.
        event_types::DAEMON_GAP => Step::Resync,
        // pty.resized (a pty.subscribe stream is sent the snapshot instead), and any event or
        // key this app doesn't know: nothing changes.
        _ => Step::Go,
    }
}

/// Where a view's [`refetch`] gets its screen with history: rlxd's `pty.screen`
/// ([`from_rlxd`]), or a test's.
type Fetch = Box<dyn Fn(&PtyId) -> Result<PtyScreen, TerminalError> + Send>;

/// `pty.screen` with history ([`Shared::screen`]), on the backend's request connection while
/// the backend lives.
fn from_rlxd(shared: Weak<Shared>) -> Fetch {
    Box::new(move |pty| match shared.upgrade() {
        Some(shared) => shared.screen(pty),
        None => Err(TerminalError::Rlxd("the view's backend has closed".into())),
    })
}

/// Starts `view`'s [`refetch`] when the view is owed its history and none runs: at most one
/// per view, so its `pty.screen` requests never pile up.
fn refetch_later(view: &Arc<View>, fetch: impl FnOnce() -> Fetch) {
    {
        let mut state = lock(&view.state);
        if state.refetching || state.owed.is_none() || state.closed || state.ended {
            return;
        }
        state.refetching = true;
    }
    let fetch = fetch();
    let refetcher = view.clone();
    let spawned = std::thread::Builder::new()
        .name("rlxd-pty-refetch".into())
        .spawn(move || {
            #[cfg(test)]
            {
                let live = refetcher.refetchers.live.fetch_add(1, Ordering::SeqCst) + 1;
                refetcher.refetchers.most.fetch_max(live, Ordering::SeqCst);
            }
            refetch(&refetcher, &*fetch);
            #[cfg(test)]
            refetcher.refetchers.live.fetch_sub(1, Ordering::SeqCst);
        });
    if spawned.is_err() {
        // As a refetch that failed: the snapshot stays, and the view goes on.
        let mut state = lock(&view.state);
        state.refetching = false;
        state.owed = None;
    }
}

/// A view's refetch: it waits until the history it is owed is due ([`Owed::due`]; the wait
/// starts over while snapshots keep coming), then redraws the view once from `fetch`, as a
/// resync does, holding the view's state across the request (output the screen has is dropped,
/// and what comes after it drawn once). It ends as soon as nothing is owed: a screen with
/// history came meanwhile (a resync, Fit's), or the view was closed or ended, which wake it.
///
/// A view that fell behind is owed nothing more here: the resync it gets once it has
/// acknowledged what it was sent has the history. A request that fails, or a screen older than
/// the view's, leaves the snapshot, and the view goes on.
fn refetch(view: &View, fetch: &dyn Fn(&PtyId) -> Result<PtyScreen, TerminalError>) {
    let mut state = lock(&view.state);
    loop {
        if state.closed || state.ended {
            break;
        }
        let Some(owed) = state.owed else {
            break;
        };
        let now = Instant::now();
        let due = owed.due();
        if now < due {
            state = match view.wake.wait_timeout(state, due - now) {
                Ok((state, _)) => state,
                Err(poisoned) => poisoned.into_inner().0,
            };
            continue;
        }
        state.owed = None;
        if state.lagging {
            continue;
        }
        if let Ok(screen) = fetch(&view.pty)
            && screen.seq >= state.after
        {
            state.screen(&screen);
        }
    }
    state.owed = None;
    state.refetching = false;
}

/// A view's reader: its stream's events until it ends or the view is closed. It never waits
/// on the view (sinks don't block), so rlxd never sees this app as a slow client. Ended, it
/// holds no connection ([`Shared::over`]), though the view stays open until the app closes it;
/// a pending refetch ends with it.
fn follow(conn: Conn, view: Arc<View>, shared: Weak<Shared>) {
    read_stream(conn, &view, &shared);
    view.wake.notify_all();
    if let Some(shared) = shared.upgrade() {
        shared.over(&view);
    }
}

/// [`follow`]'s loop: the stream's events, until it ends (the view is sent its end) or the
/// view is closed.
fn read_stream(mut conn: Conn, view: &Arc<View>, shared: &Weak<Shared>) {
    let reason = loop {
        let frame = conn.read();
        if lock(&view.state).closed {
            return;
        }
        match frame {
            Err(error) => break error.to_string(),
            // The subscribe's reply ends the stream: the PTY was killed, or rlxd stopped.
            Ok(Frame::Reply(_)) => {
                break "The agent's terminal is gone: its PTY was closed, or rlxd stopped."
                    .to_owned();
            }
            Ok(Frame::Event(event)) => match step(view, event) {
                Step::Go => {}
                Step::Refetch => refetch_later(view, || from_rlxd(shared.clone())),
                Step::End(reason) => break reason,
                Step::Resync => {
                    let Some(shared) = shared.upgrade() else {
                        return;
                    };
                    if let Err(error) = shared.resync(view) {
                        break error.to_string();
                    }
                }
            },
        }
    };
    lock(&view.state).end(reason);
}

/// The rlxd backend over one home's rlxd.
pub struct RlxdBackend {
    shared: Arc<Shared>,
}

impl RlxdBackend {
    /// A backend for the rlxd serving `home` (the one home resolver's, [`super::home`]).
    /// Connects to nothing until it is asked.
    pub fn new(home: Option<PathBuf>) -> Self {
        Self {
            shared: Arc::new(Shared {
                home: home.map(Home::at),
                control: Mutex::new(None),
                inner: Mutex::new(Inner {
                    next_view: 1,
                    ..Inner::default()
                }),
            }),
        }
    }

    /// Whether the request connection is open (tests).
    pub fn connected(&self) -> bool {
        lock(&self.shared.control).is_some()
    }

    fn view(&self, view: ViewId) -> Result<Arc<View>, TerminalError> {
        lock(&self.shared.inner)
            .views
            .get(&view)
            .cloned()
            .ok_or_else(|| TerminalError::NotFound(format!("view {view}")))
    }
}

impl TerminalBackend for RlxdBackend {
    type Target = PtyTarget;
    type Pane = PtyInfo;

    fn status(&self) -> Status {
        match self.shared.call("status", Params::new()) {
            Ok(_) => Status::Ready,
            Err(error) => Status::Unavailable {
                reason: error.to_string(),
            },
        }
    }

    fn list_panes(&self) -> Result<Vec<PtyInfo>, TerminalError> {
        let data = self.shared.call("pty.list", Params::new())?;
        Ok(read::<PtyList>(data)?.ptys)
    }

    fn open(&self, target: &PtyTarget, sink: Sink) -> Result<ViewId, TerminalError> {
        let home = self.shared.home()?;
        let pty = target.pty_id.clone();
        // The stream's own connection: one stream per connection. Its replies are limited from
        // its hello on (Conn::open), and its first frame comes at once (the snapshot, or the
        // refusal): a wedged rlxd isn't waited on for ever. After it, the stream waits as long
        // as the PTY is quiet.
        let mut stream = Conn::open(home)?;
        let subscribe = Method::new("pty.subscribe")?;
        stream.send(subscribe, subscribe_params(&pty)?)?;
        let snapshot: PtyScreen = match stream.read()? {
            Frame::Event(event) if event.r#type == event_types::PTY_SNAPSHOT => read(event.data)?,
            Frame::Reply(envelope) => {
                return Err(match envelope.outcome {
                    rlxd_client::proto::Outcome::Err { error, .. } => refused(error),
                    // Ended before it began: the PTY is gone.
                    rlxd_client::proto::Outcome::Ok { .. } => {
                        TerminalError::NotFound("The agent's terminal".into())
                    }
                });
            }
            Frame::Event(event) => {
                return Err(TerminalError::Rlxd(format!(
                    "rlxd began the stream with {}",
                    event.r#type
                )));
            }
        };
        stream.limit_replies(false);
        let view = Arc::new(View {
            pty: pty.clone(),
            closer: stream.closer(),
            over: AtomicBool::new(false),
            wake: Condvar::new(),
            #[cfg(test)]
            refetchers: Refetchers::default(),
            state: Mutex::new(ViewState::new(
                sink,
                snapshot.seq,
                (snapshot.cols, snapshot.rows),
            )),
        });
        let id = {
            let mut inner = lock(&self.shared.inner);
            let id = inner.next_view;
            inner.next_view += 1;
            inner.views.insert(id, view.clone());
            id
        };
        // The first screen has its history, as tmux's view's does; the stream's own snapshot
        // stands in when that can't be had (a history too long for one line).
        {
            let mut state = lock(&view.state);
            let screen = match self.shared.screen(&pty) {
                Ok(screen) if screen.seq >= snapshot.seq => screen,
                _ => snapshot,
            };
            state.screen(&screen);
        }
        if lock(&view.state).ended {
            // Its program had ended: nothing more will come, so neither connection is held.
            self.shared.over(&view);
            return Ok(id);
        }
        let shared = Arc::downgrade(&self.shared);
        let reader = view.clone();
        std::thread::Builder::new()
            .name("rlxd-pty-read".into())
            .spawn(move || follow(stream, reader, shared))
            .map_err(|e| TerminalError::Rlxd(format!("no reader thread: {e}")))?;
        Ok(id)
    }

    fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError> {
        let pty = self.view(view)?.pty.clone();
        let (field, value, what, bytes) = match input {
            Input::Text { data } => {
                let bytes = data.len();
                ("text", Value::String(data), "text", bytes)
            }
            Input::Bytes { data } => {
                let text = String::from_utf8(data).map_err(|_| {
                    TerminalError::Refused(
                        "rlxd takes typed text, and these bytes aren't: nothing was sent.".into(),
                    )
                })?;
                let bytes = text.len();
                ("text", Value::String(text), "text", bytes)
            }
            Input::Key { name } => {
                if !is_key_name(&name) || check_pty_key_name("keys", &name).is_err() {
                    return Err(TerminalError::Refused(format!(
                        "{name:?} is not a key name"
                    )));
                }
                let bytes = name.len();
                ("keys", json!([name]), "key", bytes)
            }
            Input::Paste { data } => {
                let bytes = data.len();
                ("paste", Value::String(data), "paste", bytes)
            }
        };
        // rlxd counts UTF-8 bytes; exactly MAX_PTY_WRITE passes. Never split: a split paste is
        // two pastes, and a split write could tear a character or a sequence.
        if bytes > MAX_PTY_WRITE {
            return Err(TerminalError::Refused(too_large(what, bytes)));
        }
        if bytes == 0 {
            return Ok(());
        }
        let mut params = Params::new();
        params.insert("pty_id".into(), Value::String(pty.as_str().to_owned()));
        params.insert(field.into(), value);
        self.shared.call("pty.write", params).map(|_| ())
    }

    fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let view = self.view(view)?;
        self.shared
            .call("pty.resize", resize_params(&view.pty, cols, rows)?)?;
        // The view follows: a fresh screen at the new size, with its history. rlxd also sends
        // the stream a snapshot of the new size (an older one sends none). One that lands
        // before this screen is drawn, and this screen then pays what it owed. Of one that
        // lands after it: a snapshot rlxd took before this screen is dropped; one it took
        // after (its seq past this screen's) is drawn, then redrawn with history
        // (ViewState::snapshot).
        self.shared.resync(&view)
    }

    fn ack(&self, view: ViewId, bytes: usize) {
        let Ok(view) = self.view(view) else { return };
        let caught_up = {
            let mut state = lock(&view.state);
            state.unacked = state.unacked.saturating_sub(bytes);
            state.lagging && state.unacked == 0
        };
        if caught_up {
            let _ = self.shared.resync(&view);
        }
    }

    fn close(&self, view: ViewId) {
        let Some(view) = lock(&self.shared.inner).views.remove(&view) else {
            return;
        };
        view.close();
        // Its stream's connection closes; rlxd and the PTY go on as they were.
        view.closer.close();
        self.shared.release();
    }
}

impl Drop for RlxdBackend {
    fn drop(&mut self) {
        let views: Vec<Arc<View>> = lock(&self.shared.inner)
            .views
            .drain()
            .map(|(_, v)| v)
            .collect();
        for view in views {
            view.close();
            view.closer.close();
        }
        lock(&self.shared.control).take();
    }
}

#[cfg(test)]
mod unit_tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn both_screen_requests_ask_for_trailing_spaces_and_modes() {
        let pty = PtyId::parse(ID).unwrap();
        assert_eq!(
            Value::Object(screen_params(&pty).unwrap()),
            json!({"pty_id": ID, "scrollback": 2000, "keep_trailing_spaces": true, "include_modes": true})
        );
        assert_eq!(
            Value::Object(subscribe_params(&pty).unwrap()),
            json!({"pty_id": ID, "read_only": false, "keep_trailing_spaces": true, "include_modes": true})
        );
    }

    #[test]
    fn fit_is_a_plain_resize_never_unless_owned() {
        let pty = PtyId::parse(ID).unwrap();
        assert_eq!(
            Value::Object(resize_params(&pty, 100, 30).unwrap()),
            json!({"pty_id": ID, "cols": 100, "rows": 30})
        );
        // Clamped to what rlxd takes, and what a view can show.
        assert_eq!(
            Value::Object(resize_params(&pty, 2, 1).unwrap()),
            json!({"pty_id": ID, "cols": 10, "rows": 4})
        );
        assert_eq!(
            Value::Object(resize_params(&pty, 5000, 5000).unwrap()),
            json!({"pty_id": ID, "cols": 1000, "rows": 1000})
        );
    }

    /// A view whose last screen is at `after`, 80x24.
    fn view(after: u64) -> (Arc<View>, mpsc::Receiver<ViewEvent>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sink: Sink = Arc::new(move |e| {
            let _ = lock(&tx).send(e);
        });
        let view = Arc::new(View {
            pty: PtyId::parse("0123456789abcdef0123456789abcdef").unwrap(),
            closer: Closer::none(),
            over: AtomicBool::new(false),
            wake: Condvar::new(),
            #[cfg(test)]
            refetchers: Refetchers::default(),
            state: Mutex::new(ViewState::new(sink, after, (80, 24))),
        });
        (view, rx)
    }

    fn event(seq: u64, kind: &str, data: Value) -> Event {
        serde_json::from_value(json!({
            "schema_version": 1, "seq": seq, "time": "2026-12-07T10:00:00.000Z",
            "topic": kind.split('.').next().unwrap(), "type": kind, "data": data
        }))
        .unwrap()
    }

    const ID: &str = "0123456789abcdef0123456789abcdef";

    fn output(seq: u64, text: &str) -> Event {
        let b64 = rlxd_client::proto::b64::encode(text.as_bytes());
        event(seq, "pty.output", json!({"pty_id": ID, "bytes_b64": b64}))
    }

    fn snapshot(seq: u64, text: &str, exited: bool) -> Event {
        let mut data = json!({
            "pty_id": ID, "text": text, "cursor": {"x": 0, "y": 0, "visible": true},
            "cols": 80, "rows": 24, "alternate": false, "history": 0, "exited": exited,
            "seq": seq
        });
        if exited {
            data["status"] = json!(0);
        }
        event(seq, "pty.snapshot", data)
    }

    #[test]
    fn output_a_screen_already_has_is_dropped() {
        let (v, rx) = view(10);
        assert_eq!(step(&v, output(9, "old")), Step::Go);
        assert_eq!(step(&v, output(10, "old")), Step::Go);
        assert_eq!(step(&v, output(11, "new")), Step::Go);
        assert_eq!(
            rx.try_recv().unwrap(),
            ViewEvent::Output { data: "new".into() }
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn a_fresh_snapshot_mid_stream_is_a_new_screen_and_the_view_goes_on_from_it() {
        let (v, rx) = view(10);
        lock(&v.state).lagging = true;
        lock(&v.state).unacked = 99;
        assert_eq!(
            step(&v, snapshot(20, "after a slow patch\n", false)),
            Step::Refetch
        );
        assert!(
            matches!(rx.try_recv().unwrap(), ViewEvent::Screen { cols: 80, rows: 24, ref data } if data.starts_with("after a slow patch"))
        );
        let s = lock(&v.state);
        assert_eq!((s.after, s.unacked, s.lagging), (20, 0, false));
        drop(s);
        assert_eq!(step(&v, output(20, "in it")), Step::Go);
        assert_eq!(step(&v, output(21, "after")), Step::Go);
        assert_eq!(
            rx.try_recv().unwrap(),
            ViewEvent::Output {
                data: "after".into()
            }
        );
    }

    #[test]
    fn a_snapshot_mid_stream_redraws_with_the_modes_it_carries() {
        // rlxd's own catch-up for a stream that lagged: the stream asked for modes, so its
        // snapshot has them, and the view is redrawn into them.
        let (v, rx) = view(0);
        let mut data = json!({
            "pty_id": ID, "text": "x\n", "cursor": {"x": 1, "y": 0, "visible": true},
            "cols": 80, "rows": 24, "alternate": false, "history": 0, "exited": false,
            "seq": 9, "main_screen": null,
            "modes": {
                "scroll_region": [0, 23], "wrap": true, "insert": false, "origin": false,
                "cursor_keys_app": true, "keypad_app": false,
                "mouse": {"standard": true, "button": false, "any": false, "sgr": true, "utf8": false},
                "bracketed_paste": true, "focus_events": false, "extended_keys": 0
            }
        });
        assert_eq!(
            step(&v, event(9, "pty.snapshot", data.take())),
            Step::Refetch
        );
        let Ok(ViewEvent::Screen { data, .. }) = rx.try_recv() else {
            panic!("a screen");
        };
        assert_eq!(data, "x\x1b[0m\x1b[?1h\x1b[?1000h\x1b[?1006h\x1b[1;2H");
    }

    #[test]
    fn an_exit_or_an_exited_snapshot_ends_the_view() {
        let (v, _rx) = view(0);
        let exited = event(5, "pty.exited", json!({"pty_id": ID, "status": 3}));
        assert_eq!(
            step(&v, exited),
            Step::End("The agent's program ended (exit status 3).".into())
        );
        let (v, rx) = view(0);
        assert!(matches!(step(&v, snapshot(5, "bye\n", true)), Step::End(_)));
        assert!(matches!(rx.try_recv().unwrap(), ViewEvent::Screen { .. }));
        assert!(matches!(rx.try_recv().unwrap(), ViewEvent::Ended { .. }));
    }

    #[test]
    fn a_pty_gap_asks_for_a_screen() {
        let (v, _rx) = view(0);
        let gap = event(
            7,
            "daemon.gap",
            json!({"from": 3, "to": 7, "topics": ["pty"]}),
        );
        assert_eq!(step(&v, gap), Step::Resync);
    }

    #[test]
    fn a_view_behind_is_sent_nothing_more_until_it_catches_up() {
        let (v, rx) = view(0);
        lock(&v.state).unacked = HIGH_WATER - 2;
        // Over the mark with output to acknowledge: nothing sent, and it waits for its acks.
        assert_eq!(step(&v, output(1, "four")), Step::Go);
        assert!(lock(&v.state).lagging);
        assert_eq!(step(&v, output(2, "more")), Step::Go);
        assert!(rx.try_recv().is_err());
        // Over the mark with nothing to acknowledge: it needs a screen now.
        let (v, _rx) = view(0);
        let big = "x".repeat(HIGH_WATER + 1);
        assert_eq!(step(&v, output(1, &big)), Step::Resync);
    }

    #[test]
    fn a_closed_view_is_sent_nothing() {
        let (v, rx) = view(0);
        lock(&v.state).closed = true;
        assert_eq!(step(&v, output(1, "x")), Step::Go);
        lock(&v.state).end("gone".into());
        assert!(rx.try_recv().is_err());
    }

    /// A snapshot of `cols` x `rows` at `seq`, as rlxd sends a stream when the PTY's size
    /// changes: no history.
    fn sized(seq: u64, cols: u16, rows: u16) -> Event {
        let data = json!({
            "pty_id": ID, "text": format!("now {seq}\n"), "cursor": {"x": 0, "y": 1, "visible": true},
            "cols": cols, "rows": rows, "alternate": false, "history": 40, "exited": false,
            "seq": seq
        });
        event(seq, "pty.snapshot", data)
    }

    /// `pty.screen`'s reply with history, at `seq`, `cols` x `rows`.
    fn with_history(seq: u64, cols: u16, rows: u16) -> PtyScreen {
        serde_json::from_value(json!({
            "pty_id": ID, "text": format!("history 1\nhistory 2\nnow {seq}\n"),
            "cursor": {"x": 0, "y": 1, "visible": true}, "cols": cols, "rows": rows,
            "alternate": false, "history": 2, "exited": false, "seq": seq
        }))
        .unwrap()
    }

    /// A stand-in for rlxd's `pty.screen` with history: it answers with the PTY as the last
    /// snapshot fed showed it (its seq and size), its history above, and counts the asks.
    #[derive(Clone)]
    struct Fake {
        pty: Arc<Mutex<(u64, u16, u16)>>,
        asked: Arc<Mutex<Vec<Instant>>>,
        fails: Arc<AtomicBool>,
    }

    impl Fake {
        fn new(seq: u64) -> Self {
            Self {
                pty: Arc::new(Mutex::new((seq, 80, 24))),
                asked: Arc::default(),
                fails: Arc::default(),
            }
        }

        fn fetch(&self) -> Fetch {
            let me = self.clone();
            Box::new(move |_| {
                lock(&me.asked).push(Instant::now());
                if me.fails.load(Ordering::SeqCst) {
                    return Err(TerminalError::Rlxd("rlxd did not answer".into()));
                }
                let (seq, cols, rows) = *lock(&me.pty);
                Ok(with_history(seq, cols, rows))
            })
        }

        fn asked(&self) -> Vec<Instant> {
            lock(&self.asked).clone()
        }

        /// One event of the stream, as the view's reader takes it ([`read_stream`]): a
        /// snapshot also tells the stand-in what the PTY now is, before the view has it, as
        /// rlxd's PTY is ahead of its stream (a refetch meanwhile gets that screen).
        fn feed(&self, view: &Arc<View>, event: Event) -> Step {
            if event.r#type == "pty.snapshot" {
                let d = &event.data;
                let size = |k: &str| d[k].as_u64().unwrap() as u16;
                *lock(&self.pty) = (event.seq, size("cols"), size("rows"));
            }
            let step = step(view, event);
            if step == Step::Refetch {
                refetch_later(view, || self.fetch());
            }
            step
        }
    }

    /// The screens a view was sent, as (cols, rows, with history), and whether it ended.
    fn screens(rx: &mpsc::Receiver<ViewEvent>) -> (Vec<(u16, u16, bool)>, bool) {
        let mut screens = Vec::new();
        let mut ended = false;
        while let Ok(event) = rx.try_recv() {
            match event {
                ViewEvent::Screen { cols, rows, data } => {
                    screens.push((cols, rows, data.contains("history 1")));
                }
                ViewEvent::Ended { .. } => ended = true,
                ViewEvent::Output { .. } => {}
            }
        }
        (screens, ended)
    }

    /// Waits until `view`'s refetch thread has ended, or fails after `limit`.
    fn refetch_ends(view: &View, limit: Duration) {
        let start = Instant::now();
        while lock(&view.state).refetching {
            assert!(
                start.elapsed() < limit,
                "the refetch thread is still running"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_snapshot_mid_stream_is_drawn_then_redrawn_with_history_once_the_snapshots_stop() {
        let (v, rx) = view(10);
        let fake = Fake::new(10);
        let start = Instant::now();
        assert_eq!(fake.feed(&v, sized(20, 100, 30)), Step::Refetch);
        // Drawn at once, at its size, without history; nothing asked yet.
        assert_eq!(screens(&rx), (vec![(100, 30, false)], false));
        assert!(fake.asked().is_empty());
        // Once the snapshots have stopped for QUIET: redrawn once, with history.
        let Ok(ViewEvent::Screen { cols, rows, data }) = rx.recv_timeout(CAP) else {
            panic!("no redraw with history");
        };
        assert_eq!((cols, rows), (100, 30));
        assert!(data.starts_with("history 1"), "{data:?}");
        let asked = fake.asked();
        assert_eq!(asked.len(), 1);
        assert!(
            asked[0] - start >= QUIET,
            "asked after {:?}",
            asked[0] - start
        );
        refetch_ends(&v, Duration::from_secs(1));
        // From the screen's seq on, as ever: output it has is dropped, what follows is drawn.
        assert_eq!(fake.feed(&v, output(20, "in it")), Step::Go);
        assert_eq!(fake.feed(&v, output(21, "after")), Step::Go);
        assert_eq!(
            rx.try_recv().unwrap(),
            ViewEvent::Output {
                data: "after".into()
            }
        );
        std::thread::sleep(QUIET * 2);
        assert_eq!(fake.asked().len(), 1, "one refetch only");
        assert!(rx.try_recv().is_err());
    }

    /// How many times a timed run is tried before its test fails for want of one the machine
    /// didn't stretch.
    const TRIES: usize = 5;

    /// Feeds snapshots `make(1)`, `make(2)`, … to `view`, one every `every` by the clock (so a
    /// slow feed shortens the next wait instead of stretching the run), while `more(fed, since
    /// the start)` says so; each is owed its history, unless a refetch already showed it. Returns when each feed started, or `None`
    /// when the machine stretched the run: two feeds QUIET or more apart, from the start of one
    /// to the end of the next, so a refetch may have come due between them, and the run can't
    /// show what it is meant to.
    fn paced(
        fake: &Fake,
        view: &Arc<View>,
        every: Duration,
        more: impl Fn(u32, Duration) -> bool,
        make: impl Fn(u32) -> Event,
    ) -> Option<Vec<Instant>> {
        let start = Instant::now();
        let mut starts: Vec<Instant> = Vec::new();
        let mut stretched = false;
        let mut fed = 0;
        while more(fed, start.elapsed()) {
            std::thread::sleep((start + every * fed).saturating_duration_since(Instant::now()));
            fed += 1;
            let began = Instant::now();
            let snapshot = make(fed);
            let seq = snapshot.seq;
            let step = fake.feed(view, snapshot);
            // Owed its history; or dropped as one the view already has, when a refetch took
            // the PTY's screen (the stand-in's PTY is ahead of the stream, as rlxd's is) while
            // this snapshot waited for the view.
            assert!(
                step == Step::Refetch || (step == Step::Go && lock(&view.state).after >= seq),
                "{step:?} for the snapshot at {seq}"
            );
            stretched |= starts.last().is_some_and(|prev| prev.elapsed() >= QUIET);
            starts.push(began);
        }
        (!stretched).then_some(starts)
    }

    /// Runs `attempt` until a run of it isn't stretched (it returns `Some`, having checked
    /// what it checks), at most [`TRIES`] times; when none was, the test fails and says so: it
    /// never passes without checking.
    fn unstretched(what: &str, attempt: impl Fn() -> Option<()>) {
        for _ in 0..TRIES {
            if attempt().is_some() {
                return;
            }
        }
        panic!(
            "{what}: the machine stretched all {TRIES} runs (two feeds QUIET or more apart), \
             so none could be checked"
        );
    }

    #[test]
    fn ten_snapshots_in_a_second_make_one_refetch() {
        unstretched("ten snapshots in a second", || {
            let (v, rx) = view(0);
            let fake = Fake::new(0);
            // A drag: ten sizes, one every 60 ms (rlxd sends at most one every 100 ms).
            let drag = paced(
                &fake,
                &v,
                Duration::from_millis(60),
                |fed, _| fed < 10,
                |i| {
                    let i = i as u16;
                    sized(u64::from(i) * 3, 80 + i, 24 + i)
                },
            );
            // Stretched, or so long that the cap could come before the quiet time: tried again.
            let Some(drag) = drag.filter(|d| d[0].elapsed() < CAP - QUIET) else {
                v.close();
                return None;
            };
            let last = *drag.last().unwrap();
            refetch_ends(&v, CAP);
            std::thread::sleep(QUIET * 2);
            // One refetch, once the drag had been quiet for QUIET: none during it.
            let asked = fake.asked();
            assert_eq!(asked.len(), 1, "{} refetches", asked.len());
            assert!(asked[0] >= last + QUIET, "asked during the drag");
            // By one thread: never two at once.
            assert_eq!(v.refetchers.most.load(Ordering::SeqCst), 1);
            let (shown, ended) = screens(&rx);
            assert!(!ended);
            // Each snapshot drawn as it came, then the last size once more, with history.
            assert_eq!(shown.len(), 11, "{shown:?}");
            assert!(shown[..10].iter().all(|s| !s.2));
            assert_eq!(shown[10], (90, 34, true));
            v.close();
            Some(())
        });
    }

    #[test]
    fn a_run_of_snapshots_that_never_stops_still_refetches_at_the_cap() {
        unstretched("a run that never stops", || {
            let (v, rx) = view(0);
            let fake = Fake::new(0);
            // One every 50 ms for well past the cap: never quiet for QUIET.
            let run = paced(
                &fake,
                &v,
                Duration::from_millis(50),
                |_, since| since < CAP + Duration::from_millis(800),
                |seq| sized(u64::from(seq), 80 + (seq % 2) as u16, 24),
            );
            let Some(run) = run else {
                v.close();
                return None;
            };
            let (first, last) = (run[0], *run.last().unwrap());
            // One refetch while the snapshots kept coming, and not before the cap.
            let during: Vec<Instant> = fake.asked().into_iter().filter(|at| *at < last).collect();
            assert_eq!(during.len(), 1, "one refetch during the run, at the cap");
            let at = during[0] - first;
            assert!(at >= CAP, "refetched after {at:?}");
            // The run stops: the snapshots since the cap's refetch are redrawn with history once.
            refetch_ends(&v, CAP);
            assert_eq!(fake.asked().len(), 2);
            let (shown, _) = screens(&rx);
            assert!(shown.last().unwrap().2, "the last screen has history");
            v.close();
            Some(())
        });
    }

    #[test]
    fn a_view_closed_or_ended_while_its_refetch_waits_makes_none() {
        // Closed: the refetch's thread ends at once, and asks nothing.
        let (v, rx) = view(0);
        let fake = Fake::new(0);
        assert_eq!(fake.feed(&v, sized(5, 100, 30)), Step::Refetch);
        assert!(lock(&v.state).refetching);
        v.close();
        refetch_ends(&v, QUIET / 2);
        std::thread::sleep(QUIET * 2);
        assert!(fake.asked().is_empty());
        assert_eq!(screens(&rx), (vec![(100, 30, false)], false));

        // Ended (the PTY's exit on the stream): the same.
        let (v, rx) = view(0);
        let fake = Fake::new(0);
        assert_eq!(fake.feed(&v, sized(5, 100, 30)), Step::Refetch);
        let exited = event(6, "pty.exited", json!({"pty_id": ID, "status": 0}));
        let Step::End(reason) = fake.feed(&v, exited) else {
            panic!("the exit ends the stream");
        };
        // As the reader ends a view (read_stream, then follow).
        lock(&v.state).end(reason);
        v.wake.notify_all();
        refetch_ends(&v, QUIET / 2);
        std::thread::sleep(QUIET * 2);
        assert!(fake.asked().is_empty());
        assert_eq!(screens(&rx), (vec![(100, 30, false)], true));
    }

    #[test]
    fn a_snapshot_the_view_already_has_is_dropped() {
        let (v, rx) = view(10);
        let fake = Fake::new(10);
        // Its seq not past the last screen's, at the same size: not drawn, nothing owed.
        assert_eq!(fake.feed(&v, sized(10, 80, 24)), Step::Go);
        assert_eq!(fake.feed(&v, sized(9, 80, 24)), Step::Go);
        assert!(rx.try_recv().is_err());
        assert!(lock(&v.state).owed.is_none());

        // Fit's resync drew the screen with history at the new size; rlxd's snapshot of that
        // size lands after it, no later: dropped, and the history stays.
        lock(&v.state).screen(&with_history(20, 100, 30));
        assert_eq!(screens(&rx), (vec![(100, 30, true)], false));
        assert_eq!(fake.feed(&v, sized(20, 100, 30)), Step::Go);
        assert!(rx.try_recv().is_err());
        assert!(!lock(&v.state).refetching);

        // No later, but at another size: drawn (the view follows the size), and owed.
        assert_eq!(fake.feed(&v, sized(20, 120, 40)), Step::Refetch);
        assert_eq!(screens(&rx), (vec![(120, 40, false)], false));
        v.close();

        // One it has that says the program ended: not drawn again, and the view ends.
        let (v, rx) = view(10);
        let mut data = sized(10, 80, 24).data;
        data.insert("exited".into(), json!(true));
        data.insert("status".into(), json!(0));
        assert!(matches!(
            fake.feed(&v, event(10, "pty.snapshot", Value::Object(data))),
            Step::End(_)
        ));
        assert_eq!(screens(&rx), (vec![], true));
    }

    #[test]
    fn a_failed_refetch_leaves_the_snapshot_and_the_view_goes_on() {
        let (v, rx) = view(10);
        let fake = Fake::new(10);
        fake.fails.store(true, Ordering::SeqCst);
        assert_eq!(fake.feed(&v, sized(20, 100, 30)), Step::Refetch);
        refetch_ends(&v, CAP);
        assert_eq!(fake.asked().len(), 1);
        // The snapshot stays, the view isn't ended, and nothing more is asked.
        assert_eq!(screens(&rx), (vec![(100, 30, false)], false));
        let s = lock(&v.state);
        assert!(!s.ended && s.owed.is_none());
        drop(s);
        assert_eq!(fake.feed(&v, output(21, "after")), Step::Go);
        assert_eq!(
            rx.try_recv().unwrap(),
            ViewEvent::Output {
                data: "after".into()
            }
        );
        std::thread::sleep(QUIET * 2);
        assert_eq!(fake.asked().len(), 1);
        // The next size change is owed its history again, and gets it.
        fake.fails.store(false, Ordering::SeqCst);
        assert_eq!(fake.feed(&v, sized(30, 90, 30)), Step::Refetch);
        refetch_ends(&v, CAP);
        assert_eq!(screens(&rx), (vec![(90, 30, false), (90, 30, true)], false));
    }

    #[test]
    fn an_exited_snapshot_ends_the_view_with_no_refetch_after_it() {
        let (v, rx) = view(0);
        let fake = Fake::new(0);
        let mut data = sized(5, 100, 30).data;
        data.insert("exited".into(), json!(true));
        data.insert("status".into(), json!(3));
        assert_eq!(
            fake.feed(&v, event(5, "pty.snapshot", Value::Object(data))),
            Step::End(String::new())
        );
        // Its last screen shows, and the view ends with its reason.
        assert!(matches!(rx.try_recv(), Ok(ViewEvent::Screen { .. })));
        assert_eq!(
            rx.try_recv(),
            Ok(ViewEvent::Ended {
                reason: "The agent's program ended (exit status 3).".into()
            })
        );
        assert!(!lock(&v.state).refetching);
        std::thread::sleep(QUIET * 2);
        assert!(fake.asked().is_empty());
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn pty_resized_and_an_unknown_event_or_key_change_nothing() {
        let (v, rx) = view(10);
        let fake = Fake::new(10);
        let resized = event(
            11,
            "pty.resized",
            json!({"pty_id": ID, "cols": 120, "rows": 40}),
        );
        assert_eq!(fake.feed(&v, resized), Step::Go);
        let unknown = event(12, "pty.someday", json!({"pty_id": ID, "what": 1}));
        assert_eq!(fake.feed(&v, unknown), Step::Go);
        assert!(rx.try_recv().is_err());
        let s = lock(&v.state);
        assert_eq!((s.after, s.size, s.refetching), (10, (80, 24), false));
        assert!(s.owed.is_none());
        drop(s);
        std::thread::sleep(QUIET * 2);
        assert!(fake.asked().is_empty());
        // A snapshot with keys this app doesn't read (size_owner, and one from later) is read.
        let mut data = sized(13, 100, 30).data;
        data.insert("size_owner".into(), json!("rlx-tui"));
        data.insert("someday".into(), json!({"x": 1}));
        assert_eq!(
            fake.feed(&v, event(13, "pty.snapshot", Value::Object(data))),
            Step::Refetch
        );
        v.close();
    }

    #[test]
    fn refusals_say_what_happened() {
        let error = |code: &str, detail: Value| {
            let mut body = json!({"code": code, "message": "m"});
            if !detail.is_null() {
                body["detail"] = detail;
            }
            serde_json::from_value::<ErrorBody>(body).unwrap()
        };
        assert_eq!(
            refused(error(codes::UNKNOWN_METHOD, Value::Null)),
            TerminalError::Unavailable(NEEDS.into())
        );
        assert!(matches!(
            refused(error(codes::UNKNOWN_PTY, Value::Null)),
            TerminalError::NotFound(_)
        ));
        let big = refused(error(
            codes::WRITE_TOO_LARGE,
            json!({"max": MAX_PTY_WRITE, "bytes": 200 * 1024}),
        ));
        assert_eq!(big, TerminalError::Refused(too_large("write", 200 * 1024)));
    }

    #[test]
    fn with_no_home_nothing_is_reached() {
        let backend = RlxdBackend::new(None);
        assert_eq!(
            backend.list_panes(),
            Err(TerminalError::Unavailable(NO_HOME.into()))
        );
        assert!(!backend.connected());
    }
}
