//! The interface a terminal host implements: tmux now ([`super::tmux::TmuxBackend`]), rlxd
//! later. The UI and the Tauri commands talk to this, never to tmux.
//!
//! // rlxd later: `RlxdBackend` connects to the home's rlxd with hello
//! // {role: "tui", client: "rlx.app"} and its rlxd/token. That role may call every PTY
//! // method (rlx rc/0.11.0 rlxd/README.md "PTYs"), and the mapping is one to one:
//! //   list_panes -> pty.list
//! //   open       -> pty.subscribe {pty_id, read_only: false}: pty.snapshot is the
//! //                 first `ViewEvent::Screen`, pty.output is `Output`, pty.exited `Ended`
//! //                 (a client too slow gets a fresh snapshot, so `ack` is a no-op there)
//! //   write      -> pty.write {pty_id, text | keys | paste}
//! //   resize     -> pty.resize
//! //   close      -> the subscription dropped
//! // The host is chosen PER AGENT: `rlx fleet ls` will say `host` ("tmux" | "rlxd") and a
//! // handle; a row with no host is tmux's.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::Arc;

/// Which server a pane is on: a socket name (`tmux -L`) or a socket path (`tmux -S`). One
/// that arrives from the UI is checked as it is read ([`Socket::parse`]), like any other.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Socket(String);

impl TryFrom<String> for Socket {
    type Error = TerminalError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<Socket> for String {
    fn from(socket: Socket) -> Self {
        socket.0
    }
}

impl Socket {
    /// A name has letters, digits, `.`, `_` and `-` only; a path is absolute.
    pub fn parse(value: &str) -> Result<Self, TerminalError> {
        let named = !value.is_empty()
            && !value.starts_with('-')
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        // tmux sockets are Unix sockets: a path is a Unix absolute path on every OS.
        let path = value.starts_with('/') && !value.contains('\0');
        if named || path {
            Ok(Self(value.to_owned()))
        } else {
            Err(TerminalError::Refused(format!(
                "{value:?} is not a tmux socket"
            )))
        }
    }

    /// The flag and value that point tmux at this server.
    pub fn flags(&self) -> [&str; 2] {
        if self.0.starts_with('/') {
            ["-S", &self.0]
        } else {
            ["-L", &self.0]
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// One pane a backend can show: where it is, and what tmux says of it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneTarget {
    pub socket: Socket,
    /// tmux's pane id, `%` and digits.
    pub pane_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneInfo {
    pub target: PaneTarget,
    /// The tmux session: rlx names it `asq-<project codename>`.
    pub session: String,
    /// The window: rlx names it after the agent's label.
    pub window: String,
    pub cols: u16,
    pub rows: u16,
    /// The pane's program has ended (`remain-on-exit` keeps its last screen).
    pub dead: bool,
    pub command: String,
}

/// What the user typed. Text and bytes go as bytes (`send-keys -H`), keys by tmux key name
/// (so tmux encodes them as the pane's modes need), a paste as a paste (`paste-buffer -p`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Input {
    Text {
        data: String,
    },
    /// Raw bytes the terminal produced (a mouse report in the X10 encoding).
    Bytes {
        data: Vec<u8>,
    },
    Key {
        name: String,
    },
    Paste {
        data: String,
    },
}

/// What an open view receives, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ViewEvent {
    /// The whole screen: the terminal is reset, sized to `cols` x `rows` and written `data`.
    /// First on open, and again whenever the view had to catch up (a resize, a lag).
    Screen { cols: u16, rows: u16, data: String },
    /// What the pane printed since, to be written as it is.
    Output { data: String },
    /// Nothing more will come: the pane, its session or its server is gone.
    Ended { reason: String },
}

/// Whether the backend can show anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum Status {
    Ready,
    /// No tmux server is running: "No rlx fleet is running".
    NoFleet,
    /// This host can't run terminals here (Windows, or no tmux found).
    Unavailable {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "kebab-case")]
pub enum TerminalError {
    Unavailable(String),
    NoFleet,
    NotFound(String),
    Refused(String),
    Tmux(String),
}

impl fmt::Display for TerminalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(why) => write!(f, "{why}"),
            Self::NoFleet => write!(f, "No rlx fleet is running"),
            Self::NotFound(what) => write!(f, "{what} is gone"),
            Self::Refused(why) => write!(f, "{why}"),
            Self::Tmux(said) => write!(f, "tmux: {said}"),
        }
    }
}

impl std::error::Error for TerminalError {}

impl From<super::allowlist::Refused> for TerminalError {
    fn from(refused: super::allowlist::Refused) -> Self {
        Self::Refused(refused.0)
    }
}

/// An open view's id, unique for the backend's life.
pub type ViewId = u64;

/// Where a view's events go. Called from the backend's reader threads; must not block.
pub type Sink = Arc<dyn Fn(ViewEvent) + Send + Sync>;

/// A terminal host: list its panes, open one (its screen, then its live output), write to
/// it, resize it and close the view. Closing a view, or dropping the backend, never ends a
/// pane or its server.
pub trait TerminalBackend: Send + Sync {
    fn status(&self) -> Status;
    fn list_panes(&self) -> Result<Vec<PaneInfo>, TerminalError>;
    fn open(&self, target: &PaneTarget, sink: Sink) -> Result<ViewId, TerminalError>;
    fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError>;
    /// Sizes the pane's window: an explicit user action only, never a view's own size.
    fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError>;
    /// The view has written `bytes` more of its output (UTF-16 code units, as the UI counts):
    /// flow control, so a slow view is caught up with a fresh screen and never holds tmux back.
    fn ack(&self, view: ViewId, bytes: usize);
    fn close(&self, view: ViewId);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_socket_is_a_name_or_a_unix_absolute_path_on_every_os() {
        assert_eq!(Socket::parse("asq").unwrap().flags(), ["-L", "asq"]);
        assert_eq!(
            Socket::parse("rlxapp-test-1a2b").unwrap().flags(),
            ["-L", "rlxapp-test-1a2b"]
        );
        // rlx records Unix socket paths; they read the same on Windows.
        let path = "/tmp/tmux-501/asq";
        assert_eq!(Socket::parse(path).unwrap().flags(), ["-S", path]);
        for bad in ["", "a b", "../x", "x;y", "-L", "tmp/asq", "C:\\tmp\\asq"] {
            assert!(Socket::parse(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_socket_from_the_ui_is_checked_as_it_is_read() {
        let target: PaneTarget =
            serde_json::from_str(r#"{"socket":"/tmp/tmux-501/asq","paneId":"%3"}"#).unwrap();
        assert_eq!(target.socket.flags(), ["-S", "/tmp/tmux-501/asq"]);
        for bad in [r#""../../x y;z""#, r#""""#, r#""-L""#, r#""tmp/asq""#] {
            let json = format!(r#"{{"socket":{bad},"paneId":"%1"}}"#);
            assert!(serde_json::from_str::<PaneTarget>(&json).is_err(), "{json}");
        }
        // Written back as the plain string the UI sent.
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            serde_json::json!({"socket": "/tmp/tmux-501/asq", "paneId": "%3"})
        );
    }

    #[test]
    fn events_serialize_to_the_shape_the_ui_reads() {
        let screen = ViewEvent::Screen {
            cols: 80,
            rows: 24,
            data: "hi".into(),
        };
        assert_eq!(
            serde_json::to_value(screen).unwrap(),
            serde_json::json!({"kind": "screen", "cols": 80, "rows": 24, "data": "hi"})
        );
        let input: Input = serde_json::from_str(r#"{"kind":"key","name":"C-c"}"#).unwrap();
        assert_eq!(input, Input::Key { name: "C-c".into() });
        assert_eq!(
            serde_json::to_value(Status::NoFleet).unwrap(),
            serde_json::json!({"state": "no-fleet"})
        );
    }
}
