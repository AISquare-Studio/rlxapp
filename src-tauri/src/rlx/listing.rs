//! The fleet as rlx lists it: `rlx --json project list`, then `rlx --json fleet ls --all
//! --project <project.id>` for each fleet project, joined with the fleet server's panes.
//!
//! Every type here reads only the keys it names and ignores the rest, so a newer rlx that adds
//! keys reads the same. Projects are keyed on `project.id`, never on the codename: a codename
//! can change (`fleet rename`) and two projects can have had the same one.

use crate::terminal::backend::{Host, PaneInfo, Target};
use crate::terminal::fleet::{self, FleetListing, Ptys};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// One entry of `rlx --json project list` (rlx 0.10.2.1), the keys read here.
#[derive(Debug, Clone, Deserialize)]
pub struct ProjectEntry {
    pub id: String,
    #[serde(default)]
    pub codename: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub nickname: Option<String>,
    #[serde(default)]
    pub root: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub onboarded_at: Option<String>,
}

impl ProjectEntry {
    /// Has it entered the fleet (a codename)? Only those have agents to list.
    pub fn in_fleet(&self) -> bool {
        self.codename.as_deref().is_some_and(|c| !c.is_empty())
    }

    /// Its name as the TUI shows it: nickname, else name, else the root's last part, else the id.
    pub fn display_name(&self) -> String {
        [self.nickname.as_deref(), self.name.as_deref()]
            .into_iter()
            .flatten()
            .find(|n| !n.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                self.root
                    .as_deref()
                    .and_then(|r| r.trim_end_matches('/').rsplit('/').next())
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| self.id.clone())
    }
}

/// `rlx --json fleet ls --all --project <id>` (rlx 0.10.2.1), the keys read here beyond
/// [`FleetListing`]'s (which places each agent's pane).
#[derive(Debug, Deserialize)]
pub struct Listing {
    #[serde(default)]
    pub project: Option<ListingProject>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub codename: Option<String>,
    #[serde(default)]
    pub tmux_session: Option<String>,
    /// rlx 0.11.0: where new agents of this project start ("tmux" | "rlxd").
    #[serde(default)]
    pub spawn_host: Option<String>,
    #[serde(default)]
    pub agents: Vec<Row>,
}

#[derive(Debug, Deserialize)]
pub struct ListingProject {
    pub id: String,
}

#[derive(Debug, Deserialize)]
pub struct Row {
    pub agent: RowAgent,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub session: Option<RowSession>,
    #[serde(default)]
    pub tmux_session: Option<String>,
    /// A null (rlx 0.11.0 prints unused keys null) is false, as the terminal join reads it.
    #[serde(default, deserialize_with = "null_is_false")]
    pub held: bool,
}

fn null_is_false<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(Option::<bool>::deserialize(d)?.unwrap_or(false))
}

#[derive(Debug, Deserialize)]
pub struct RowAgent {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub pane_id: Option<String>,
    #[serde(default)]
    pub account_slot: Option<u32>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub worktree: Option<bool>,
    #[serde(default)]
    pub persona: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub exit_status: Option<i64>,
    #[serde(default)]
    pub paused_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RowSession {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub limit_resets_at: Option<String>,
    #[serde(default)]
    pub persona: Option<String>,
}

/// One project for the UI: rlx's facts, and the agents the sidebar shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetProject {
    pub id: String,
    pub name: String,
    pub codename: Option<String>,
    pub root: Option<String>,
    pub group: Option<String>,
    pub pinned: bool,
    /// Captured, not onboarded (`onboarded_at` is null).
    pub captured: bool,
    pub tmux_session: Option<String>,
    /// Where new agents start (rlx 0.11.0); None on older rlx.
    pub spawn_host: Option<String>,
    /// The relaxed tmux rule applies to it (the core's word, src/rlx/mod.rs): a tmux start may
    /// go while the fleet's tmux server is down, since this rlx starts the server disclaimed from
    /// the app. False everywhere but macOS.
    pub starts_tmux: bool,
    /// rlx answered `fleet ls` for it; when false its agents are unknown, not none.
    pub listed: bool,
    /// The agents the sidebar shows: running, paused, or exited with their window still up.
    pub agents: Vec<FleetAgent>,
    /// The ended agents left out (`fleet ls --all` lists every one there ever was).
    pub ended: usize,
}

/// One agent row for the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetAgent {
    pub id: String,
    pub label: String,
    pub role: Option<String>,
    /// rlx's state: working, waiting, attention, limited, paused, exited, lost, unknown, …
    pub state: String,
    pub detail: Option<String>,
    pub account_slot: Option<u32>,
    pub task_id: Option<String>,
    pub branch: Option<String>,
    pub cwd: Option<String>,
    pub worktree: bool,
    pub persona: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub created_at: Option<String>,
    pub ended_at: Option<String>,
    pub exit_status: Option<i64>,
    pub paused_at: Option<String>,
    pub limit_resets_at: Option<String>,
    pub held: bool,
    /// Which backend shows its terminal (tmux | rlxd), as the terminal join says.
    pub host: Host,
    /// Its tmux pane or rlxd PTY, when it has one to show: what a view opens, and what the
    /// listed-target gate lets it open.
    pub target: Option<Target>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// One project's `fleet ls`, as read: the typed rows, and the part the terminal join reads.
pub struct Read {
    pub listing: Listing,
    pub placed: FleetListing,
}

/// Reads one `fleet ls` answer, or None when it isn't one.
pub fn parse(stdout: &[u8]) -> Option<Read> {
    Some(Read {
        listing: serde_json::from_slice(stdout).ok()?,
        placed: serde_json::from_slice(stdout).ok()?,
    })
}

/// Does the sidebar show this row? Running and paused agents, and an exited one while its
/// window is still up (as `fleet ls` without `--all` keeps it). An agent has ended when its
/// `ended_at` is set or its state is `exited`: the follow stream writes nothing, so a dead
/// agent reads `exited` before rlx records its `ended_at` (rlx fdd9fbcee).
fn shown(row: &Row, panes: &[PaneInfo]) -> bool {
    let state = row.state.as_deref().unwrap_or("unknown");
    if row.agent.paused_at.is_some() || state == "paused" {
        return true;
    }
    if row.agent.ended_at.is_none() && state != "exited" {
        return true;
    }
    let session = row.tmux_session.as_deref();
    state == "exited"
        && row.agent.pane_id.as_deref().is_some_and(|pane| {
            panes.iter().any(|p| {
                p.dead && p.target.pane_id == pane && session.is_none_or(|s| s == p.session)
            })
        })
}

/// The manager first, then by start, then by label (the TUI's order).
fn order(a: &FleetAgent, b: &FleetAgent) -> std::cmp::Ordering {
    let manager = |x: &FleetAgent| x.role.as_deref() != Some("manager");
    manager(a)
        .cmp(&manager(b))
        .then_with(|| a.created_at.cmp(&b.created_at))
        .then_with(|| a.label.cmp(&b.label))
}

/// Whether a `fleet ls` lists a running rlxd agent (a PTY to ask rlxd about). An ended row
/// (`--all` keeps them; `exited` before its `ended_at` is recorded too) has none, so a fleet
/// whose rlxd agents all ended never asks rlxd.
pub fn has_rlxd_agent(read: &Read) -> bool {
    read.placed.agents.iter().any(|row| {
        Host::of(row.host.as_deref()) == Host::Rlxd
            && row.agent.pty_id.is_some()
            && !row.ended()
            && !row.held
    })
}

/// Builds one project for the UI from its entry, its `fleet ls` (None when rlx didn't answer),
/// the server's panes and what rlxd said of its PTYs.
pub fn project(
    entry: &ProjectEntry,
    read: Option<&Read>,
    panes: &[PaneInfo],
    ptys: &Ptys,
) -> FleetProject {
    let mut out = FleetProject {
        id: entry.id.clone(),
        name: entry.display_name(),
        codename: entry.codename.clone(),
        root: entry.root.clone(),
        group: entry.group.clone(),
        pinned: entry.pinned.unwrap_or(false),
        captured: entry.onboarded_at.is_none(),
        tmux_session: None,
        spawn_host: None,
        starts_tmux: false,
        listed: read.is_some(),
        agents: Vec::new(),
        ended: 0,
    };
    let Some(read) = read else {
        return out;
    };
    let listing = &read.listing;
    out.codename = listing.codename.clone().or(out.codename);
    out.tmux_session = listing.tmux_session.clone();
    out.spawn_host = listing.spawn_host.clone();
    // Where each agent's pane or PTY is, and its host: the terminal join's word
    // (terminal/fleet.rs), an rlxd agent's PTY kept only while rlxd still has it.
    let mut joined = fleet::join(panes, std::slice::from_ref(&read.placed));
    fleet::with_ptys(&mut joined, ptys);
    let placed: HashMap<String, fleet::Agent> =
        joined.into_iter().map(|a| (a.id.clone(), a)).collect();
    for row in &listing.agents {
        if !shown(row, panes) {
            out.ended += 1;
            continue;
        }
        let place = placed.get(&row.agent.id);
        let session = row.session.as_ref();
        out.agents.push(FleetAgent {
            id: row.agent.id.clone(),
            label: row.agent.label.clone(),
            role: row.agent.role.clone(),
            state: row.state.clone().unwrap_or_else(|| "unknown".into()),
            detail: row.detail.clone(),
            account_slot: row.agent.account_slot,
            task_id: row.agent.task_id.clone(),
            branch: row.agent.branch.clone(),
            cwd: row.agent.cwd.clone(),
            worktree: row.agent.worktree.unwrap_or(false),
            persona: row
                .agent
                .persona
                .clone()
                .or_else(|| session.and_then(|s| s.persona.clone())),
            model: session.and_then(|s| s.model.clone()),
            effort: session.and_then(|s| s.effort.clone()),
            created_at: row.agent.created_at.clone(),
            ended_at: row.agent.ended_at.clone(),
            exit_status: row.agent.exit_status,
            paused_at: row.agent.paused_at.clone(),
            limit_resets_at: session.and_then(|s| s.limit_resets_at.clone()),
            held: row.held,
            host: place.map_or(Host::Tmux, |a| a.host),
            target: place.and_then(|a| a.target.clone()),
            cols: place.and_then(|a| a.cols),
            rows: place.and_then(|a| a.rows),
        });
    }
    out.agents.sort_by(order);
    out
}

/// Without rlx (a private server, `RLXAPP_TMUX_SOCKET`): each session is a project and each
/// pane an agent, named as tmux names them.
pub fn from_panes(panes: &[PaneInfo]) -> Vec<FleetProject> {
    let mut projects: Vec<FleetProject> = Vec::new();
    for agent in fleet::join(panes, &[]) {
        let pane = panes
            .iter()
            .find(|p| matches!(&agent.target, Some(Target::Tmux(t)) if *t == p.target));
        let session = pane.map(|p| p.session.clone()).unwrap_or_default();
        let id = format!("tmux:{session}");
        let at = match projects.iter().position(|p| p.id == id) {
            Some(at) => at,
            None => {
                projects.push(FleetProject {
                    id: id.clone(),
                    name: agent.project.clone(),
                    codename: fleet::codename(&session).map(str::to_owned),
                    root: None,
                    group: None,
                    pinned: false,
                    captured: false,
                    tmux_session: Some(session.clone()),
                    spawn_host: None,
                    starts_tmux: false,
                    listed: false,
                    agents: Vec::new(),
                    ended: 0,
                });
                projects.len() - 1
            }
        };
        projects[at].agents.push(FleetAgent {
            id: agent.id,
            role: agent.role,
            state: agent.state,
            detail: None,
            account_slot: None,
            task_id: None,
            branch: None,
            cwd: None,
            worktree: false,
            persona: None,
            model: None,
            effort: None,
            created_at: None,
            ended_at: None,
            exit_status: None,
            paused_at: None,
            limit_resets_at: None,
            held: false,
            host: agent.host,
            target: agent.target,
            cols: agent.cols,
            rows: agent.rows,
            label: agent.label,
        });
    }
    projects
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::backend::{PaneTarget, PtyId, PtyTarget, Socket};

    fn pane_of(target: &Target) -> Option<&str> {
        match target {
            Target::Tmux(pane) => Some(pane.pane_id.as_str()),
            Target::Rlxd(_) => None,
        }
    }

    pub(crate) fn pane(id: &str, session: &str, window: &str, dead: bool) -> PaneInfo {
        PaneInfo {
            target: PaneTarget {
                socket: Socket::parse("asq").unwrap(),
                pane_id: id.into(),
            },
            session: session.into(),
            window: window.into(),
            cols: 120,
            rows: 40,
            dead,
            command: "claude".into(),
        }
    }

    fn entry() -> ProjectEntry {
        serde_json::from_str(
            r#"{"id": "prj_demo", "root": "/work/demo-app", "codename": "amber-otter",
                "nickname": null, "name": "demo-app", "group": null, "pinned": false,
                "onboarded_at": "2026-12-01T10:00:00Z", "a_key_from_a_newer_rlx": [1, 2]}"#,
        )
        .unwrap()
    }

    #[test]
    fn rows_are_read_shown_and_ordered_as_the_tui_does() {
        let read = parse(include_bytes!("fixtures/fleet-ls.json")).unwrap();
        let panes = [
            pane("%3", "asq-amber-otter", "manager", false),
            pane("%4", "asq-amber-otter", "coder-login", false),
            pane("%7", "asq-amber-otter", "tester-ui", true),
        ];
        let project = project(&entry(), Some(&read), &panes, &Ptys::Unknown);
        assert_eq!(project.id, "prj_demo");
        assert_eq!(project.name, "demo-app");
        assert_eq!(project.codename.as_deref(), Some("amber-otter"));
        assert_eq!(project.tmux_session.as_deref(), Some("asq-amber-otter"));
        assert_eq!(project.spawn_host, None);
        let rows: Vec<_> = project
            .agents
            .iter()
            .map(|a| {
                (
                    a.label.as_str(),
                    a.state.as_str(),
                    a.target.as_ref().and_then(pane_of),
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("manager", "waiting", Some("%3")),
                ("coder-login", "working", Some("%4")),
                ("reviewer-pr", "paused", None),
                ("tester-ui", "exited", None),
            ]
        );
        // Long-ended rows are counted, not shown.
        assert_eq!(project.ended, 1);
        let coder = &project.agents[1];
        assert_eq!(coder.account_slot, Some(2));
        assert_eq!(coder.task_id.as_deref(), Some("tsk_login"));
        assert_eq!(coder.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(coder.host, Host::Tmux);
        assert!(coder.worktree);
    }

    #[test]
    fn rlx_caee40c4b_s_listing_reads_its_spawn_host_hosts_and_ptys_with_null_tmux_keys() {
        let read = parse(include_bytes!("fixtures/fleet-ls-caee40c4b.json"))
            .expect("null tmux keys on an rlxd row, and pty_id null on a tmux row, still parse");
        assert!(has_rlxd_agent(&read), "a running rlxd agent: rlxd is asked");
        let panes = [
            pane("%3", "asq-amber-otter", "manager", false),
            pane("%4", "asq-amber-otter", "coder-login", false),
            pane("%7", "asq-amber-otter", "tester-ui", true),
        ];
        let p = project(&entry(), Some(&read), &panes, &Ptys::Unknown);
        assert_eq!(p.spawn_host.as_deref(), Some("tmux"));
        assert!(!p.starts_tmux, "the core's word, never the listing's");
        let rows: Vec<_> = p
            .agents
            .iter()
            .map(|a| {
                (
                    a.label.as_str(),
                    a.host,
                    a.target.as_ref().and_then(pane_of),
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("manager", Host::Tmux, Some("%3")),
                ("coder-login", Host::Tmux, Some("%4")),
                ("reviewer-pr", Host::Tmux, None),
                ("coder-pty", Host::Rlxd, None),
                ("tester-ui", Host::Tmux, None),
            ]
        );
        let pty = p.agents.iter().find(|a| a.label == "coder-pty").unwrap();
        assert!(
            matches!(&pty.target, Some(Target::Rlxd(t)) if t.pty_id.as_str() == "0123456789abcdef0123456789abcdef"),
            "{:?}",
            pty.target
        );
        assert_eq!(p.ended, 1);
    }

    #[test]
    fn a_newer_rlx_spawn_host_is_read_and_an_unanswered_project_is_unknown() {
        let json = br#"{"project": {"id": "prj_demo"}, "codename": "amber-otter",
            "spawn_host": "rlxd", "agents": [], "something_new": true}"#;
        let read = parse(json).unwrap();
        let p = project(&entry(), Some(&read), &[], &Ptys::Unknown);
        assert_eq!(p.spawn_host.as_deref(), Some("rlxd"));
        assert!(p.listed);
        let unanswered = project(&entry(), None, &[], &Ptys::Unknown);
        assert!(!unanswered.listed);
        assert!(unanswered.agents.is_empty());
    }

    #[test]
    fn without_rlx_each_session_is_a_project() {
        let projects = from_panes(&[
            pane("%1", "asq-demo", "manager", false),
            pane("%2", "asq-demo", "coder", false),
            pane("%3", "other", "shell", true),
        ]);
        let shape: Vec<_> = projects
            .iter()
            .map(|p| (p.id.as_str(), p.name.as_str(), p.agents.len()))
            .collect();
        assert_eq!(
            shape,
            [("tmux:asq-demo", "demo", 2), ("tmux:other", "other", 1)]
        );
        assert_eq!(projects[1].agents[0].state, "exited");
    }

    #[test]
    fn a_project_s_name_is_its_nickname_then_name_then_folder() {
        let mut e = entry();
        e.nickname = Some("Demo".into());
        assert_eq!(e.display_name(), "Demo");
        e.nickname = None;
        e.name = None;
        assert_eq!(e.display_name(), "demo-app");
        e.root = None;
        assert_eq!(e.display_name(), "prj_demo");
    }

    const PTY: &str = "0123456789abcdef0123456789abcdef";

    /// rlx 0.11.0's mixed fleet: a tmux agent, a running rlxd agent and an ended one, with
    /// every key of the pinned shape (the other host's null, `held` null).
    fn mixed() -> Read {
        let json = format!(
            r#"{{"project": {{"id": "prj_demo"}}, "name": "demo-app", "codename": "demo",
                "tmux_session": "asq-demo", "spawn_host": "rlxd", "agents": [
                {{"agent": {{"id": "a1", "label": "manager", "role": "manager", "pane_id": "%3",
                   "tmux_socket": "asq", "pty_id": null, "ended_at": null}},
                  "state": "waiting", "host": "tmux", "tmux_session": "asq-demo", "held": null}},
                {{"agent": {{"id": "a2", "label": "coder-pty", "role": "coder", "pane_id": null,
                   "tmux_socket": null, "pty_id": "{PTY}", "ended_at": null}},
                  "state": "working", "host": "rlxd", "tmux_session": null, "held": null}},
                {{"agent": {{"id": "a3", "label": "coder-gone", "role": "coder", "pane_id": null,
                   "tmux_socket": null, "pty_id": "fedcba9876543210fedcba9876543210",
                   "ended_at": "2026-12-07T09:00:00Z"}},
                  "state": "exited", "host": "rlxd", "tmux_session": null, "held": null}}
            ]}}"#
        );
        parse(json.as_bytes()).expect("a null held, and null tmux keys, still parse")
    }

    #[test]
    fn an_rlxd_agent_is_marked_and_targets_its_pty_while_rlxd_has_it() {
        let read = mixed();
        assert!(has_rlxd_agent(&read), "a running rlxd agent: rlxd is asked");
        let panes = [pane("%3", "asq-demo", "manager", false)];
        let pty = Target::Rlxd(PtyTarget {
            pty_id: PtyId::parse(PTY).unwrap(),
        });
        let rows = |project: &FleetProject| -> Vec<(String, Host, Option<Target>, Option<u16>)> {
            project
                .agents
                .iter()
                .map(|a| (a.label.clone(), a.host, a.target.clone(), a.cols))
                .collect()
        };
        let manager = Target::Tmux(PaneTarget {
            socket: Socket::parse("asq").unwrap(),
            pane_id: "%3".into(),
        });
        // rlxd couldn't be asked: the rlxd row keeps its target, so opening it says why.
        let unknown = project(&entry(), Some(&read), &panes, &Ptys::Unknown);
        assert_eq!(
            rows(&unknown),
            [
                (
                    "manager".into(),
                    Host::Tmux,
                    Some(manager.clone()),
                    Some(120)
                ),
                ("coder-pty".into(), Host::Rlxd, Some(pty.clone()), None),
            ]
        );
        assert_eq!(
            unknown.ended, 1,
            "the ended rlxd agent is counted, not shown"
        );
        // rlxd lists the PTY: it keeps its target and gets its size.
        let listed = Ptys::Listed(vec![(PtyId::parse(PTY).unwrap(), 100, 30)]);
        let with = project(&entry(), Some(&read), &panes, &listed);
        assert_eq!(
            rows(&with)[1],
            ("coder-pty".into(), Host::Rlxd, Some(pty), Some(100))
        );
        // rlxd no longer has it: no target, so the gate won't open it.
        let gone = project(&entry(), Some(&read), &panes, &Ptys::Listed(Vec::new()));
        assert_eq!(rows(&gone)[1], ("coder-pty".into(), Host::Rlxd, None, None));
    }

    #[test]
    fn an_exited_row_whose_ended_at_is_not_recorded_yet_is_ended() {
        // The follow stream writes nothing (rlx fdd9fbcee): a dead agent reads exited while its
        // ended_at and exit_status are still null.
        let json = format!(
            r#"{{"project": {{"id": "prj_demo"}}, "name": "demo-app", "tmux_session": "asq-demo",
                "agents": [
                {{"agent": {{"id": "a1", "label": "coder-gone", "pane_id": "%5",
                   "tmux_socket": "asq", "pty_id": null, "ended_at": null}},
                  "state": "exited", "host": "tmux", "tmux_session": "asq-demo", "held": false}},
                {{"agent": {{"id": "a2", "label": "coder-pty", "pane_id": null,
                   "tmux_socket": null, "pty_id": "{PTY}", "ended_at": null}},
                  "state": "exited", "host": "rlxd", "tmux_session": null, "held": false}},
                {{"agent": {{"id": "a3", "label": "coder-dead", "pane_id": "%6",
                   "tmux_socket": "asq", "pty_id": null, "ended_at": null}},
                  "state": "exited", "host": "tmux", "tmux_session": "asq-demo", "held": false}}
            ]}}"#
        );
        let read = parse(json.as_bytes()).unwrap();
        assert!(
            !has_rlxd_agent(&read),
            "an exited rlxd agent has no PTY to ask rlxd about"
        );
        // %5 is gone; %6 is still up, dead: today's dead-pane rule keeps that row, with no
        // target (its pane id may be another agent's next).
        let panes = [pane("%6", "asq-demo", "coder-dead", true)];
        let p = project(&entry(), Some(&read), &panes, &Ptys::Unknown);
        let rows: Vec<_> = p
            .agents
            .iter()
            .map(|a| (a.label.as_str(), a.state.as_str(), a.target.is_some()))
            .collect();
        assert_eq!(rows, [("coder-dead", "exited", false)]);
        assert_eq!(p.ended, 2, "the other two are ended: counted, not shown");
    }

    #[test]
    fn a_fleet_whose_rlxd_agents_all_ended_never_asks_rlxd() {
        let json = br#"{"project": {"id": "prj_demo"}, "name": "demo-app", "agents": [
            {"agent": {"id": "a3", "label": "coder-gone", "pty_id": "fedcba9876543210fedcba9876543210",
               "ended_at": "2026-12-07T09:00:00Z"}, "state": "exited", "host": "rlxd", "held": false}]}"#;
        assert!(!has_rlxd_agent(&parse(json).unwrap()));
    }
}
