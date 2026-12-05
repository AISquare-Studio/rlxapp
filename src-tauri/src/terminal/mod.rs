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
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};
use tmux::TmuxBackend;

/// Names a tmux socket to show instead of rlx's fleet server (`asq`): screenshots and manual
/// checks on a private server. rlx isn't asked for agents then.
pub const SOCKET_VAR: &str = "RLXAPP_TMUX_SOCKET";

/// What the screen says when rlx isn't on the login shell's PATH (or the usual places).
pub const NO_RLX: &str = "rlx not found. Install rlx, or put it on your login shell's PATH.";

struct Ready {
    tmux: TmuxBackend,
    rlx: Option<PathBuf>,
    /// The server is rlx's fleet, so rlx is asked who its panes are.
    fleet: bool,
}

/// The app's terminal state. Resolved on first use (the login shell is asked then), so the
/// app's start never waits for it.
#[derive(Default)]
pub struct Terminals {
    ready: OnceLock<Ready>,
}

impl Terminals {
    fn get(&self) -> &Ready {
        self.ready.get_or_init(|| {
            let private = std::env::var(SOCKET_VAR)
                .ok()
                .and_then(|s| Socket::parse(&s).ok());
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
            }
        })
    }

    /// Whether anything can be shown. rlx's fleet needs rlx too: it names the agents.
    pub fn status(&self) -> Status {
        let ready = self.get();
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
        Ok(fleet::join(&panes, &listings))
    }

    pub fn open(&self, target: &PaneTarget, sink: Sink) -> Result<ViewId, TerminalError> {
        // rlxd later: the agent's host picks the backend.
        self.get().tmux.open(target, sink)
    }

    pub fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError> {
        self.get().tmux.write(view, input)
    }

    pub fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        self.get().tmux.resize(view, cols, rows)
    }

    pub fn ack(&self, view: ViewId, bytes: usize) {
        self.get().tmux.ack(view, bytes);
    }

    pub fn close(&self, view: ViewId) {
        self.get().tmux.close(view);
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
