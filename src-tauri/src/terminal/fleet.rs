//! The agents the Terminals screen lists: rlx's own word (`rlx --json fleet ls --all`), joined
//! with the panes tmux has. Each agent's pane is opened on the socket rlx recorded for it, and
//! the host is chosen per agent (a row with no `host` is tmux's).
//!
//! The projects come from `rlx --json project list` (the ones with a fleet codename); `fleet ls`
//! answers for one project, so it is asked once per project, in parallel. Only when rlx can't
//! list its projects are they read from the fleet server's `asq-<codename>` sessions instead.
//! Without rlx (or when it fails), the panes are listed as tmux has them: the window is the
//! agent's label, the session its project.

use super::backend::{PaneInfo, PaneTarget, Socket};
use super::env::ToolEnv;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long one rlx listing (`project list`, `fleet ls`) may take.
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
    /// Which backend shows it: "tmux" (rlxd later).
    pub host: String,
    /// Where its pane is, when it has one to show.
    pub target: Option<PaneTarget>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// `rlx --json fleet ls` (rlx 0.10.2.1), the parts read here.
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
    /// Held as another server's: its pane id is no pane of its own there.
    #[serde(default)]
    pub held: bool,
    /// Later: "tmux" | "rlxd". A row without one is tmux's.
    #[serde(default)]
    pub host: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FleetAgent {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub role: Option<String>,
    pub pane_id: String,
    #[serde(default)]
    pub tmux_socket: Option<String>,
    #[serde(default)]
    pub socket_path: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
}

impl FleetRow {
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
            let host = row.host.clone().unwrap_or_else(|| "tmux".into());
            let session = row.tmux_session.as_ref().or(listing.tmux_session.as_ref());
            let ended = row.agent.ended_at.is_some() || row.held;
            let pane = row
                .socket()
                .filter(|_| !ended && host == "tmux")
                .and_then(|socket| {
                    panes
                        .iter()
                        .find(|p| {
                            p.target.pane_id == row.agent.pane_id
                                && session.is_none_or(|s| *s == p.session)
                                && (p.target.socket == socket
                                    || !panes.iter().any(|q| q.target.socket == socket))
                        })
                        .map(|p| (socket, p))
                });
            let size = pane.as_ref().map(|(_, p)| (p.cols, p.rows));
            let target = pane.map(|(socket, p)| {
                claimed.push(&p.target);
                PaneTarget {
                    socket,
                    pane_id: p.target.pane_id.clone(),
                }
            });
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
            host: "tmux".into(),
            target: Some(pane.target.clone()),
            cols: Some(pane.cols),
            rows: Some(pane.rows),
        });
    }
    agents
}

/// A project as `rlx --json project list` prints it (rlx's `projects_json`), the part read
/// here: its fleet codename, once it has entered the fleet.
#[derive(Debug, Deserialize)]
pub struct Project {
    #[serde(default)]
    pub codename: Option<String>,
}

/// The fleet codenames of rlx's projects (`rlx --json project list`), or None when rlx
/// couldn't say.
pub fn projects(rlx: &Path, env: &ToolEnv) -> Option<Vec<String>> {
    let mut command = env.command(rlx);
    command.args(["--json", "project", "list"]);
    let projects: Vec<Project> = run_json(command)?;
    Some(fleet_codenames(projects))
}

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
/// rlx can't answer for is left out (its panes are listed from tmux).
pub fn listings(rlx: &Path, env: &ToolEnv, codenames: &[String]) -> Vec<FleetListing> {
    let handles: Vec<_> = codenames
        .iter()
        .map(|codename| {
            let mut command = env.command(rlx);
            command.args(["--json", "fleet", "ls", "--all", "--project", codename]);
            std::thread::spawn(move || run_json(command))
        })
        .collect();
    handles
        .into_iter()
        .filter_map(|h| h.join().ok().flatten())
        .collect()
}

/// Runs one rlx listing and reads its JSON, within [`RLX_LIMIT`].
fn run_json<T: serde::de::DeserializeOwned>(mut command: Command) -> Option<T> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut stdout, &mut out).map(|_| out)
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return None,
            // A stuck listing is let go of (and reaped when it ends), never killed.
            Ok(None) if start.elapsed() > RLX_LIMIT => {
                std::thread::spawn(move || child.wait());
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    let out = reader.join().ok()?.ok()?;
    serde_json::from_slice(&out).ok()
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
            .map(|a| {
                (
                    a.label.as_str(),
                    a.state.as_str(),
                    a.target.as_ref().map(|t| t.pane_id.as_str()),
                )
            })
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
        assert_eq!(agents[0].host, "tmux");
        // The socket is rlx's recorded path, not a computed one.
        let socket = &agents[0].target.as_ref().unwrap().socket;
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
        assert_eq!(agents[0].host, "rlxd");
        assert_eq!(agents[0].target, None);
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
