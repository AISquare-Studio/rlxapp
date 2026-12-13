//! One connection to the home's rlxd (docs/architecture.md "Terminals", the rlxd part).
//!
//! - **Where:** rlxd-client's `Home` says, so the app and rlxd agree however the home is
//!   spelled: `<home>/run/rlxd.sock`; `/tmp/rlxd-<uid>/<hash>.sock` for a home too deep for
//!   that; the named pipe `\\.\pipe\rlxd-<hash>` on Windows.
//! - **Whose:** before the token goes over it, the socket or pipe must be this user's, by
//!   rlxd-client's own checks: on macOS and Linux the process listening runs as this user
//!   (read from the connected socket), and a short socket sits in a folder only this user may
//!   enter, in a root-owned sticky `/tmp`; on Windows the pipe's server runs as this user.
//! - **What:** `hello {role: "tui", client: "rlx.app", client_version, protocol_version}` with
//!   the token from `<home>/rlxd/token`, then requests by [`Method`] only (the allowlist).
//!
//! The app never starts rlxd: a home where nothing listens is [`NOT_RUNNING`], and nothing
//! else happens. An rlxd that refuses the protocol, or knows no PTY method, is [`NEEDS`].
//!
//! rlxd-client's own `Connection` does the same, but keeps its socket to itself, so a view's
//! reader blocked on it could not be woken to close the view. This one is made from the
//! crate's `Home`, checks and wire types, with a [`Closer`] that shuts the socket.

use crate::terminal::allowlist::Method;
use crate::terminal::backend::TerminalError;
use rlxd_client::proto::{
    Data, Envelope, ErrorBody, Event, HelloParams, Outcome, Params, Request, RequestId, Role, codes,
};
use rlxd_client::{Home, MAX_LINE};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::time::Duration;

#[cfg(unix)]
type Stream = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Stream = std::fs::File;

/// What an rlxd agent's view says when no rlxd serves the home. Nothing is started.
pub const NOT_RUNNING: &str = "rlxd isn't running";
/// What it says when the rlxd there is too old for PTYs, or speaks another protocol.
pub const NEEDS: &str = "needs rlx 0.11.0";
/// The client name `hello` gives.
pub const CLIENT: &str = "rlx.app";
/// How long a request on a request connection may wait for its reply (macOS, Linux); shorter
/// in tests, so one can outwait it.
#[cfg(unix)]
pub(crate) const REPLY_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 10 });

/// One frame from rlxd: a reply (it has `ok`) or an event.
#[derive(Debug)]
pub enum Frame {
    Reply(Envelope),
    Event(Event),
}

/// An open connection that has said `hello`.
pub struct Conn {
    reader: BufReader<Stream>,
    writer: Stream,
    next_id: u64,
}

/// Wakes a reader blocked on a connection: the socket is shut, so its read ends.
pub struct Closer {
    #[cfg(unix)]
    stream: Option<Stream>,
}

impl Closer {
    /// One that closes nothing (tests).
    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            #[cfg(unix)]
            stream: None,
        }
    }

    /// Shuts the connection. On Windows std can't cancel a blocking pipe read, and this crate
    /// has no unsafe code to do it with: the reader ends at its next frame (the PTY's next
    /// output, its end, or rlxd's stop), and drops the pipe then.
    pub fn close(&self) {
        #[cfg(unix)]
        if let Some(stream) = &self.stream {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

impl Conn {
    /// Connects to the rlxd serving `home` and says `hello` as role tui. Never starts rlxd.
    ///
    /// Its replies are limited from the moment it connects ([`Conn::limit_replies`]), `hello`'s
    /// first: an rlxd that takes the connection and never answers is given up on after
    /// [`REPLY_LIMIT`], not waited on for ever (macOS, Linux).
    pub fn open(home: &Home) -> Result<Self, TerminalError> {
        let stream = connect(home)?;
        #[cfg(unix)]
        stream
            .set_read_timeout(Some(REPLY_LIMIT))
            .map_err(|e| TerminalError::Rlxd(format!("the connection failed: {e}")))?;
        let writer = stream
            .try_clone()
            .map_err(|e| TerminalError::Rlxd(format!("the connection failed: {e}")))?;
        let mut conn = Self {
            reader: BufReader::new(stream),
            writer,
            next_id: 1,
        };
        conn.hello(home)?;
        Ok(conn)
    }

    /// Whether requests on this connection wait at most [`REPLY_LIMIT`] for their reply, as
    /// they do from [`Conn::open`] on (a stream's connection waits so only for its first frame:
    /// then as long as its PTY is quiet). On Windows std has no read timeout for a pipe: there
    /// is no limit.
    pub fn limit_replies(&self, limited: bool) {
        #[cfg(unix)]
        let _ = self
            .reader
            .get_ref()
            .set_read_timeout(limited.then_some(REPLY_LIMIT));
        #[cfg(not(unix))]
        let _ = limited;
    }

    pub fn closer(&self) -> Closer {
        Closer {
            #[cfg(unix)]
            stream: self.writer.try_clone().ok(),
        }
    }

    fn hello(&mut self, home: &Home) -> Result<(), TerminalError> {
        let token = std::fs::read_to_string(home.token()).map_err(|e| {
            TerminalError::Rlxd(format!(
                "rlxd's token ({}) can't be read: {e}",
                home.token().display()
            ))
        })?;
        let hello = HelloParams::new(token.trim(), CLIENT, env!("CARGO_PKG_VERSION"), Role::Tui)
            .map_err(|e| TerminalError::Rlxd(format!("rlxd's token is not usable: {e}")))?;
        let params = match serde_json::to_value(&hello) {
            Ok(serde_json::Value::Object(params)) => params,
            _ => return Err(TerminalError::Rlxd("hello could not be written".into())),
        };
        let method = Method::new("hello")?;
        match self.request(method, params) {
            Ok(data) => {
                // The reply names the version this connection speaks: it must be ours.
                let speaks = data.get("protocol_version").and_then(|v| v.as_u64());
                if speaks == Some(u64::from(rlxd_client::proto::PROTOCOL_VERSION)) {
                    Ok(())
                } else {
                    Err(TerminalError::Unavailable(NEEDS.into()))
                }
            }
            Err(Refusal::Said(error)) => Err(hello_refused(&error)),
            Err(Refusal::Failed(error)) => Err(error),
        }
    }

    /// Sends one request (its method off the allowlist, its params checked) and returns its id.
    pub fn send(&mut self, method: Method, params: Params) -> Result<RequestId, TerminalError> {
        method.check(&params)?;
        let id = RequestId::new(self.next_id)
            .ok_or_else(|| TerminalError::Rlxd("out of request ids".into()))?;
        self.next_id += 1;
        let request = Request::new(id, method.name(), params)
            .map_err(|e| TerminalError::Rlxd(format!("{}: {e}", method.name())))?;
        let mut line = serde_json::to_vec(&request)
            .map_err(|e| TerminalError::Rlxd(format!("{}: {e}", method.name())))?;
        line.push(b'\n');
        self.writer
            .write_all(&line)
            .and_then(|()| self.writer.flush())
            .map_err(lost)?;
        Ok(id)
    }

    /// Sends a request and reads its reply: its data, or what rlxd said instead.
    pub fn request(&mut self, method: Method, params: Params) -> Result<Data, Refusal> {
        let id = self.send(method, params).map_err(Refusal::Failed)?;
        loop {
            match self.read().map_err(Refusal::Failed)? {
                // This connection carries no stream: an event here is not ours to read.
                Frame::Event(_) => {}
                Frame::Reply(envelope) if envelope.id.is_some_and(|i| i != id) => {}
                Frame::Reply(envelope) => {
                    return match envelope.outcome {
                        Outcome::Ok { data, .. } => Ok(data),
                        Outcome::Err { error, .. } => Err(Refusal::Said(error)),
                    };
                }
            }
        }
    }

    /// The next frame rlxd sends.
    pub fn read(&mut self) -> Result<Frame, TerminalError> {
        let mut line = Vec::new();
        let limit = u64::try_from(MAX_LINE).unwrap_or(u64::MAX) + 1;
        (&mut self.reader)
            .take(limit)
            .read_until(b'\n', &mut line)
            .map_err(lost)?;
        if line.is_empty() {
            return Err(TerminalError::Unavailable(
                "rlxd closed the connection".into(),
            ));
        }
        if line.pop() != Some(b'\n') {
            return Err(TerminalError::Rlxd("rlxd sent a line too long".into()));
        }
        parse_frame(&line)
    }
}

/// What a request got instead of its data.
#[derive(Debug)]
pub enum Refusal {
    /// rlxd answered `ok: false`.
    Said(ErrorBody),
    /// The connection failed.
    Failed(TerminalError),
}

/// A frame's line, read as the wire says: a reply has `ok`, anything else is an event. A
/// frame of another protocol version fails to parse (rlxd-proto checks `schema_version`).
pub fn parse_frame(line: &[u8]) -> Result<Frame, TerminalError> {
    let value: serde_json::Value = serde_json::from_slice(line)
        .map_err(|e| TerminalError::Rlxd(format!("rlxd sent what isn't JSON: {e}")))?;
    if value.get("ok").is_some() {
        serde_json::from_value(value)
            .map(Frame::Reply)
            .map_err(|_| TerminalError::Unavailable(NEEDS.into()))
    } else {
        serde_json::from_value(value)
            .map(Frame::Event)
            .map_err(|_| TerminalError::Unavailable(NEEDS.into()))
    }
}

/// What an `unauthorized` hello says: rlxd answers a bad token and a hello it can't read alike.
const HELLO_REFUSED: &str = "rlxd refused the connection (token or hello)";

/// Why a hello was refused, for the user.
fn hello_refused(error: &ErrorBody) -> TerminalError {
    match error.code.as_str() {
        codes::INCOMPATIBLE_PROTOCOL | codes::INVALID_PARAMS | codes::INVALID_REQUEST => {
            TerminalError::Unavailable(NEEDS.into())
        }
        // rlxd answers any hello it can't read with unauthorized, so it may not be the token.
        codes::UNAUTHORIZED => TerminalError::Rlxd(HELLO_REFUSED.into()),
        _ => TerminalError::Rlxd(error.message.clone()),
    }
}

/// A connection that broke.
fn lost(error: io::Error) -> TerminalError {
    match error.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
            TerminalError::Rlxd("rlxd did not answer".into())
        }
        _ => TerminalError::Unavailable(format!("lost the connection to rlxd: {error}")),
    }
}

#[cfg(unix)]
fn connect(home: &Home) -> Result<Stream, TerminalError> {
    use rlxd_client::unix::{check_sticky, is_owned, is_private_dir, peer_uid, uid};
    use std::os::fd::AsFd;
    use std::os::unix::fs::MetadataExt;

    let socket = home.socket();
    let shown = || socket.display().to_string();
    let not_ours = || {
        TerminalError::Unavailable(format!(
            "{} isn't this user's: nothing was sent to it",
            shown()
        ))
    };
    let missing = |e: &io::Error| {
        matches!(
            e.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
        )
    };
    let failed = |e: io::Error| {
        if missing(&e) {
            TerminalError::Unavailable(NOT_RUNNING.into())
        } else {
            TerminalError::Rlxd(format!("cannot connect to {}: {e}", shown()))
        }
    };
    // A short socket sits in /tmp: its folder must be this user's alone, in a sticky /tmp.
    if socket.parent() == Some(Home::short_socket_dir().as_path()) {
        let dir = socket.parent().unwrap_or(std::path::Path::new("/tmp"));
        check_sticky(dir.parent().unwrap_or(std::path::Path::new("/tmp"))).map_err(failed)?;
        let dir_meta = std::fs::symlink_metadata(dir).map_err(failed)?;
        let socket_meta = std::fs::symlink_metadata(&socket).map_err(failed)?;
        if !is_private_dir(&dir_meta) || !is_owned(&socket_meta) {
            return Err(not_ours());
        }
    }
    let stream = Stream::connect(&socket).map_err(failed)?;
    // Who listens, read from the connection itself: this user, or (for root) the socket's owner.
    let peer = peer_uid(stream.as_fd()).map_err(failed)?;
    let me = uid();
    let expected = if me == 0 {
        std::fs::symlink_metadata(&socket).map_err(failed)?.uid()
    } else {
        me
    };
    if peer != expected {
        return Err(not_ours());
    }
    Ok(stream)
}

#[cfg(windows)]
fn connect(home: &Home) -> Result<Stream, TerminalError> {
    use rlxd_client::windows::{Sid, pipe_server_user};
    use std::time::Instant;
    /// Every instance of the pipe is busy: wait for one to come free.
    const ERROR_PIPE_BUSY: i32 = 231;
    let pipe_name = home.pipe_name();
    let deadline = Instant::now() + Duration::from_secs(5);
    let pipe = loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
        {
            Ok(pipe) => break pipe,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(TerminalError::Unavailable(NOT_RUNNING.into()));
            }
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                return Err(TerminalError::Rlxd(format!(
                    "cannot connect to {pipe_name}: {e}"
                )));
            }
        }
    };
    // Anyone can make a pipe of this name while no rlxd serves it: it must be this user's.
    let ours = Sid::current_user().and_then(|me| pipe_server_user(&pipe).map(|s| s == me));
    match ours {
        Ok(true) => Ok(pipe),
        Ok(false) => Err(TerminalError::Unavailable(format!(
            "{pipe_name} isn't this user's: nothing was sent to it"
        ))),
        Err(e) => Err(TerminalError::Rlxd(format!(
            "cannot check {pipe_name}: {e}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frames in rlxd-proto's own shapes (rlx rc/0.11.0, rlxd/crates/rlxd-proto: its doc
    /// examples and tests/examples), as this app reads them.
    #[test]
    fn frames_are_read_as_rlxd_s_examples_write_them() {
        let reply = br#"{"schema_version":1,"id":7,"ok":true,"data":{"pty_id":"0123456789abcdef0123456789abcdef"}}"#;
        let Frame::Reply(envelope) = parse_frame(reply).unwrap() else {
            panic!("a reply");
        };
        assert_eq!(envelope.id, RequestId::new(7));
        assert!(matches!(envelope.outcome, Outcome::Ok { .. }));

        let refused = br#"{"schema_version":1,"id":3,"ok":false,"error":{"code":"write_too_large","message":"128 KiB at most","hint":"Nothing of it was taken","detail":{"max":131072,"bytes":131073}}}"#;
        let Frame::Reply(envelope) = parse_frame(refused).unwrap() else {
            panic!("a reply");
        };
        let Outcome::Err { error, .. } = envelope.outcome else {
            panic!("refused");
        };
        assert_eq!(error.code, codes::WRITE_TOO_LARGE);

        let output = br#"{"schema_version":1,"seq":42,"time":"2026-12-07T10:00:00.000Z","topic":"pty","type":"pty.output","data":{"pty_id":"0123456789abcdef0123456789abcdef","bytes_b64":"aGk="}}"#;
        let Frame::Event(event) = parse_frame(output).unwrap() else {
            panic!("an event");
        };
        assert_eq!((event.seq, event.r#type.as_str()), (42, "pty.output"));
    }

    #[test]
    fn another_protocol_s_frame_needs_a_newer_rlx() {
        let v2 = br#"{"schema_version":2,"id":1,"ok":true,"data":{}}"#;
        assert_eq!(
            parse_frame(v2).unwrap_err(),
            TerminalError::Unavailable(NEEDS.into())
        );
        assert!(matches!(
            parse_frame(b"not json"),
            Err(TerminalError::Rlxd(_))
        ));
    }

    #[test]
    fn a_refused_hello_says_what_to_do() {
        let error = |code: &str| {
            let mut body = serde_json::json!({"code": code, "message": "m"});
            if code == codes::INCOMPATIBLE_PROTOCOL {
                // As rlxd sends it: the versions it serves.
                body["detail"] = serde_json::json!({"supported": [2]});
            }
            serde_json::from_value::<ErrorBody>(body).unwrap()
        };
        for code in [codes::INCOMPATIBLE_PROTOCOL, codes::INVALID_PARAMS] {
            assert_eq!(
                hello_refused(&error(code)),
                TerminalError::Unavailable(NEEDS.into())
            );
        }
        // rlxd answers any hello it can't read with unauthorized: not the token's fault alone.
        assert_eq!(
            hello_refused(&error(codes::UNAUTHORIZED)),
            TerminalError::Rlxd("rlxd refused the connection (token or hello)".into())
        );
    }

    /// A listener on a temp home's socket that takes the connection and never answers, not
    /// even `hello`: opening gives up after the reply limit (the test build's 3 s), with
    /// "rlxd did not answer", and never hangs.
    ///
    /// Should opening ever stop giving up, the test fails rather than hangs: the listener
    /// drops the connection 2 s after the limit (opening then ends with another error, too
    /// late), and the test waits at most [`OPEN_WAIT`] for opening to end.
    #[cfg(unix)]
    #[test]
    fn an_rlxd_that_never_answers_hello_is_given_up_on_after_the_reply_limit() {
        use std::os::unix::net::UnixListener;
        use std::sync::mpsc::channel;
        use std::time::Instant;
        /// How long the test waits for opening to end, whatever happens.
        const OPEN_WAIT: Duration = Duration::from_secs(15);
        let dir = std::env::temp_dir().join(format!("rlxapp-mute-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("rlxd")).unwrap();
        // Links resolved (macOS's temp dir is under /var, a link to /private/var), as the
        // socket's path is.
        let dir = std::fs::canonicalize(&dir).unwrap();
        std::fs::write(dir.join("rlxd").join("token"), "a".repeat(64)).unwrap();
        let home = Home::at(&dir);
        let socket = home.socket();
        assert!(
            socket.starts_with(&dir),
            "a test socket in the temp home: {socket:?}"
        );
        std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
        let listener = UnixListener::bind(&socket).unwrap();
        // It reads what comes (the hello) and holds the connection open, answering nothing,
        // until the test is done with it, or for 2 s past the reply limit at most.
        let (done, wait) = channel::<()>();
        let mute = std::thread::spawn(move || {
            let (mut held, _) = listener.accept().unwrap();
            held.set_read_timeout(Some(Duration::from_millis(100)))
                .unwrap();
            let until = Instant::now() + REPLY_LIMIT + Duration::from_secs(2);
            let mut heard = Vec::new();
            while wait.try_recv().is_err() && Instant::now() < until {
                let mut buf = [0; 4096];
                if let Ok(n) = held.read(&mut buf) {
                    heard.extend_from_slice(&buf[..n]);
                }
            }
            heard
        });
        let (opened_tx, opened_rx) = channel();
        let opener = std::thread::spawn(move || {
            let start = Instant::now();
            let opened = Conn::open(&home).err();
            let _ = opened_tx.send((opened, start.elapsed()));
        });
        let ended = opened_rx.recv_timeout(OPEN_WAIT);
        let _ = done.send(());
        let Ok((opened, waited)) = ended else {
            panic!("opening never ended: not within {OPEN_WAIT:?}, the listener's drop included");
        };
        opener.join().unwrap();
        // Checked before the listener is joined: an opening that never connected would leave
        // it waiting in accept.
        assert_eq!(
            opened,
            Some(TerminalError::Rlxd("rlxd did not answer".into()))
        );
        assert!(
            waited >= REPLY_LIMIT - Duration::from_millis(100)
                && waited < REPLY_LIMIT + Duration::from_secs(2),
            "gave up after {waited:?}, not the reply limit ({REPLY_LIMIT:?})"
        );
        let heard = mute.join().unwrap();
        let heard = String::from_utf8_lossy(&heard);
        assert!(heard.contains(r#""method":"hello""#), "{heard}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_home_with_no_rlxd_is_not_running_and_nothing_starts() {
        // An empty temp home: no socket (or pipe), so nothing listens, and nothing is made.
        let dir = std::env::temp_dir().join(format!("rlxapp-no-rlxd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let home = Home::at(&dir);
        assert_eq!(
            Conn::open(&home).err(),
            Some(TerminalError::Unavailable(NOT_RUNNING.into()))
        );
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "nothing was made in the home"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
