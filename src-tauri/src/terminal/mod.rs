//! Terminals: a fleet agent's real pane, in the app (docs/architecture.md "Terminals").
//!
//! The UI talks to a [`backend::TerminalBackend`]; tmux is the only one today. Stability rules
//! bind everything here: rlx.app never starts a tmux server and never ends a process (the
//! allowlist, [`allowlist`]); the app quitting, crashing or being force-quit leaves every
//! server and pane as it was; an agent's window is sized only when the user asks.

pub mod allowlist;
pub mod backend;
#[cfg(feature = "terminal-drive")]
pub mod drive;
pub mod env;
pub mod fleet;
pub mod tmux;

use backend::{
    Input, PaneTarget, Sink, Socket, Status, TerminalBackend, TerminalError, ViewEvent, ViewId,
};
use fleet::Agent;
use std::collections::HashSet;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};
use tmux::TmuxBackend;

/// Names a tmux socket to show instead of rlx's fleet server (`asq`): screenshots and manual
/// checks on a private server. rlx isn't asked for agents then.
pub const SOCKET_VAR: &str = "RLXAPP_TMUX_SOCKET";

/// What a view may not open: a pane the agent list didn't show.
pub const NOT_LISTED: &str = "That pane isn't one of the listed agents'. Refresh the list.";

/// What the UI may not type into or size: a view this app didn't open.
pub const NOT_OPENED: &str = "That view isn't open.";

/// What the screen says when rlx isn't on the login shell's PATH (or the usual places).
pub const NO_RLX: &str = "rlx not found. Install rlx, or put it on your login shell's PATH.";

/// The private server [`SOCKET_VAR`] names, `None` when it isn't set (rlx's fleet then).
/// Set to anything that isn't a socket, it is refused: the variable exists to keep the app off
/// the fleet, so the fleet is never shown in its place.
fn private_server(var: Option<OsString>) -> Result<Option<Socket>, String> {
    match var {
        None => Ok(None),
        Some(value) => value
            .to_str()
            .and_then(|v| Socket::parse(v).ok())
            .map(Some)
            .ok_or_else(|| format!("{SOCKET_VAR} is not a tmux socket")),
    }
}

struct Ready {
    tmux: TmuxBackend,
    rlx: Option<PathBuf>,
    /// The server is rlx's fleet, so rlx is asked who its panes are.
    fleet: bool,
    /// Why nothing may be shown ([`SOCKET_VAR`] set to something that isn't a socket).
    refused: Option<String>,
}

impl Ready {
    fn allowed(&self) -> Result<(), TerminalError> {
        match &self.refused {
            Some(reason) => Err(TerminalError::Unavailable(reason.clone())),
            None => Ok(()),
        }
    }
}

/// The app's terminal state. Resolved on first use (the login shell is asked then), so the
/// app's start never waits for it.
#[derive(Default)]
pub struct Terminals {
    ready: OnceLock<Ready>,
    /// The panes the last agent list showed: the only ones a view may open. What the UI sends
    /// is checked against it, so the webview can't reach another server's or another pane.
    listed: Mutex<HashSet<PaneTarget>>,
    /// The views opened through [`Terminals::open`], so through that check: the only ones
    /// typed into, sized or acknowledged.
    opened: Mutex<HashSet<ViewId>>,
}

impl Terminals {
    fn get(&self) -> &Ready {
        self.ready
            .get_or_init(|| match private_server(std::env::var_os(SOCKET_VAR)) {
                Ok(private) => {
                    let fleet = private.is_none();
                    let socket = private.unwrap_or_else(|| {
                        Socket::parse(tmux::FLEET_SOCKET).expect("the fleet socket name is valid")
                    });
                    let env = env::ToolEnv::resolve();
                    let rlx = env.find("rlx");
                    Ready {
                        tmux: TmuxBackend::new(env, vec![socket]),
                        rlx,
                        fleet,
                        refused: None,
                    }
                }
                Err(reason) => Ready {
                    tmux: TmuxBackend::new(env::ToolEnv::current(), Vec::new()),
                    rlx: None,
                    fleet: false,
                    refused: Some(reason),
                },
            })
    }

    /// Over `tmux` alone (tests): no rlx, so its panes are listed as tmux names them.
    #[cfg(test)]
    fn over(tmux: TmuxBackend, refused: Option<String>) -> Self {
        let terminals = Self::default();
        let _ = terminals.ready.set(Ready {
            tmux,
            rlx: None,
            fleet: false,
            refused,
        });
        terminals
    }

    fn listed(&self) -> std::sync::MutexGuard<'_, HashSet<PaneTarget>> {
        self.listed.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn opened(&self, view: ViewId) -> Result<(), TerminalError> {
        let opened = self.opened.lock().unwrap_or_else(|p| p.into_inner());
        if opened.contains(&view) {
            Ok(())
        } else {
            Err(TerminalError::Refused(NOT_OPENED.into()))
        }
    }

    /// Whether anything can be shown. rlx's fleet needs rlx too: it names the agents.
    pub fn status(&self) -> Status {
        let ready = self.get();
        if let Some(reason) = &ready.refused {
            return Status::Unavailable {
                reason: reason.clone(),
            };
        }
        match ready.tmux.status() {
            Status::Unavailable { reason } => Status::Unavailable { reason },
            _ if ready.fleet && ready.rlx.is_none() => Status::Unavailable {
                reason: NO_RLX.into(),
            },
            status => status,
        }
    }

    /// rlx's agents joined with the fleet server's panes.
    pub fn agents(&self) -> Result<Vec<Agent>, TerminalError> {
        let ready = self.get();
        ready.allowed()?;
        let panes = ready.tmux.list_panes()?;
        let listings = match (&ready.rlx, ready.fleet) {
            (Some(rlx), true) => {
                // rlx's projects; the fleet server's session names only when rlx can't say.
                let codenames = fleet::projects(rlx, ready.tmux.env()).unwrap_or_else(|| {
                    let mut names: Vec<String> = panes
                        .iter()
                        .filter_map(|p| fleet::codename(&p.session).map(str::to_owned))
                        .collect();
                    names.sort();
                    names.dedup();
                    names
                });
                fleet::listings(rlx, ready.tmux.env(), &codenames)
            }
            _ => Vec::new(),
        };
        let agents = fleet::join(&panes, &listings);
        *self.listed() = agents.iter().filter_map(|a| a.target.clone()).collect();
        Ok(agents)
    }

    /// Opens a view of `target`, which must be a pane the last agent list showed.
    pub fn open(&self, target: &PaneTarget, sink: Sink) -> Result<ViewId, TerminalError> {
        let ready = self.get();
        ready.allowed()?;
        if !self.listed().contains(target) {
            return Err(TerminalError::Refused(NOT_LISTED.into()));
        }
        // rlxd later: the agent's host picks the backend.
        let view = ready.tmux.open(target, sink)?;
        self.opened
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(view);
        Ok(view)
    }

    pub fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError> {
        self.opened(view)?;
        self.get().tmux.write(view, input)
    }

    pub fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        self.opened(view)?;
        self.get().tmux.resize(view, cols, rows)
    }

    pub fn ack(&self, view: ViewId, bytes: usize) {
        if self.opened(view).is_ok() {
            self.get().tmux.ack(view, bytes);
        }
    }

    pub fn close(&self, view: ViewId) {
        let opened = self
            .opened
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&view);
        if opened {
            self.get().tmux.close(view);
        }
    }
}

/// Runs `work` off the async runtime's threads: tmux and rlx calls block.
async fn blocking<R: Runtime, T: Send + 'static>(
    app: AppHandle<R>,
    work: impl FnOnce(&Terminals) -> Result<T, TerminalError> + Send + 'static,
) -> Result<T, TerminalError> {
    tauri::async_runtime::spawn_blocking(move || work(&app.state::<Terminals>()))
        .await
        .map_err(|e| TerminalError::Tmux(e.to_string()))?
}

#[tauri::command]
pub async fn terminal_status<R: Runtime>(app: AppHandle<R>) -> Result<Status, TerminalError> {
    blocking(app, |t| Ok(t.status())).await
}

#[tauri::command]
pub async fn terminal_agents<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Agent>, TerminalError> {
    blocking(app, Terminals::agents).await
}

#[tauri::command]
pub async fn terminal_open<R: Runtime>(
    app: AppHandle<R>,
    target: PaneTarget,
    events: Channel<ViewEvent>,
) -> Result<ViewId, TerminalError> {
    let sink: Sink = Arc::new(move |event| {
        let _ = events.send(event);
    });
    blocking(app, move |t| t.open(&target, sink)).await
}

#[tauri::command]
pub async fn terminal_write<R: Runtime>(
    app: AppHandle<R>,
    view: ViewId,
    input: Input,
) -> Result<(), TerminalError> {
    blocking(app, move |t| t.write(view, input)).await
}

#[tauri::command]
pub async fn terminal_resize<R: Runtime>(
    app: AppHandle<R>,
    view: ViewId,
    cols: u16,
    rows: u16,
) -> Result<(), TerminalError> {
    blocking(app, move |t| t.resize(view, cols, rows)).await
}

#[tauri::command]
pub async fn terminal_ack<R: Runtime>(
    app: AppHandle<R>,
    view: ViewId,
    bytes: usize,
) -> Result<(), TerminalError> {
    blocking(app, move |t| {
        t.ack(view, bytes);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn terminal_close<R: Runtime>(
    app: AppHandle<R>,
    view: ViewId,
) -> Result<(), TerminalError> {
    blocking(app, move |t| {
        t.close(view);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_private_server_that_isn_t_a_socket_is_refused_never_the_fleet() {
        assert_eq!(private_server(None), Ok(None));
        assert_eq!(
            private_server(Some("rlxapp-test-1a".into())),
            Ok(Some(Socket::parse("rlxapp-test-1a").unwrap()))
        );
        for bad in ["", "../x y", "x;y", "-L", "tmp/asq"] {
            assert_eq!(
                private_server(Some(bad.into())),
                Err("RLXAPP_TMUX_SOCKET is not a tmux socket".to_owned()),
                "{bad:?}"
            );
        }
        let refused = Terminals::over(
            TmuxBackend::new(env::ToolEnv::current(), Vec::new()),
            Some("RLXAPP_TMUX_SOCKET is not a tmux socket".into()),
        );
        assert_eq!(
            refused.status(),
            Status::Unavailable {
                reason: "RLXAPP_TMUX_SOCKET is not a tmux socket".into()
            }
        );
        assert!(matches!(
            refused.agents(),
            Err(TerminalError::Unavailable(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_view_opens_only_a_pane_the_agent_list_showed() {
        use tmux::testkit::{TestServer, recorder};
        let (Some(a), Some(b)) = (
            TestServer::start("sleep 600"),
            TestServer::start("sleep 600"),
        ) else {
            return;
        };
        let terminals = Terminals::over(a.backend(), None);
        let mine = PaneTarget {
            socket: a.socket.clone(),
            pane_id: a.first_pane(),
        };
        let refused = |target: &PaneTarget| {
            matches!(
                terminals.open(target, recorder().0),
                Err(TerminalError::Refused(ref why)) if why == NOT_LISTED
            )
        };
        // Nothing is listed yet.
        assert!(refused(&mine));
        let agents = terminals.agents().unwrap();
        assert_eq!(
            agents
                .iter()
                .filter_map(|a| a.target.clone())
                .collect::<Vec<_>>(),
            std::slice::from_ref(&mine)
        );
        // Another server's pane, and this pane id on another server, are refused.
        let theirs = PaneTarget {
            socket: b.socket.clone(),
            pane_id: b.first_pane(),
        };
        assert!(refused(&theirs));
        assert!(refused(&PaneTarget {
            socket: b.socket.clone(),
            pane_id: mine.pane_id.clone(),
        }));
        assert!(
            b.clients().is_empty(),
            "nothing attached to the other server"
        );
        // Nothing can be typed into or sized but a view opened here.
        let not_opened = |result: Result<(), TerminalError>| matches!(result, Err(TerminalError::Refused(ref why)) if why == NOT_OPENED);
        let text = || Input::Text { data: "x".into() };
        assert!(not_opened(terminals.write(0, text())));
        assert!(not_opened(terminals.resize(0, 80, 24)));
        // The listed one opens, and takes keys until it is closed.
        let view = terminals.open(&mine, recorder().0).unwrap();
        terminals.write(view, text()).unwrap();
        terminals.close(view);
        assert!(not_opened(terminals.write(view, text())));
        assert!(not_opened(terminals.resize(view, 80, 24)));
    }
}
