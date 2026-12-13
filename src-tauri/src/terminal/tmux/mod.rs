//! The tmux backend: rlx's fleet panes, read and driven through tmux itself.
//!
//! Binding rules (docs/architecture.md "Terminals"): it never starts a tmux server (every
//! call has `-N`, but `tmux -V`, which names no server) and never sends a command that ends or
//! restarts anything (the allowlist
//! refuses it); a view closing, or the app ending, leaves every server and pane as it was;
//! an agent's window is sized only when the user asks.

pub mod control;
pub mod screen;
#[cfg(all(test, unix))]
pub(crate) mod testkit;
#[cfg(all(test, unix))]
mod tests;

use crate::terminal::allowlist::{Cmd, is_pane_id};
use crate::terminal::backend::{
    Input, PaneInfo, PaneTarget, Sink, Socket, Status, TerminalBackend, TerminalError, ViewId,
};
use crate::terminal::env::ToolEnv;
use control::ControlClient;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// rlx's fleet server: `tmux -L asq`.
pub const FLEET_SOCKET: &str = "asq";

/// How long a one-shot tmux call may take.
const CALL_LIMIT: Duration = Duration::from_secs(5);

/// What Windows says instead of a terminal.
/// What the screen says when tmux isn't on the login shell's PATH (or the usual places).
pub const NO_TMUX: &str = "tmux not found. Install tmux, or put it on your login shell's PATH.";
pub const NO_TMUX_ON_WINDOWS: &str = "Terminals need tmux, which is unavailable on Windows.";

#[derive(Default)]
struct Inner {
    /// One control client per (server, session).
    clients: HashMap<(Socket, String), Arc<ControlClient>>,
    views: HashMap<ViewId, Arc<ControlClient>>,
    next_view: ViewId,
}

pub struct TmuxBackend {
    tmux: Option<PathBuf>,
    env: ToolEnv,
    /// The servers `status` and `list_panes` ask.
    sockets: Vec<Socket>,
    inner: Mutex<Inner>,
}

impl TmuxBackend {
    /// A backend over `sockets`, with the tmux found in `env`.
    pub fn new(env: ToolEnv, sockets: Vec<Socket>) -> Self {
        let tmux = if cfg!(windows) {
            None
        } else {
            env.find("tmux")
        };
        Self {
            tmux,
            env,
            sockets,
            inner: Mutex::new(Inner {
                next_view: 1,
                ..Inner::default()
            }),
        }
    }

    pub fn env(&self) -> &ToolEnv {
        &self.env
    }

    pub fn sockets(&self) -> &[Socket] {
        &self.sockets
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn tmux(&self) -> Result<&PathBuf, TerminalError> {
        if cfg!(windows) {
            return Err(TerminalError::Unavailable(NO_TMUX_ON_WINDOWS.into()));
        }
        self.tmux
            .as_ref()
            .ok_or_else(|| TerminalError::Unavailable(NO_TMUX.into()))
    }

    /// One tmux process for one read: `tmux -u -N <socket> <command>`. Its stdout, or why
    /// not. "No server" is [`TerminalError::NoFleet`].
    pub fn call(&self, socket: &Socket, command: &Cmd) -> Result<String, TerminalError> {
        let tmux = self.tmux()?;
        let child = self
            .env
            .command(tmux)
            .args(["-u", "-N"])
            .args(socket.flags())
            .args(command.to_argv()?)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| TerminalError::Unavailable(format!("tmux could not start: {e}")))?;
        let output = wait_with_limit(child, CALL_LIMIT)?;
        if output.0 {
            Ok(String::from_utf8_lossy(&output.1).into_owned())
        } else {
            let said = String::from_utf8_lossy(&output.2).trim().to_owned();
            if said.contains("no server running") || said.contains("error connecting to") {
                Err(TerminalError::NoFleet)
            } else {
                Err(TerminalError::Tmux(said))
            }
        }
    }

    /// The tmux's version, `tmux -V` read as rlx reads it (`tmux 3.4`, `tmux 3.3a`,
    /// `tmux next-3.6`: the first `<major>.<minor>`), or None when it can't be read. `-V` prints
    /// and exits: it names no server, so it reaches none and starts none, and sends no command
    /// for the allowlist to check.
    pub fn version(&self) -> Option<(u32, u32)> {
        let tmux = self.tmux().ok()?;
        let child = self
            .env
            .command(tmux)
            .arg("-V")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .ok()?;
        let (ok, stdout, _) = wait_with_limit(child, CALL_LIMIT).ok()?;
        ok.then(|| parse_version(&String::from_utf8_lossy(&stdout)))
            .flatten()
    }

    /// The panes on one server.
    pub fn list_panes_on(&self, socket: &Socket) -> Result<Vec<PaneInfo>, TerminalError> {
        let format = "#{pane_id}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{session_name}\t#{window_name}\t#{pane_current_command}";
        let command = Cmd::new("list-panes")?.args(["-a", "-F", format]);
        let out = self.call(socket, &command)?;
        Ok(out
            .lines()
            .filter_map(|line| {
                let f: Vec<&str> = line.splitn(7, '\t').collect();
                if f.len() != 7 || !is_pane_id(f[0]) {
                    return None;
                }
                Some(PaneInfo {
                    target: PaneTarget {
                        socket: socket.clone(),
                        pane_id: f[0].to_owned(),
                    },
                    cols: f[1].parse().ok()?,
                    rows: f[2].parse().ok()?,
                    dead: f[3] == "1",
                    session: f[4].to_owned(),
                    window: f[5].to_owned(),
                    command: f[6].to_owned(),
                })
            })
            .collect())
    }

    /// The session (`$` id) `pane` is in.
    fn session_of(&self, target: &PaneTarget) -> Result<String, TerminalError> {
        let command = Cmd::new("list-panes")?.args(["-a", "-F", "#{pane_id} #{session_id}"]);
        let out = self.call(&target.socket, &command)?;
        out.lines()
            .filter_map(|line| line.split_once(' '))
            .find(|(pane, _)| *pane == target.pane_id)
            .map(|(_, session)| session.to_owned())
            .ok_or_else(|| TerminalError::NotFound(format!("pane {}", target.pane_id)))
    }

    fn client_of(&self, view: ViewId) -> Result<Arc<ControlClient>, TerminalError> {
        self.inner()
            .views
            .get(&view)
            .cloned()
            .ok_or_else(|| TerminalError::NotFound(format!("view {view}")))
    }

    /// The sessions on `socket` (`$` id, name), or why not.
    pub fn sessions_on(&self, socket: &Socket) -> Result<Vec<(String, String)>, TerminalError> {
        let command = Cmd::new("list-sessions")?.args(["-F", "#{session_id}\t#{session_name}"]);
        let out = self.call(socket, &command)?;
        Ok(out
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .filter(|(id, _)| id.starts_with('$'))
            .map(|(id, name)| (id.to_owned(), name.to_owned()))
            .collect())
    }

    /// When each session last showed output: its windows' newest `window_activity` (Unix
    /// seconds), which tmux moves whenever a pane prints.
    pub fn activity_on(&self, socket: &Socket) -> Result<HashMap<String, u64>, TerminalError> {
        let command =
            Cmd::new("list-panes")?.args(["-a", "-F", "#{session_name}\t#{window_activity}"]);
        let out = self.call(socket, &command)?;
        let mut newest: HashMap<String, u64> = HashMap::new();
        for (session, at) in out.lines().filter_map(|line| line.split_once('\t')) {
            if let Ok(at) = at.trim().parse::<u64>() {
                let seen = newest.entry(session.to_owned()).or_insert(0);
                *seen = (*seen).max(at);
            }
        }
        Ok(newest)
    }

    /// A listen-only client on `socket`'s server ([`control::Watcher`]): attached to a fleet
    /// session (`asq-…`) when there is one, else to any. With no server, there is none.
    pub fn watch(
        &self,
        socket: &Socket,
        on: Arc<dyn Fn(control::Notice) + Send + Sync>,
    ) -> Result<control::Watcher, TerminalError> {
        let tmux = self.tmux()?;
        let sessions = self.sessions_on(socket)?;
        let session = sessions
            .iter()
            .find(|(_, name)| name.starts_with("asq-"))
            .or_else(|| sessions.first())
            .map(|(id, _)| id.clone())
            .ok_or(TerminalError::NoFleet)?;
        control::Watcher::start(tmux, &self.env, socket, &session, on)
    }

    /// The control clients running (tests).
    pub fn client_pids(&self) -> Vec<u32> {
        self.inner().clients.values().map(|c| c.pid()).collect()
    }
}

/// `tmux -V`'s answer as (major, minor): its first `<digits>.<digits>`, as rlx's own
/// `parse_version` reads it (`tmux 3.7c` is 3.7, `tmux next-3.5` 3.5); None without one.
pub fn parse_version(said: &str) -> Option<(u32, u32)> {
    let digits = |s: &str| -> String { s.chars().take_while(char::is_ascii_digit).collect() };
    said.char_indices()
        .filter(|(_, c)| c.is_ascii_digit())
        .find_map(|(at, _)| {
            let major = digits(&said[at..]);
            let minor = digits(said[at + major.len()..].strip_prefix('.')?);
            Some((major.parse().ok()?, minor.parse().ok()?))
        })
}

/// Waits for `child` up to `limit`: (success, stdout, stderr). A call over the limit is a
/// wedged server: the tmux CLIENT process is let go of, never killed, and a thread waits for
/// it so it is reaped when it ends (its output readers end with it).
fn wait_with_limit(
    mut child: std::process::Child,
    limit: Duration,
) -> Result<(bool, Vec<u8>, Vec<u8>), TerminalError> {
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(s) = stdout.as_mut() {
            let _ = std::io::Read::read_to_end(s, &mut buf);
        }
        buf
    });
    let err = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(s) = stderr.as_mut() {
            let _ = std::io::Read::read_to_end(s, &mut buf);
        }
        buf
    });
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() > limit => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Err(TerminalError::Tmux("the tmux server did not answer".into()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(e) => return Err(TerminalError::Tmux(e.to_string())),
        }
    };
    let out = out.join().unwrap_or_default();
    let err = err.join().unwrap_or_default();
    Ok((status.success(), out, err))
}

impl TerminalBackend for TmuxBackend {
    type Target = PaneTarget;
    type Pane = PaneInfo;

    fn status(&self) -> Status {
        if let Err(TerminalError::Unavailable(reason)) = self.tmux() {
            return Status::Unavailable { reason };
        }
        let Ok(command) = Cmd::new("list-sessions").map(|c| c.args(["-F", "#{session_id}"])) else {
            return Status::NoFleet;
        };
        let running = self
            .sockets
            .iter()
            .any(|socket| self.call(socket, &command).is_ok());
        if running {
            Status::Ready
        } else {
            Status::NoFleet
        }
    }

    fn list_panes(&self) -> Result<Vec<PaneInfo>, TerminalError> {
        let mut panes = Vec::new();
        let mut any = false;
        let mut last = TerminalError::NoFleet;
        for socket in &self.sockets {
            match self.list_panes_on(socket) {
                Ok(found) => {
                    any = true;
                    panes.extend(found);
                }
                Err(error) => last = error,
            }
        }
        if any { Ok(panes) } else { Err(last) }
    }

    fn open(&self, target: &PaneTarget, sink: Sink) -> Result<ViewId, TerminalError> {
        if !is_pane_id(&target.pane_id) {
            return Err(TerminalError::Refused(format!(
                "{:?} is not a pane id",
                target.pane_id
            )));
        }
        let tmux = self.tmux()?.clone();
        let session = self.session_of(target)?;
        let key = (target.socket.clone(), session.clone());
        let (client, view) = {
            let mut inner = self.inner();
            let client = match inner.clients.get(&key) {
                Some(client) if client.alive() => client.clone(),
                _ => {
                    let client = ControlClient::start(&tmux, &self.env, &target.socket, &session)?;
                    inner.clients.insert(key.clone(), client.clone());
                    client
                }
            };
            let view = inner.next_view;
            inner.next_view += 1;
            inner.views.insert(view, client.clone());
            (client, view)
        };
        if let Err(error) = client.add_view(view, &target.pane_id, sink) {
            self.close(view);
            return Err(error);
        }
        Ok(view)
    }

    fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError> {
        self.client_of(view)?.write(view, input)
    }

    fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        self.client_of(view)?.resize(view, cols, rows)
    }

    fn ack(&self, view: ViewId, bytes: usize) {
        if let Ok(client) = self.client_of(view) {
            client.ack(view, bytes);
        }
    }

    fn close(&self, view: ViewId) {
        let mut inner = self.inner();
        let Some(client) = inner.views.remove(&view) else {
            return;
        };
        if client.remove_view(view) == 0 {
            // No view left on this session: detach the client (stdin closed). Its reader
            // reaps the process.
            inner.clients.retain(|_, c| !Arc::ptr_eq(c, &client));
            client.close();
        }
    }
}

impl Drop for TmuxBackend {
    fn drop(&mut self) {
        let inner = self.inner();
        for client in inner.clients.values() {
            client.close();
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    #[test]
    fn tmux_is_unavailable_on_windows() {
        let backend = TmuxBackend::new(
            ToolEnv::current(),
            vec![Socket::parse(FLEET_SOCKET).unwrap()],
        );
        assert_eq!(
            backend.status(),
            Status::Unavailable {
                reason: NO_TMUX_ON_WINDOWS.into()
            }
        );
    }
}
