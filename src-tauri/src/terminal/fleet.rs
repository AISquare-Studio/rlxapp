//! The agents the Terminals screen lists: rlx's own word (`rlx --json fleet ls --all`), joined
//! with the panes tmux has and the PTYs rlxd has. The host is chosen per agent by its row's
//! `host` ("tmux" | "rlxd"; a row with none, as rlx 0.10.2.1 prints, is tmux's): a tmux agent's
//! pane is opened on the socket rlx recorded for it, an rlxd agent's PTY by its `pty_id`.
//!
//! Every rlx call goes through [`run`], which sets `RLX_HOME` to the one resolved home
//! ([`super::home::of`]), so rlx reads the home rlxd is reached at.
//!
//! The projects come from `rlx --json project list` (the ones with a fleet codename); `fleet ls`
//! answers for one project, so it is asked once per project, in parallel. Only when rlx can't
//! list its projects are they read from the fleet server's `asq-<codename>` sessions instead.
//! Without rlx (or when it fails), the panes are listed as tmux has them: the window is the
//! agent's label, the session its project.

use super::backend::{Host, PaneInfo, PaneTarget, PtyId, PtyTarget, Socket, Target};
use super::env::ToolEnv;
use super::home;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long one rlx listing (`project list`, `fleet ls`) may take (the terminal tests').
#[cfg(test)]
const RLX_LIMIT: Duration = Duration::from_secs(15);

/// One agent row for the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    /// rlx's agent id, or `<socket>:<pane>` for a pane rlx didn't name.
    pub id: String,
    pub label: String,
    pub role: Option<String>,
    pub project: String,
    /// rlx's state (live, waiting, exited, …), or "unknown" when rlx didn't say.
    pub state: String,
    /// Which backend shows it: fleet ls's `host`.
    pub host: Host,
    /// Where its pane (or PTY) is, when it has one to show.
    pub target: Option<Target>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// `rlx --json fleet ls` (rlx 0.10.2.1, and 0.11.0's shapes pinned for its #90), the parts read
/// here. Top-level `spawn_host` (the host NEW agents get) isn't read: the app spawns nothing.
#[derive(Debug, Deserialize)]
pub struct FleetListing {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub codename: Option<String>,
    #[serde(default)]
    pub tmux_session: Option<String>,
    #[serde(default)]
    pub agents: Vec<FleetRow>,
}

#[derive(Debug, Deserialize)]
pub struct FleetRow {
    pub agent: FleetAgent,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub tmux_session: Option<String>,
    /// Where its server is asked (`tmux -S`), when its launch record places it.
    #[serde(default)]
    pub socket_at: Option<String>,
    /// Held as another server's: its pane id is no pane of its own there. Read as a bool, and
    /// a null (0.11.0 prints unused keys null) as false, so one null never loses the listing.
    #[serde(default, deserialize_with = "null_is_false")]
    pub held: bool,
    /// "tmux" | "rlxd" (rlx 0.11.0). A row without one is tmux's.
    #[serde(default)]
    pub host: Option<String>,
}

fn null_is_false<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(Option::<bool>::deserialize(d)?.unwrap_or(false))
}

#[derive(Debug, Deserialize)]
pub struct FleetAgent {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub role: Option<String>,
    /// tmux's pane id; null for an rlxd agent.
    #[serde(default)]
    pub pane_id: Option<String>,
    /// rlxd's PTY id (32 lowercase hex digits); null for a tmux agent.
    #[serde(default)]
    pub pty_id: Option<String>,
    #[serde(default)]
    pub tmux_socket: Option<String>,
    #[serde(default)]
    pub socket_path: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
}

impl FleetRow {
    /// Has the agent ended? Its `ended_at`, or its state: `fleet ls --follow` writes nothing, so
    /// a dead agent's row reads `exited` before rlx records its `ended_at` (rlx fdd9fbcee).
    pub fn ended(&self) -> bool {
        self.agent.ended_at.is_some() || self.state.as_deref() == Some("exited")
    }

    /// The socket the agent's pane is on: where rlx asks it, else where it was spawned, else
    /// its socket's name.
    fn socket(&self) -> Option<Socket> {
        [
            self.socket_at.as_deref(),
            self.agent.socket_path.as_deref(),
            self.agent.tmux_socket.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(|s| Socket::parse(s).ok())
    }
}

/// The codename of an rlx fleet session (`asq-<codename>`).
pub fn codename(session: &str) -> Option<&str> {
    session.strip_prefix("asq-").filter(|c| !c.is_empty())
}

/// Joins rlx's listings with tmux's panes. Every pane appears once: as the rlx agent whose
/// pane it is, else as itself. An agent that ended, or whose row is held as another server's,
/// gets no target: its pane id may be another agent's now.
///
/// An rlxd agent's target is its PTY, by the `pty_id` rlx recorded (checked as rlxd checks
/// one); [`with_ptys`] then drops it when rlxd says that PTY is gone. Only rlx's agents are
/// listed from rlxd: a PTY no agent names (another client's, a connector sign-in's) isn't one.
pub fn join(panes: &[PaneInfo], listings: &[FleetListing]) -> Vec<Agent> {
    let mut agents = Vec::new();
    let mut claimed: Vec<&PaneTarget> = Vec::new();
    for listing in listings {
        let project = listing
            .name
            .clone()
            .or_else(|| listing.codename.clone())
            .unwrap_or_else(|| "project".into());
        for row in &listing.agents {
            let host = Host::of(row.host.as_deref());
            let session = row.tmux_session.as_ref().or(listing.tmux_session.as_ref());
            let ended = row.ended() || row.held;
            let (target, size) = match host {
                Host::Tmux => {
                    let pane = row
                        .socket()
                        .filter(|_| !ended)
                        .zip(row.agent.pane_id.as_ref())
                        .and_then(|(socket, pane_id)| {
                            panes
                                .iter()
                                .find(|p| {
                                    p.target.pane_id == *pane_id
                                        && session.is_none_or(|s| *s == p.session)
                                        && (p.target.socket == socket
                                            || !panes.iter().any(|q| q.target.socket == socket))
                                })
                                .map(|p| (socket, p))
                        });
                    let size = pane.as_ref().map(|(_, p)| (p.cols, p.rows));
                    let target = pane.map(|(socket, p)| {
                        claimed.push(&p.target);
                        Target::Tmux(PaneTarget {
                            socket,
                            pane_id: p.target.pane_id.clone(),
                        })
                    });
                    (target, size)
                }
                Host::Rlxd => {
                    let target = row
                        .agent
                        .pty_id
                        .as_deref()
                        .filter(|_| !ended)
                        .and_then(|id| PtyId::parse(id).ok())
                        .map(|pty_id| Target::Rlxd(PtyTarget { pty_id }));
                    (target, None)
                }
            };
            agents.push(Agent {
                id: row.agent.id.clone(),
                label: row.agent.label.clone(),
                role: row.agent.role.clone(),
                project: project.clone(),
                state: row.state.clone().unwrap_or_else(|| "unknown".into()),
                host,
                cols: size.map(|(c, _)| c),
                rows: size.map(|(_, r)| r),
                target,
            });
        }
    }
    for pane in panes {
        if claimed.contains(&&pane.target) {
            continue;
        }
        agents.push(Agent {
            id: format!("{}:{}", pane.target.socket.as_str(), pane.target.pane_id),
            label: pane.window.clone(),
            role: None,
            project: codename(&pane.session).unwrap_or(&pane.session).to_owned(),
            state: if pane.dead {
                "exited".into()
            } else {
                "unknown".into()
            },
            host: Host::Tmux,
            target: Some(Target::Tmux(pane.target.clone())),
            cols: Some(pane.cols),
            rows: Some(pane.rows),
        });
    }
    agents
}

/// What rlxd said of its PTYs, for the rlxd agents' rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ptys {
    /// `pty.list`: each PTY's id and size.
    Listed(Vec<(PtyId, u16, u16)>),
    /// rlxd couldn't be asked (not running, or too old): the targets stay, so opening one
    /// says why.
    Unknown,
}

/// The rlxd agents' rows given what rlxd has: a PTY it lists gets its size; one it doesn't is
/// gone, so its agent has no target. Tmux rows are left as they are.
pub fn with_ptys(agents: &mut [Agent], ptys: &Ptys) {
    let Ptys::Listed(listed) = ptys else {
        return;
    };
    for agent in agents.iter_mut().filter(|a| a.host == Host::Rlxd) {
        let Some(Target::Rlxd(pty)) = &agent.target else {
            continue;
        };
        match listed.iter().find(|(id, _, _)| *id == pty.pty_id) {
            Some((_, cols, rows)) => {
                agent.cols = Some(*cols);
                agent.rows = Some(*rows);
            }
            None => agent.target = None,
        }
    }
}

/// A project as `rlx --json project list` prints it (rlx's `projects_json`), the part read
/// here: its fleet codename, once it has entered the fleet.
#[cfg(test)]
#[derive(Debug, Deserialize)]
pub struct Project {
    #[serde(default)]
    pub codename: Option<String>,
}

/// The fleet codenames of rlx's projects (`rlx --json project list`), or None when rlx
/// couldn't say. The terminal tests' (Terminals::agents); the app lists by project id (src/rlx).
#[cfg(test)]
pub fn projects(rlx: &Path, env: &ToolEnv) -> Option<Vec<String>> {
    let projects: Vec<Project> = run_json(rlx, env, &["--json", "project", "list"])?;
    Some(fleet_codenames(projects))
}

#[cfg(test)]
fn fleet_codenames(projects: Vec<Project>) -> Vec<String> {
    let mut codenames: Vec<String> = projects
        .into_iter()
        .filter_map(|p| p.codename)
        .filter(|c| !c.is_empty())
        .collect();
    codenames.sort();
    codenames.dedup();
    codenames
}

/// `rlx --json fleet ls --all --project <codename>` for each codename, in parallel. A project
/// rlx can't answer for is left out (its panes are listed from tmux). The terminal tests'.
#[cfg(test)]
pub fn listings(rlx: &Path, env: &ToolEnv, codenames: &[String]) -> Vec<FleetListing> {
    let handles: Vec<_> = codenames
        .iter()
        .map(|codename| {
            let (rlx, env) = (rlx.to_owned(), env.clone());
            let args = ["--json", "fleet", "ls", "--all", "--project", codename].map(String::from);
            std::thread::spawn(move || run_json(&rlx, &env, &args))
        })
        .collect();
    handles
        .into_iter()
        .filter_map(|h| h.join().ok().flatten())
        .collect()
}

/// Runs one rlx listing and reads its JSON, within [`RLX_LIMIT`]; None unless it succeeded.
#[cfg(test)]
fn run_json<T: serde::de::DeserializeOwned, S: AsRef<std::ffi::OsStr>>(
    rlx: &Path,
    env: &ToolEnv,
    args: &[S],
) -> Option<T> {
    let reply = run(rlx, env, args, RLX_LIMIT)?;
    if !reply.ok() {
        return None;
    }
    serde_json::from_slice(&reply.stdout).ok()
}

/// What one rlx command said: how it exited, and its stdout (its `--json` answer, an error
/// object included). Its stderr is dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    /// The exit code; None when a signal ended it.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// The one runner every rlx call goes through: `rlx <args>` with the tool environment, stdin
/// closed, within `limit`. None when it couldn't start, or ran over: a stuck call is let go of
/// (and reaped when it ends), never killed, since an action past its limit (a spawn, a restart)
/// may still be finishing what the person asked for.
///
/// It sets `RLX_HOME` to the one home ([`home::of`]), so every rlx call reads the home rlxd is
/// reached at, whatever the shell named.
pub fn run<S: AsRef<std::ffi::OsStr>>(
    rlx: &Path,
    env: &ToolEnv,
    args: &[S],
    limit: Duration,
) -> Option<Reply> {
    run_as(rlx, env, args, limit, false, &Stop::default())
}

/// [`run`] for a read-only call (a listing): one that runs over its limit is killed, then
/// reaped, so a stuck read never outlives the caller's wait. Nothing it was doing needs
/// finishing.
pub fn run_read<S: AsRef<std::ffi::OsStr>>(
    rlx: &Path,
    env: &ToolEnv,
    args: &[S],
    limit: Duration,
) -> Option<Reply> {
    run_as(rlx, env, args, limit, true, &Stop::default())
}

/// [`run_read`] that `stop` can also end before its limit, from another thread (the window
/// hidden, the app quitting): None then, as past its limit.
pub fn run_read_until<S: AsRef<std::ffi::OsStr>>(
    rlx: &Path,
    env: &ToolEnv,
    args: &[S],
    limit: Duration,
    stop: &Stop,
) -> Option<Reply> {
    run_as(rlx, env, args, limit, true, stop)
}

/// Ends one read before its limit ([`run_read_until`]). It holds the read's child while it
/// runs, so [`Stop::stop`] kills and reaps it there and then; a read not started yet never
/// starts.
#[derive(Default)]
pub struct Stop(Mutex<StopSlot>);

#[derive(Default)]
struct StopSlot {
    stopped: bool,
    child: Option<Child>,
}

impl Stop {
    fn slot(&self) -> MutexGuard<'_, StopSlot> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Ends the read: its child, if one runs, is killed and reaped before this returns.
    pub fn stop(&self) {
        let mut slot = self.slot();
        slot.stopped = true;
        if let Some(mut child) = slot.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// [`Stop::stop`] was called.
    pub fn stopped(&self) -> bool {
        self.slot().stopped
    }

    /// The running child's pid (tests).
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.slot().child.as_ref().map(Child::id)
    }
}

/// `rlx` with the tool environment and the one home (`RLX_HOME`, [`home::of`]): every rlx
/// process the app starts, the follow stream's included (src/rlx/follow.rs), starts from this.
pub fn command(rlx: &Path, env: &ToolEnv) -> std::process::Command {
    let mut command = env.command(rlx);
    if let Some(home) = home::of(env) {
        command.env(home::HOME_VAR, home);
    }
    command
}

fn run_as<S: AsRef<std::ffi::OsStr>>(
    rlx: &Path,
    env: &ToolEnv,
    args: &[S],
    limit: Duration,
    kill_when_over: bool,
    stop: &Stop,
) -> Option<Reply> {
    let mut command = command(rlx, env);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Spawned under the stop's lock, so a stop can't fall between its check and the spawn.
    let mut stdout = {
        let mut slot = stop.slot();
        if slot.stopped {
            return None;
        }
        let mut child = command.spawn().ok()?;
        let stdout = child.stdout.take();
        slot.child = Some(child);
        stdout
    }?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut stdout, &mut out).map(|_| out)
    });
    let start = Instant::now();
    let status = loop {
        let mut slot = stop.slot();
        // Gone from the slot: Stop::stop killed and reaped it.
        let polled = slot.child.as_mut()?.try_wait();
        match polled {
            Ok(Some(status)) => {
                slot.child = None;
                break status;
            }
            Err(_) => return None,
            Ok(None) if start.elapsed() > limit => {
                let mut child = slot.child.take()?;
                if kill_when_over {
                    let _ = child.kill();
                }
                std::thread::spawn(move || child.wait());
                return None;
            }
            Ok(None) => {
                drop(slot);
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    };
    let stdout = reader.join().ok()?.ok()?;
    Some(Reply {
        code: status.code(),
        stdout,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pane(socket: &str, id: &str, session: &str, window: &str) -> PaneInfo {
        PaneInfo {
            target: PaneTarget {
                socket: Socket::parse(socket).unwrap(),
                pane_id: id.into(),
            },
            session: session.into(),
            window: window.into(),
            cols: 120,
            rows: 40,
            dead: false,
            command: "claude".into(),
        }
    }

    /// The shape `rlx --json fleet ls --all` prints (rlx 0.10.2.1), trimmed; made-up names.
    const LISTING: &str = r#"{
      "project": {"id": "prj_demo"}, "name": "demo-app", "codename": "demo",
      "tmux_session": "asq-demo",
      "agents": [
        {"agent": {"id": "agt_1", "project_id": "prj_demo", "label": "manager", "role": "manager",
                   "tmux_socket": "asq", "pane_id": "%3", "socket_path": "/tmp/tmux-501/asq",
                   "cwd": "/work/demo", "created_at": "2026-12-05T10:00:00Z"},
         "state": "live", "tmux_session": "asq-demo", "socket_at": null, "held": false},
        {"agent": {"id": "agt_2", "project_id": "prj_demo", "label": "coder-old", "role": "coder",
                   "tmux_socket": "asq", "pane_id": "%4", "cwd": "/work/demo",
                   "created_at": "2026-12-05T09:00:00Z", "ended_at": "2026-12-05T09:30:00Z"},
         "state": "exited", "tmux_session": "asq-demo", "held": false},
        {"agent": {"id": "agt_3", "project_id": "prj_demo", "label": "coder-held", "role": "coder",
                   "tmux_socket": "asq", "pane_id": "%5", "cwd": "/work/demo",
                   "created_at": "2026-12-05T09:00:00Z"},
         "state": "unknown", "tmux_session": "asq-demo", "held": true}
      ]
    }"#;

    fn pane_of(agent: &Agent) -> Option<&str> {
        agent
            .target
            .as_ref()
            .and_then(Target::pane)
            .map(|t| t.pane_id.as_str())
    }

    #[test]
    fn rlx_agents_are_joined_with_their_panes() {
        let listing: FleetListing = serde_json::from_str(LISTING).unwrap();
        let panes = [
            pane("asq", "%3", "asq-demo", "manager"),
            pane("asq", "%4", "asq-demo", "coder-new"),
            pane("asq", "%5", "asq-demo", "someone"),
            pane("asq", "%9", "asq-other", "watcher"),
        ];
        let agents = join(&panes, &[listing]);
        let rows: Vec<_> = agents
            .iter()
            .map(|a| (a.label.as_str(), a.state.as_str(), pane_of(a)))
            .collect();
        assert_eq!(
            rows,
            [
                ("manager", "live", Some("%3")),
                // Ended or held: its pane id may be another agent's now.
                ("coder-old", "exited", None),
                ("coder-held", "unknown", None),
                // Panes rlx didn't name are listed as tmux has them.
                ("coder-new", "unknown", Some("%4")),
                ("someone", "unknown", Some("%5")),
                ("watcher", "unknown", Some("%9")),
            ]
        );
        assert_eq!(agents[0].project, "demo-app");
        assert_eq!(agents[0].host, Host::Tmux);
        // The socket is rlx's recorded path, not a computed one.
        let socket = &agents[0]
            .target
            .as_ref()
            .and_then(Target::pane)
            .unwrap()
            .socket;
        assert_eq!(socket.as_str(), "/tmp/tmux-501/asq");
        assert_eq!(agents[5].project, "other");
    }

    #[test]
    fn without_rlx_the_panes_are_the_list() {
        let agents = join(&[pane("asq", "%1", "asq-demo", "manager")], &[]);
        assert_eq!(agents.len(), 1);
        assert_eq!(
            (agents[0].label.as_str(), agents[0].project.as_str()),
            ("manager", "demo")
        );
        assert_eq!(agents[0].id, "asq:%1");
    }

    #[test]
    fn a_row_for_another_host_is_not_opened_with_tmux() {
        let json = r#"{"agents": [{"agent": {"id": "a", "label": "x", "pane_id": "%1",
            "tmux_socket": "asq"}, "state": "live", "host": "rlxd"}]}"#;
        let listing: FleetListing = serde_json::from_str(json).unwrap();
        let agents = join(&[pane("asq", "%1", "asq-demo", "x")], &[listing]);
        assert_eq!(agents[0].host, Host::Rlxd);
        // No pty_id: nothing to open, and never the tmux pane of the same id.
        assert_eq!(agents[0].target, None);
    }

    const PTY_A: &str = "0123456789abcdef0123456789abcdef";

    /// One tmux and one rlxd agent, in the shapes the rlx 0.11.0 manager pinned for #90
    /// (2026-12-07): every agent has `host` and every key, unused ones null; an rlxd agent has
    /// `pty_id` and null pane_id, socket_path, tmux_socket and tmux_session; a tmux agent has a
    /// null `pty_id`; `spawn_host` at the top. Made-up names.
    const MIXED: &str = r#"{
      "project": {"id": "prj_demo"}, "name": "demo-app", "codename": "demo",
      "tmux_session": "asq-demo", "spawn_host": "rlxd",
      "agents": [
        {"agent": {"id": "agt_t", "project_id": "prj_demo", "label": "manager", "role": "manager",
                   "tmux_socket": "asq", "pane_id": "%3", "socket_path": "/tmp/tmux-501/asq",
                   "pty_id": null, "cwd": "/work/demo", "created_at": "2026-12-07T10:00:00Z",
                   "ended_at": null},
         "state": "live", "host": "tmux", "tmux_session": "asq-demo", "socket_at": null,
         "held": false},
        {"agent": {"id": "agt_r", "project_id": "prj_demo", "label": "coder", "role": "coder",
                   "tmux_socket": null, "pane_id": null, "socket_path": null,
                   "pty_id": "0123456789abcdef0123456789abcdef", "cwd": "/work/demo",
                   "created_at": "2026-12-07T10:05:00Z", "ended_at": null},
         "state": "live", "host": "rlxd", "tmux_session": null, "socket_at": null,
         "held": false},
        {"agent": {"id": "agt_e", "project_id": "prj_demo", "label": "coder-old", "role": "coder",
                   "tmux_socket": null, "pane_id": null, "socket_path": null,
                   "pty_id": "fedcba9876543210fedcba9876543210", "cwd": "/work/demo",
                   "created_at": "2026-12-07T09:00:00Z", "ended_at": "2026-12-07T09:30:00Z"},
         "state": "exited", "host": "rlxd", "tmux_session": null, "socket_at": null,
         "held": false}
      ]
    }"#;

    #[test]
    fn a_mixed_fleet_gives_each_agent_its_own_host_s_target() {
        let listing: FleetListing = serde_json::from_str(MIXED).unwrap();
        let agents = join(&[pane("asq", "%3", "asq-demo", "manager")], &[listing]);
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
                        socket: Socket::parse("/tmp/tmux-501/asq").unwrap(),
                        pane_id: "%3".into(),
                    }))
                ),
                (
                    "coder",
                    Host::Rlxd,
                    Some(Target::Rlxd(PtyTarget {
                        pty_id: PtyId::parse(PTY_A).unwrap()
                    }))
                ),
                // Ended: nothing to open.
                ("coder-old", Host::Rlxd, None),
            ]
        );
        // The UI reads the host and the tagged target.
        let json = serde_json::to_value(&agents[1]).unwrap();
        assert_eq!(json["host"], "rlxd");
        assert_eq!(
            json["target"],
            serde_json::json!({"host": "rlxd", "ptyId": PTY_A})
        );
        assert_eq!(
            serde_json::to_value(&agents[0]).unwrap()["target"]["host"],
            "tmux"
        );
    }

    #[test]
    fn a_null_held_is_not_held_and_the_listing_still_reads() {
        let listing = MIXED.replacen(r#""held": false"#, r#""held": null"#, 1);
        assert_ne!(listing, MIXED);
        let listing: FleetListing = serde_json::from_str(&listing).unwrap();
        assert_eq!(listing.agents.len(), 3);
        assert!(listing.agents.iter().all(|r| !r.held));
        let held = MIXED.replacen(r#""held": false"#, r#""held": true"#, 1);
        let held: FleetListing = serde_json::from_str(&held).unwrap();
        assert!(held.agents[0].held);
    }

    #[test]
    fn a_listing_from_today_s_rlx_is_all_tmux() {
        // rlx 0.10.2.1 prints no host, no pty_id and no spawn_host.
        let listing: FleetListing = serde_json::from_str(LISTING).unwrap();
        let agents = join(&[pane("asq", "%3", "asq-demo", "manager")], &[listing]);
        assert!(agents.iter().all(|a| a.host == Host::Tmux));
        assert!(
            agents
                .iter()
                .all(|a| a.target.as_ref().is_none_or(|t| t.host() == Host::Tmux))
        );
    }

    #[test]
    fn a_bad_pty_id_is_never_a_target() {
        let json = MIXED.replace(PTY_A, "../../not-an-id");
        let listing: FleetListing = serde_json::from_str(&json).unwrap();
        let agents = join(&[], &[listing]);
        assert_eq!(agents[1].host, Host::Rlxd);
        assert_eq!(agents[1].target, None);
    }

    #[test]
    fn rlxd_s_list_sizes_its_agents_and_drops_the_gone_ones() {
        let listing: FleetListing = serde_json::from_str(MIXED).unwrap();
        let mut agents = join(&[pane("asq", "%3", "asq-demo", "manager")], &[listing]);
        // Not asked (rlxd isn't running): the target stays, so opening it says why.
        with_ptys(&mut agents, &Ptys::Unknown);
        assert!(agents[1].target.is_some());
        assert_eq!(agents[1].cols, None);
        let listed = Ptys::Listed(vec![(PtyId::parse(PTY_A).unwrap(), 132, 43)]);
        let mut sized = agents.clone();
        with_ptys(&mut sized, &listed);
        assert_eq!((sized[1].cols, sized[1].rows), (Some(132), Some(43)));
        // The tmux agent is left as it was.
        assert_eq!(sized[0], agents[0]);
        // A PTY rlxd no longer has: nothing to open.
        with_ptys(&mut agents, &Ptys::Listed(Vec::new()));
        assert_eq!(agents[1].target, None);
    }

    /// Every rlx call carries RLX_HOME=<the resolved home>: a stand-in rlx records the
    /// environment it was given, whatever RLX_HOME the login shell had.
    #[cfg(unix)]
    #[test]
    fn every_rlx_call_carries_the_resolved_home() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rlxapp-fake-rlx-{}", std::process::id()));
        let user = dir.join("user");
        std::fs::create_dir_all(user.join(".aisquare")).unwrap();
        let rlx = dir.join("rlx");
        let seen = dir.join("seen");
        std::fs::write(
            &rlx,
            format!(
                "#!/bin/sh\nprintf '%s|%s\\n' \"$*\" \"$RLX_HOME\" >> '{}'\n\
                 case \"$2\" in project) echo '[{{\"codename\": \"demo\"}}]' ;; \
                 *) echo '{{\"agents\": []}}' ;; esac\n",
                seen.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&rlx, std::fs::Permissions::from_mode(0o755)).unwrap();
        let calls = |env: &ToolEnv| {
            let _ = std::fs::remove_file(&seen);
            assert_eq!(projects(&rlx, env), Some(vec!["demo".to_owned()]));
            assert_eq!(listings(&rlx, env, &["demo".to_owned()]).len(), 1);
            // Any other call (the fleet shell's actions) goes through the same runner.
            assert!(run(&rlx, env, &["--json", "fleet", "ls"], RLX_LIMIT).is_some_and(|r| r.ok()));
            std::fs::read_to_string(&seen).unwrap()
        };
        let want = |home: &str| {
            format!(
                "--json project list|{home}\n--json fleet ls --all --project demo|{home}\n\
                 --json fleet ls|{home}\n"
            )
        };
        // The shell names no home, and its user has only ~/.aisquare: that is the home.
        let shell =
            ToolEnv::from_pairs([("PATH", "/usr/bin:/bin")]).with("HOME", user.clone().into());
        assert_eq!(
            calls(&shell),
            want(&user.join(".aisquare").display().to_string())
        );
        // The shell names one: that one, as rlxd is reached at it.
        let named = shell.clone().with(home::HOME_VAR, "/from/the/shell".into());
        assert_eq!(calls(&named), want("/from/the/shell"));
        assert_eq!(home::of(&named), Some("/from/the/shell".into()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A read past its limit is killed and reaped; an action past its limit is let go of, to
    /// finish what it was doing.
    #[cfg(unix)]
    #[test]
    fn a_read_past_its_limit_is_killed_and_an_action_is_let_finish() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rlxapp-slow-rlx-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rlx = dir.join("rlx");
        let (pid, done) = (dir.join("pid"), dir.join("done"));
        // A read records its pid and sleeps in that same process (exec); an action sleeps a
        // second, then marks that it finished.
        std::fs::write(
            &rlx,
            format!(
                "#!/bin/sh\nif [ \"$1\" = finish ]; then sleep 1; touch '{}'; exit 0; fi\n\
                 echo $$ > '{}'\nexec sleep 30\n",
                done.display(),
                pid.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&rlx, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ToolEnv::from_pairs([("PATH", "/usr/bin:/bin")]);
        let until = |what: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !what() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            what()
        };

        assert!(run_read(&rlx, &env, &["read"], Duration::from_millis(300)).is_none());
        let pid = std::fs::read_to_string(&pid).unwrap().trim().to_owned();
        // Gone, not a zombie: `kill -0` fails once it is killed and reaped.
        let gone = || {
            !std::process::Command::new("kill")
                .args(["-0", &pid])
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        };
        assert!(until(&gone), "the read past its limit is killed and reaped");

        assert!(run(&rlx, &env, &["finish"], Duration::from_millis(100)).is_none());
        assert!(
            until(&|| done.exists()),
            "the action past its limit was let finish"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn projects_are_the_ones_with_a_fleet_codename() {
        // The shape `rlx --json project list` prints, trimmed; made-up names.
        let printed = r#"[
            {"id": "p1", "root": "/tmp/demo-app", "codename": "amber-otter", "name": "demo-app", "group": null, "pinned": false},
            {"id": "p2", "root": "/tmp/notes", "codename": null, "name": "notes", "group": null, "pinned": true},
            {"id": "p3", "root": "/tmp/site", "name": "site"},
            {"id": "p4", "root": "/tmp/demo-api", "codename": "blue-heron", "name": "demo-api"},
            {"id": "p5", "root": "/tmp/demo-app-2", "codename": "amber-otter", "name": "demo-app-2"}
        ]"#;
        let projects: Vec<Project> = serde_json::from_str(printed).unwrap();
        assert_eq!(fleet_codenames(projects), ["amber-otter", "blue-heron"]);
    }

    #[test]
    fn codenames_come_from_fleet_sessions_only() {
        assert_eq!(codename("asq-demo"), Some("demo"));
        assert_eq!(codename("asq-"), None);
        assert_eq!(codename("main"), None);
    }
}
