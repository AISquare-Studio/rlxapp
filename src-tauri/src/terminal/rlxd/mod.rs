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
//!    because a view is small.
//! 5. ([`super::Terminals`]) A view opens only a PTY the last agent list showed.
//! 6. Typing is `pty.write {text | keys | paste}`: keys by tmux's names (as TmuxBackend sends
//!    them), a paste as a paste. A write over 128 KiB is refused whole, never split: a split
//!    bracketed paste is two pastes.
//! 7. A view's stream is `pty.subscribe {read_only: false}`: the snapshot, then `pty.output`
//!    and `pty.exited`. It starts from `pty.screen` with history, as tmux's view starts from
//!    its capture, and output already in a screen (by `seq`) is dropped. Every screen is asked
//!    for whole: its trailing spaces and the program's modes, with the main screen under an
//!    alternate one ([`screen_params`], [`subscribe_params`]). A fresh snapshot
//!    mid-stream (rlxd's own catch-up) is a new screen; a `daemon.gap` is a resync. The view's
//!    ack and high-water contract is tmux's ([`HIGH_WATER`]): a view that falls behind is sent
//!    nothing more, then a fresh screen once it has acknowledged what it was sent.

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
    PtyScreen, PtyScreenParams, PtySubscribeParams, check_pty_key_name, codes, event_types,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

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

/// One open view.
struct View {
    pty: PtyId,
    state: Mutex<ViewState>,
    /// Shuts the stream's connection, so its reader ends.
    closer: Closer,
    /// Its stream has ended (the PTY's program, or the stream): it holds no connection.
    /// Apart from `state`, so [`Shared::holds`] reads it under `inner` alone (lock order).
    over: AtomicBool,
}

struct ViewState {
    sink: Sink,
    /// Output up to this seq is in the last screen the view was sent.
    after: u64,
    carry: Utf8Carry,
    unacked: usize,
    lagging: bool,
    /// Closed by the app: nothing more is sent, not even an end.
    closed: bool,
    /// Its end has been sent.
    ended: bool,
}

impl ViewState {
    /// A whole screen: the view is reset to it, and caught up.
    fn screen(&mut self, screen: &PtyScreen) {
        if self.closed || self.ended {
            return;
        }
        self.after = screen.seq;
        self.carry.clear();
        self.unacked = 0;
        self.lagging = false;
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

    fn end(&mut self, reason: String) {
        if self.closed || self.ended {
            return;
        }
        self.ended = true;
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

/// `value`'s fields, as a request's params.
fn object(value: Value) -> Params {
    match value {
        Value::Object(map) => map,
        _ => Params::new(),
    }
}

/// `pty.screen`'s params for `pty`: the screen with [`screen::SEED_HISTORY`] lines of history,
/// asked for whole, as tmux's seed captures a pane. `keep_trailing_spaces` (rlx 0.11.0 #92)
/// keeps each row's trailing spaces, as `capture-pane -e -p -N` does, so a cell an SGR
/// coloured at a row's end isn't dropped; `include_modes` (#95) adds the modes the program set
/// and the main screen under an alternate one ([`screen::seed`]). An rlxd from before them
/// ignores both.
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
    /// Output was lost: the view needs a screen.
    Resync,
    /// Nothing more will come.
    End(String),
}

fn step(view: &View, event: Event) -> Step {
    match event.r#type.as_str() {
        event_types::PTY_SNAPSHOT => match read::<PtyScreen>(event.data) {
            Ok(screen) => {
                let mut state = lock(&view.state);
                state.screen(&screen);
                if state.ended {
                    Step::End(String::new())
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
        _ => Step::Go,
    }
}

/// A view's reader: its stream's events until it ends or the view is closed. It never waits
/// on the view (sinks don't block), so rlxd never sees this app as a slow client. Ended, it
/// holds no connection ([`Shared::over`]), though the view stays open until the app closes it.
fn follow(conn: Conn, view: Arc<View>, shared: Weak<Shared>) {
    read_stream(conn, &view, &shared);
    if let Some(shared) = shared.upgrade() {
        shared.over(&view);
    }
}

/// [`follow`]'s loop: the stream's events, until it ends (the view is sent its end) or the
/// view is closed.
fn read_stream(mut conn: Conn, view: &View, shared: &Weak<Shared>) {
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
            state: Mutex::new(ViewState {
                sink,
                after: snapshot.seq,
                carry: Utf8Carry::default(),
                unacked: 0,
                lagging: false,
                closed: false,
                ended: false,
            }),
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
        let params = object(json!({
            "pty_id": view.pty.as_str(),
            "cols": cols.clamp(10, 1000),
            "rows": rows.clamp(4, 1000),
        }));
        self.shared.call("pty.resize", params)?;
        // The view follows: a fresh screen at the new size.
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
        lock(&view.state).closed = true;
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
            lock(&view.state).closed = true;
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
            state: Mutex::new(ViewState {
                sink,
                after,
                carry: Utf8Carry::default(),
                unacked: 0,
                lagging: false,
                closed: false,
                ended: false,
            }),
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
            Step::Go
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
        assert_eq!(step(&v, event(9, "pty.snapshot", data.take())), Step::Go);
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
