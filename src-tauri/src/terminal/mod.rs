//! Terminals: a fleet agent's real pane, in the app (docs/architecture.md "Terminals").
//!
//! The UI talks to [`Terminals`], which holds two [`backend::TerminalBackend`]s, tmux
//! ([`tmux::TmuxBackend`]) and rlxd ([`rlxd::RlxdBackend`]), and picks one per agent by its
//! fleet `host`: each agent's target says which ([`backend::Target`]). Stability rules bind
//! everything here: rlx.app never starts a tmux server or rlxd, and never ends a process or a
//! PTY (the allowlists, [`allowlist`]); the app quitting, crashing or being force-quit leaves
//! every server, rlxd and PTY as it was; an agent's window (or PTY) is sized only when the
//! user asks; a view opens only what the last agent list showed.
//!
//! The rlx home has one resolver ([`home::of`]): rlxd is reached at its answer, and every rlx
//! call carries it as `RLX_HOME` ([`fleet::run`], the one runner rlx calls go through).

pub mod allowlist;
pub mod backend;
#[cfg(feature = "terminal-drive")]
pub mod drive;
pub mod env;
pub mod fleet;
pub mod home;
pub mod rlxd;
pub mod tmux;

use backend::{
    Host, Input, Sink, Socket, Status, Target, TerminalBackend, TerminalError, ViewEvent, ViewId,
};
#[cfg(test)]
use fleet::{Agent, Ptys};
use rlxd::RlxdBackend;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};
use tmux::TmuxBackend;

/// Names a tmux socket to show instead of rlx's fleet server (`asq`): screenshots and manual
/// checks on a private server. rlx isn't asked for agents then.
pub const SOCKET_VAR: &str = "RLXAPP_TMUX_SOCKET";

/// With [`SOCKET_VAR`], in a test build only: `1` says the server it names is an rlx fleet's, so
/// rlx names its agents and rlxd is the home's, as for rlx's own fleet, from this process's
/// environment (the Terminals check's rlxd part). rlx itself ignores it.
pub const FLEET_VAR: &str = "RLXAPP_TMUX_FLEET";

/// rlx's own bundle identifier, tauri.conf.json's (a test holds them equal). A build under any
/// other, such as a check build made with `--config`, is a test build: it reaches a fleet only
/// where it is told ([`reach`]).
pub(crate) const RLX_ID: &str = "studio.aisquare.rlx";

/// What a test build shows when no private server is named. It then starts no tmux client and
/// no rlx, so a hand-launched test build never reaches the owner's fleet server (asq), the rlx on
/// the login shell's PATH or its rlx home.
pub const TEST_BUILD: &str = "Test build: no fleet connected. It shows only the private tmux server RLXAPP_TMUX_SOCKET names.";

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

/// Where the app looks for agents: from its build's identifier, [`SOCKET_VAR`] and [`FLEET_VAR`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Reach {
    /// rlx's fleet server (asq), with rlx and rlxd as the login shell says: rlx itself's.
    Fleet,
    /// A private server: its sessions are the projects, and rlx isn't asked for agents.
    Private(Socket),
    /// A private server that is a fleet's (a test build told so, [`FLEET_VAR`]): rlx names its
    /// agents and rlxd is the home's, as this process's environment says (no login shell).
    PrivateFleet(Socket),
    /// Nothing: no tmux client and no rlx. Why, for the UI; `quiet` for a test build that wasn't
    /// told where a fleet is, a state the fleet read shows as such, not a failure.
    Nothing { reason: String, quiet: bool },
}

/// [`Reach`] for a build whose identifier is `identifier`, given [`SOCKET_VAR`] and [`FLEET_VAR`].
/// rlx itself ([`RLX_ID`]) reaches its fleet, or the private server named. Any other build reaches
/// only a private server named, so with none named it reaches nothing.
pub(crate) fn reach(identifier: &str, socket: Option<OsString>, fleet: Option<OsString>) -> Reach {
    let private = match private_server(socket) {
        Ok(private) => private,
        Err(reason) => {
            return Reach::Nothing {
                reason,
                quiet: false,
            };
        }
    };
    let told_fleet = fleet.as_deref() == Some(std::ffi::OsStr::new("1"));
    match (identifier == RLX_ID, private) {
        (true, None) => Reach::Fleet,
        (true, Some(socket)) => Reach::Private(socket),
        (false, None) => Reach::Nothing {
            reason: TEST_BUILD.into(),
            quiet: true,
        },
        (false, Some(socket)) if told_fleet => Reach::PrivateFleet(socket),
        (false, Some(socket)) => Reach::Private(socket),
    }
}

struct Ready {
    tmux: TmuxBackend,
    rlxd: RlxdBackend,
    /// rlx: asked who the agents are when the server is its fleet.
    rlx: Option<PathBuf>,
    /// The server is rlx's fleet, so rlx is asked who its panes are.
    fleet: bool,
    /// Why nothing may be shown ([`SOCKET_VAR`] set to something that isn't a socket, or a test
    /// build told of no server).
    refused: Option<String>,
    /// The refusal is a test build's quiet state ([`Reach::Nothing`]'s `quiet`).
    quiet: bool,
}

impl Ready {
    /// What `reach` reaches. `env(login)` gives the tools' environment: the login shell's over
    /// this process's when `login`, this process's alone otherwise. Nothing runs here: tmux and
    /// rlx are only looked for, and for [`Reach::Nothing`] not even that.
    fn of(reach: Reach, env: impl FnOnce(bool) -> env::ToolEnv) -> Self {
        let (socket, fleet, login) = match reach {
            Reach::Fleet => (
                Socket::parse(tmux::FLEET_SOCKET).expect("the fleet socket name is valid"),
                true,
                true,
            ),
            Reach::Private(socket) => (socket, false, true),
            Reach::PrivateFleet(socket) => (socket, true, false),
            Reach::Nothing { reason, quiet } => {
                return Ready {
                    tmux: TmuxBackend::new(env::ToolEnv::current(), Vec::new()),
                    rlxd: RlxdBackend::new(None),
                    rlx: None,
                    fleet: false,
                    refused: Some(reason),
                    quiet,
                };
            }
        };
        let env = env(login);
        // The one home: rlxd is reached at it, and fleet::run tells rlx it.
        let home = home::of(&env);
        let rlx = env.find("rlx");
        Ready {
            tmux: TmuxBackend::new(env, vec![socket]),
            rlxd: RlxdBackend::new(home.filter(|_| fleet)),
            rlx,
            fleet,
            refused: None,
            quiet: false,
        }
    }

    fn allowed(&self) -> Result<(), TerminalError> {
        match &self.refused {
            Some(reason) => Err(TerminalError::Unavailable(reason.clone())),
            None => Ok(()),
        }
    }
}

/// What the fleet shell reads with ([`Terminals::tools`]).
pub(crate) struct Tools<'a> {
    pub tmux: &'a TmuxBackend,
    pub rlxd: &'a RlxdBackend,
    pub rlx: Option<&'a std::path::Path>,
    pub fleet: bool,
}

/// The app's terminal state. Resolved on first use (the login shell is asked then), so the
/// app's start never waits for it.
#[derive(Default)]
pub struct Terminals {
    ready: OnceLock<Ready>,
    /// What the last agent list showed: the only panes and PTYs a view may open. What the UI
    /// sends is checked against it, so the webview can't reach another server's pane, or a PTY
    /// no listed agent has.
    listed: Mutex<HashSet<Target>>,
    /// The views opened through [`Terminals::open`], so through that check: the only ones
    /// typed into, sized or acknowledged. Each is its backend's view, by the app's own id, with
    /// the target it shows: a view whose target the last list no longer has takes no keys and
    /// no size until it is closed.
    opened: Mutex<HashMap<ViewId, (Target, ViewId)>>,
    next_view: Mutex<ViewId>,
}

impl Terminals {
    fn get(&self) -> &Ready {
        self.ready.get_or_init(|| {
            let reach = reach(
                crate::dashboards::identifier(),
                std::env::var_os(SOCKET_VAR),
                std::env::var_os(FLEET_VAR),
            );
            Ready::of(reach, |login| {
                if login {
                    env::ToolEnv::resolve()
                } else {
                    env::ToolEnv::current()
                }
            })
        })
    }

    /// Over what `reach` reaches, in `env` (the rlx tests, which are Unix's: a stand-in tmux and
    /// rlx on its PATH).
    #[cfg(all(test, unix))]
    pub(crate) fn reaching(reach: Reach, env: env::ToolEnv) -> Self {
        let terminals = Self::default();
        let _ = terminals.ready.set(Ready::of(reach, |_| env));
        terminals
    }

    /// Why nothing is shown, when that is this build's state rather than a failure: a test build
    /// told of no private server ([`TEST_BUILD`]). The fleet read says it as its status.
    pub(crate) fn unconnected(&self) -> Option<&str> {
        let ready = self.get();
        ready.refused.as_deref().filter(|_| ready.quiet)
    }

    /// Over `tmux` alone (tests): no rlx, so its panes are listed as tmux names them.
    #[cfg(test)]
    fn over(tmux: TmuxBackend, refused: Option<String>) -> Self {
        Self::with(tmux, RlxdBackend::new(None), None, refused)
    }

    /// Over the given backends and rlx (tests, the fleet shell's in src/rlx too).
    #[cfg(test)]
    pub(crate) fn with(
        tmux: TmuxBackend,
        rlxd: RlxdBackend,
        rlx: Option<PathBuf>,
        refused: Option<String>,
    ) -> Self {
        let terminals = Self::default();
        let fleet = rlx.is_some();
        let _ = terminals.ready.set(Ready {
            tmux,
            rlxd,
            rlx,
            fleet,
            refused,
            quiet: false,
        });
        terminals
    }

    fn listed(&self) -> std::sync::MutexGuard<'_, HashSet<Target>> {
        self.listed.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn opened(&self, view: ViewId) -> Result<(Host, ViewId), TerminalError> {
        let opened = self.opened.lock().unwrap_or_else(|p| p.into_inner());
        opened
            .get(&view)
            .map(|(target, inner)| (target.host(), *inner))
            .ok_or_else(|| TerminalError::Refused(NOT_OPENED.into()))
    }

    /// An opened view whose target the last list still shows: what may be typed into or sized.
    fn still_listed(&self, view: ViewId) -> Result<(Host, ViewId), TerminalError> {
        let target = self
            .opened
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&view)
            .map(|(target, _)| target.clone())
            .ok_or_else(|| TerminalError::Refused(NOT_OPENED.into()))?;
        if !self.listed().contains(&target) {
            return Err(TerminalError::Refused(NOT_LISTED.into()));
        }
        self.opened(view)
    }

    /// Whether anything can be shown. rlx's fleet needs rlx too: it names the agents. With no
    /// tmux server (or no tmux, as on Windows), rlx may still list rlxd agents, so the list is
    /// asked for: it says "No rlx fleet is running" itself when there are none.
    pub fn status(&self) -> Status {
        let ready = self.get();
        if let Some(reason) = &ready.refused {
            return Status::Unavailable {
                reason: reason.clone(),
            };
        }
        match ready.tmux.status() {
            Status::Unavailable { .. } | Status::NoFleet if ready.fleet && ready.rlx.is_some() => {
                Status::Ready
            }
            Status::Unavailable { reason } => Status::Unavailable { reason },
            _ if ready.fleet && ready.rlx.is_none() => Status::Unavailable {
                reason: NO_RLX.into(),
            },
            status => status,
        }
    }

    /// rlx's agents (by codename) joined with the fleet server's panes and rlxd's PTYs: the
    /// terminal tests' list. The app's is the fleet shell's (src/rlx, by project id). It sets no
    /// gate: the fleet read is the gate's only writer (the tests set it from this list
    /// themselves, `tests::listed_agents`).
    #[cfg(test)]
    pub fn agents(&self) -> Result<Vec<Agent>, TerminalError> {
        let ready = self.get();
        ready.allowed()?;
        // No tmux server (or no tmux) is no tmux panes: rlx may still list rlxd agents.
        let (panes, no_panes) = match ready.tmux.list_panes() {
            Ok(panes) => (panes, None),
            Err(error) if ready.fleet && ready.rlx.is_some() => (Vec::new(), Some(error)),
            Err(error) => return Err(error),
        };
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
        let mut agents = fleet::join(&panes, &listings);
        // Only a running rlxd agent (one with a PTY) has anything to ask rlxd about: an ended
        // one's row (`fleet ls --all` keeps them) has none.
        let rlxd_agents = agents
            .iter()
            .any(|a| matches!(a.target, Some(Target::Rlxd(_))));
        if let Some(error) = no_panes
            && !rlxd_agents
        {
            // A tmux-only fleet with no server: as before rlxd, "No rlx fleet is running".
            return Err(error);
        }
        // rlxd is asked only when the list has a running rlxd agent; the connection is let go
        // of after unless a view holds it (lazy: rule 2).
        if rlxd_agents {
            let ptys = match ready.rlxd.list_panes() {
                Ok(ptys) => Ptys::Listed(
                    ptys.into_iter()
                        .filter_map(|p| {
                            backend::PtyId::parse(&p.pty_id)
                                .ok()
                                .map(|id| (id, p.cols, p.rows))
                        })
                        .collect(),
                ),
                // Not running, or too old: the rows stay, and opening one says why.
                Err(_) => Ptys::Unknown,
            };
            fleet::with_ptys(&mut agents, &ptys);
        }
        Ok(agents)
    }

    /// What the fleet shell (src/rlx) reads with: the tmux and rlxd backends, rlx, and whether
    /// the server is rlx's fleet (else a private one, and rlx isn't asked).
    pub(crate) fn tools(&self) -> Result<Tools<'_>, TerminalError> {
        let ready = self.get();
        ready.allowed()?;
        Ok(Tools {
            tmux: &ready.tmux,
            rlxd: &ready.rlxd,
            rlx: ready.rlx.as_deref(),
            fleet: ready.fleet,
        })
    }

    /// The panes and PTYs the fleet shell's reads showed, every project's, rlxd's included: the
    /// only ones a view may open (the listed-target gate). Set on every read.
    pub(crate) fn set_listed(&self, targets: impl IntoIterator<Item = Target>) {
        *self.listed() = targets.into_iter().collect();
    }

    /// Opens a view of `target`, which must be a pane (or PTY) the last agent list showed. Its
    /// host picks the backend.
    pub fn open(&self, target: &Target, sink: Sink) -> Result<ViewId, TerminalError> {
        let ready = self.get();
        ready.allowed()?;
        if !self.listed().contains(target) {
            return Err(TerminalError::Refused(NOT_LISTED.into()));
        }
        let inner = match target {
            Target::Tmux(pane) => ready.tmux.open(pane, sink)?,
            Target::Rlxd(pty) => ready.rlxd.open(pty, sink)?,
        };
        let view = {
            let mut next = self.next_view.lock().unwrap_or_else(|p| p.into_inner());
            *next += 1;
            *next
        };
        self.opened
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(view, (target.clone(), inner));
        Ok(view)
    }

    /// Types into a view, while its target is still listed.
    pub fn write(&self, view: ViewId, input: Input) -> Result<(), TerminalError> {
        match self.still_listed(view)? {
            (Host::Tmux, inner) => self.get().tmux.write(inner, input),
            (Host::Rlxd, inner) => self.get().rlxd.write(inner, input),
        }
    }

    /// Sizes a view's pane or PTY, while its target is still listed.
    pub fn resize(&self, view: ViewId, cols: u16, rows: u16) -> Result<(), TerminalError> {
        match self.still_listed(view)? {
            (Host::Tmux, inner) => self.get().tmux.resize(inner, cols, rows),
            (Host::Rlxd, inner) => self.get().rlxd.resize(inner, cols, rows),
        }
    }

    pub fn ack(&self, view: ViewId, bytes: usize) {
        match self.opened(view) {
            Ok((Host::Tmux, inner)) => self.get().tmux.ack(inner, bytes),
            Ok((Host::Rlxd, inner)) => self.get().rlxd.ack(inner, bytes),
            Err(_) => {}
        }
    }

    pub fn close(&self, view: ViewId) {
        let opened = self
            .opened
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&view)
            .map(|(target, inner)| (target.host(), inner));
        match opened {
            Some((Host::Tmux, inner)) => self.get().tmux.close(inner),
            Some((Host::Rlxd, inner)) => self.get().rlxd.close(inner),
            None => {}
        }
    }
}

/// Runs `work` off the async runtime's threads: tmux, rlx and rlxd calls block.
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
pub async fn terminal_open<R: Runtime>(
    app: AppHandle<R>,
    target: Target,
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
    #[cfg(unix)]
    use backend::PaneTarget;

    /// The agent list, and the gate set from it, as the fleet read sets it in the app: what it
    /// lists may be opened; when it fails, nothing.
    pub(super) fn listed_agents(terminals: &Terminals) -> Result<Vec<Agent>, TerminalError> {
        let agents = terminals.agents();
        terminals.set_listed(
            agents
                .iter()
                .flatten()
                .filter_map(|a| a.target.clone())
                .collect::<Vec<_>>(),
        );
        agents
    }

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
            listed_agents(&refused),
            Err(TerminalError::Unavailable(_))
        ));
    }

    #[test]
    fn rlx_itself_reaches_its_fleet_and_a_test_build_only_a_private_server_it_is_told_of() {
        let var = |v: &str| Some(OsString::from(v));
        let private = || Socket::parse("rlxapp-test-1a").unwrap();
        let not_a_socket = || Reach::Nothing {
            reason: "RLXAPP_TMUX_SOCKET is not a tmux socket".into(),
            quiet: false,
        };
        // rlx itself, as before: its fleet, or the private server named. FLEET_VAR is ignored.
        assert_eq!(RLX_ID, crate::BUNDLE_ID);
        assert_eq!(
            crate::dashboards::identifier(),
            RLX_ID,
            "cargo test builds rlx itself"
        );
        assert_eq!(reach(RLX_ID, None, None), Reach::Fleet);
        assert_eq!(reach(RLX_ID, None, var("1")), Reach::Fleet);
        assert_eq!(
            reach(RLX_ID, var("rlxapp-test-1a"), None),
            Reach::Private(private())
        );
        assert_eq!(
            reach(RLX_ID, var("rlxapp-test-1a"), var("1")),
            Reach::Private(private())
        );
        assert_eq!(reach(RLX_ID, var("x;y"), None), not_a_socket());
        // Any other identifier (the check build's, any other): nothing, unless a private server
        // is named; a fleet only when FLEET_VAR says so, on that server.
        for id in [
            format!("{RLX_ID}.check"),
            "com.example.rlx".into(),
            String::new(),
        ] {
            let quiet = || Reach::Nothing {
                reason: TEST_BUILD.into(),
                quiet: true,
            };
            assert_eq!(reach(&id, None, None), quiet(), "{id}");
            assert_eq!(reach(&id, None, var("1")), quiet(), "{id}");
            assert_eq!(
                reach(&id, var("rlxapp-test-1a"), None),
                Reach::Private(private())
            );
            assert_eq!(
                reach(&id, var("rlxapp-test-1a"), var("yes")),
                Reach::Private(private())
            );
            assert_eq!(
                reach(&id, var("/tmp/rlxapp-tmux.x/tmux-501/asq"), var("1")),
                Reach::PrivateFleet(Socket::parse("/tmp/rlxapp-tmux.x/tmux-501/asq").unwrap())
            );
            assert_eq!(reach(&id, var("x;y"), var("1")), not_a_socket());
        }
    }

    #[test]
    fn only_rlx_s_fleet_and_a_private_server_read_the_login_shell_and_nothing_reads_anything() {
        let login_of = |reach: Reach| {
            let mut asked = None;
            let ready = Ready::of(reach, |login| {
                asked = Some(login);
                env::ToolEnv::default()
            });
            (
                asked,
                ready.fleet,
                ready.refused.is_some(),
                ready.tmux.sockets().len(),
            )
        };
        let private = || Socket::parse("rlxapp-test-1a").unwrap();
        assert_eq!(login_of(Reach::Fleet), (Some(true), true, false, 1));
        assert_eq!(
            login_of(Reach::Private(private())),
            (Some(true), false, false, 1)
        );
        assert_eq!(
            login_of(Reach::PrivateFleet(private())),
            (Some(false), true, false, 1)
        );
        let nothing = Reach::Nothing {
            reason: TEST_BUILD.into(),
            quiet: true,
        };
        assert_eq!(login_of(nothing), (None, false, true, 0));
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
        let mine = Target::Tmux(PaneTarget {
            socket: a.socket.clone(),
            pane_id: a.first_pane(),
        });
        let refused = |target: &Target| {
            matches!(
                terminals.open(target, recorder().0),
                Err(TerminalError::Refused(ref why)) if why == NOT_LISTED
            )
        };
        // Nothing is listed yet.
        assert!(refused(&mine));
        let agents = listed_agents(&terminals).unwrap();
        assert_eq!(
            agents
                .iter()
                .filter_map(|a| a.target.clone())
                .collect::<Vec<_>>(),
            std::slice::from_ref(&mine)
        );
        // Another server's pane, and this pane id on another server, are refused.
        let theirs = Target::Tmux(PaneTarget {
            socket: b.socket.clone(),
            pane_id: b.first_pane(),
        });
        assert!(refused(&theirs));
        assert!(refused(&Target::Tmux(PaneTarget {
            socket: b.socket.clone(),
            pane_id: mine.pane().unwrap().pane_id.clone(),
        })));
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

/// Terminals over a private tmux server, a private rlxd and a stand-in rlx that prints a fleet
/// listing the test writes: never rlx's fleet, the real home or its rlxd.
#[cfg(all(test, unix))]
mod fleet_tests {
    use super::tests::listed_agents;
    use super::*;
    use backend::{PaneTarget, PtyTarget};
    use rlxd::testkit::{LIMIT, TestRlxd};
    use std::path::{Path, PathBuf};
    use tmux::testkit::{Shown, TestServer, eventually, recorder};

    /// A stand-in rlx in `dir`: one project, `demo`, whose `fleet ls` is `dir/listing.json`.
    fn fake_rlx(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("rlx");
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\ncase \"$2\" in project) echo '[{{\"codename\": \"demo\"}}]' ;; \
                 *) cat '{}' ;; esac\n",
                dir.join("listing.json").display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// The tool environment as a login shell naming `home` would give it, its user home
    /// directory a throwaway one in `dir`: rlx's runner resolves the home from this, never
    /// from the real one.
    fn shell(home: &Path, dir: &Path) -> env::ToolEnv {
        let user = dir.join("user");
        std::fs::create_dir_all(&user).unwrap();
        env::ToolEnv::current()
            .with("HOME", user.into_os_string())
            .with(home::HOME_VAR, home.as_os_str().to_owned())
    }

    /// A tmux backend over `socket`, in [`shell`]'s environment.
    fn tmux_over(socket: Socket, home: &Path, dir: &Path) -> TmuxBackend {
        TmuxBackend::new(shell(home, dir), vec![socket])
    }

    fn list(dir: &Path, agents: &[serde_json::Value]) {
        let listing = serde_json::json!({
            "project": {"id": "prj_demo"}, "name": "demo-app", "codename": "demo",
            "tmux_session": "asq-demo", "spawn_host": "rlxd", "agents": agents
        });
        std::fs::write(dir.join("listing.json"), listing.to_string()).unwrap();
    }

    /// A row in 0.11.0's pinned shape: every key, the other host's null.
    fn row(label: &str, tmux: Option<(&str, &str)>, pty: Option<&str>) -> serde_json::Value {
        serde_json::json!({
            "agent": {"id": format!("agt_{label}"), "project_id": "prj_demo", "label": label,
                      "role": "coder", "tmux_socket": tmux.map(|t| t.0),
                      "pane_id": tmux.map(|t| t.1), "socket_path": null, "pty_id": pty,
                      "cwd": "/work/demo", "created_at": "2026-12-07T10:00:00Z",
                      "ended_at": null},
            "state": "live", "host": if pty.is_some() { "rlxd" } else { "tmux" },
            "tmux_session": tmux.map(|_| "asq-demo"), "socket_at": null, "held": false
        })
    }

    fn no_server(home: &Path, dir: &Path) -> TmuxBackend {
        let name = format!("rlxapp-test-{}-none", std::process::id());
        tmux_over(Socket::parse(&name).unwrap(), home, dir)
    }

    fn scratch(rlxd: &TestRlxd) -> PathBuf {
        let dir = rlxd.home().join("fake-rlx");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn an_rlxd_view_opens_only_a_pty_the_agent_list_showed() {
        let Some(rlxd) = TestRlxd::start() else {
            return;
        };
        let mine = Target::Rlxd(rlxd.spawn("sleep 600"));
        let theirs = Target::Rlxd(rlxd.spawn("sleep 600"));
        let Target::Rlxd(PtyTarget { pty_id }) = &mine else {
            unreachable!()
        };
        let dir = scratch(&rlxd);
        list(&dir, &[row("coder", None, Some(pty_id.as_str()))]);
        let terminals = Terminals::with(
            no_server(rlxd.home(), &dir),
            rlxd.backend(),
            Some(fake_rlx(&dir)),
            None,
        );
        let refused = |target: &Target| {
            matches!(
                terminals.open(target, recorder().0),
                Err(TerminalError::Refused(ref why)) if why == NOT_LISTED
            )
        };
        // Nothing is listed yet, and nothing has connected to rlxd.
        assert!(refused(&mine));
        assert_eq!(rlxd.tui_clients(), 0);
        // No tmux server: the list is rlx's rlxd agent alone.
        assert_eq!(terminals.status(), Status::Ready);
        let agents = listed_agents(&terminals).unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!((agents[0].host, agents[0].cols), (Host::Rlxd, Some(80)));
        assert_eq!(agents[0].target.as_ref(), Some(&mine));
        // Listing asked rlxd and let go: with no view open, no connection is held.
        eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
        // Another PTY of the same rlxd, unlisted, is refused.
        assert!(refused(&theirs));
        let not_opened = |result: Result<(), TerminalError>| matches!(result, Err(TerminalError::Refused(ref why)) if why == NOT_OPENED);
        let text = || Input::Text { data: "x".into() };
        assert!(not_opened(terminals.write(0, text())));
        assert!(not_opened(terminals.resize(0, 80, 24)));
        let view = terminals.open(&mine, recorder().0).unwrap();
        terminals.write(view, text()).unwrap();
        terminals.close(view);
        assert!(not_opened(terminals.write(view, text())));
        assert!(not_opened(terminals.resize(view, 80, 24)));
        // The view closed (the screen left): still listed, nothing is held.
        eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
        // A view left open whose PTY then ends, with no list after: nothing is held either.
        let (sink, rx) = recorder();
        let view = terminals.open(&mine, sink).unwrap();
        let mut shown = Shown::default();
        shown.until(&rx, LIMIT, |s| !s.screens.is_empty());
        assert_eq!(rlxd.tui_clients(), 2);
        let Target::Rlxd(pty) = &mine else {
            unreachable!()
        };
        rlxd.kill(pty);
        shown.until(&rx, LIMIT, |s| s.ended.is_some());
        eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
        terminals.close(view);
        list(&dir, &[]);
        assert_eq!(listed_agents(&terminals), Err(TerminalError::NoFleet));
        assert!(refused(&mine), "the list no longer shows it");
    }

    /// An ended rlxd agent's row ([`fleet`] lists them: `fleet ls --all`).
    fn ended(mut row: serde_json::Value) -> serde_json::Value {
        row["state"] = "exited".into();
        row["agent"]["ended_at"] = "2026-12-07T11:00:00Z".into();
        row
    }

    #[test]
    fn a_list_whose_only_rlxd_agent_has_ended_never_asks_rlxd() {
        let Some(rlxd) = TestRlxd::start() else {
            return;
        };
        let pty = rlxd.spawn("sleep 600");
        rlxd.kill(&pty);
        let dir = scratch(&rlxd);
        list(
            &dir,
            &[ended(row("coder-old", None, Some(pty.pty_id.as_str())))],
        );
        let terminals = Terminals::with(
            no_server(rlxd.home(), &dir),
            rlxd.backend(),
            Some(fake_rlx(&dir)),
            None,
        );
        // Nothing to open, and no tmux server: as a tmux-only fleet's ended agents, no fleet.
        assert_eq!(listed_agents(&terminals), Err(TerminalError::NoFleet));
        assert_eq!(rlxd.tui_clients(), 0);
        assert!(!terminals.get().rlxd.connected());
    }

    #[test]
    fn an_rlxd_agent_with_no_rlxd_running_says_so_and_starts_nothing() {
        let Some(rlxd) = TestRlxd::start() else {
            return;
        };
        let pty = rlxd.spawn("sleep 600");
        let dir = scratch(&rlxd);
        let Target::Rlxd(PtyTarget { pty_id }) = Target::Rlxd(pty) else {
            unreachable!()
        };
        list(&dir, &[row("coder", None, Some(pty_id.as_str()))]);
        // rlx's home has no rlxd: an empty temp home.
        let empty = rlxd::testkit::temp_home("empty");
        let terminals = Terminals::with(
            no_server(&empty, &dir),
            RlxdBackend::new(Some(empty.clone())),
            Some(fake_rlx(&dir)),
            None,
        );
        let agents = listed_agents(&terminals).unwrap();
        // Listed, with its target kept, so opening it says why.
        let target = agents[0].target.clone().unwrap();
        assert_eq!(
            terminals.open(&target, recorder().0),
            Err(TerminalError::Unavailable(rlxd::conn::NOT_RUNNING.into()))
        );
        assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);
        std::fs::remove_dir_all(&empty).unwrap();
    }

    #[test]
    fn a_mixed_fleet_opens_each_agent_through_its_own_backend() {
        let Some(rlxd) = TestRlxd::start() else {
            return;
        };
        let Some(server) = TestServer::start(
            "printf 'TMUX-SIDE\\n'; while read line; do echo \"tmux:$line\"; done",
        ) else {
            return;
        };
        let pty =
            rlxd.spawn("printf 'RLXD-SIDE\\n'; while read line; do echo \"rlxd:$line\"; done");
        let pane = server.first_pane();
        let dir = scratch(&rlxd);
        list(
            &dir,
            &[
                row("manager", Some((&server.name, &pane)), None),
                row("coder", None, Some(pty.pty_id.as_str())),
            ],
        );
        let terminals = Terminals::with(
            tmux_over(server.socket.clone(), rlxd.home(), &dir),
            rlxd.backend(),
            Some(fake_rlx(&dir)),
            None,
        );
        assert_eq!(terminals.status(), Status::Ready);
        let agents = listed_agents(&terminals).unwrap();
        let rows: Vec<_> = agents
            .iter()
            .map(|a| (a.label.as_str(), a.host, a.target.clone()))
            .collect();
        assert_eq!(
            rows,
            [
                (
                    "manager",
                    Host::Tmux,
                    Some(Target::Tmux(PaneTarget {
                        socket: server.socket.clone(),
                        pane_id: pane.clone()
                    }))
                ),
                ("coder", Host::Rlxd, Some(Target::Rlxd(pty.clone()))),
            ]
        );
        let mut views = Vec::new();
        for (agent, word) in agents.iter().zip(["tmux", "rlxd"]) {
            let (sink, rx) = recorder();
            let view = terminals
                .open(agent.target.as_ref().unwrap(), sink)
                .unwrap();
            let mut shown = Shown::default();
            let side = format!("{}-SIDE", word.to_uppercase());
            shown.until(&rx, LIMIT, |s| {
                s.screens.last().is_some_and(|(_, _, d)| d.contains(&side))
            });
            terminals
                .write(
                    view,
                    Input::Text {
                        data: "hi\r".into(),
                    },
                )
                .unwrap();
            let echo = format!("{word}:hi");
            shown.until(&rx, LIMIT, |s| s.output.contains(&echo));
            views.push(view);
        }
        // Each through its own backend: one tmux control client, and rlxd's request and
        // stream connections.
        assert_eq!(server.clients().len(), 1);
        assert_eq!(rlxd.tui_clients(), 2);
        for view in views {
            terminals.close(view);
        }
        eventually(LIMIT, "the control client detached", || {
            server.clients().is_empty()
        });
        // Still listed, but with no view open neither connection is held.
        eventually(LIMIT, "no tui client", || rlxd.tui_clients() == 0);
    }
}
