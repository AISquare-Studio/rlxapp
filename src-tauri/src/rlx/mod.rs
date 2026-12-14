//! The fleet shell's side of rlx (docs/architecture.md "Fleet shell"): the fleet as rlx lists
//! it, the board, the lifecycle actions and `fleet.host`, all through rlx's JSON CLI and the
//! one rlx runner (terminal/fleet.rs). Nothing here reads rlx's files.
//!
//! - **Reads cost.** One `rlx --json fleet ls --all` is ~0.34 s of CPU, so the UI asks only on
//!   cause (src/fleet/source.ts): a window added, closed or renamed on the fleet's server (the
//!   [`Watcher`], a listen-only tmux control client), focus, its own actions, and a slow timer
//!   while the window shows. A read can be for some projects only, by `project.id`.
//! - **One source.** A read answers in the lines `rlx --json fleet ls --all --every-project`
//!   prints (rlx 0.11.0): a snapshot per project keyed on `project.id`, then `synced`. Where rlx
//!   has `--follow`, ONE long-lived follower ([`follow`]) prints them live and the UI reads only
//!   as its fallback; each of its lines goes through the same builder as a read's.
//! - **Nothing starts here.** rlx starts and stops agents (`rlx fleet …`); the app never starts
//!   or ends a tmux server, rlxd or a pane. A spawn, restart or resume that would make rlx
//!   start the tmux server from inside the app is refused ([`Shell::starts_on_a_running_host`]):
//!   a restart or resume by the agent's own host, a spawn by `fleet.host`.
//! - **The tmux rule, relaxed on macOS only.** An rlx that starts the tmux server disclaimed
//!   from its caller (rlx caee40c4b: `tmux -D` through posix_spawn, so the server is its own
//!   responsible process, not the app's) lets a tmux start go while the server is down, when
//!   ALL hold ([`relaxed`]): the app runs on macOS; the project's last listing carried a
//!   top-level `spawn_host` (the same rlx change); the tmux the app resolved is 3.2 or newer
//!   (`tmux -V`, once per run; unknown is older); and the run isn't strict. rlx's start is
//!   best-effort (it falls back to the old start, the app's), so after each such start, if the
//!   server now runs, the core asks rlx's narrow doctor once (`rlx --json doctor --only
//!   fleet-hosts`, rlx 6a7c329e8: no Keychain, never the whole doctor; [`check`]): unless its
//!   'fleet host tmux' row says the server is its own, the run turns strict (today's rule, for
//!   the rest of the run) and the person is told. So does a start rlx didn't answer while the
//!   server is still down: rlx may start it later, and nothing would ask who owns it. The start's
//!   outcome is the UI's as soon as rlx answers it; the check follows on its own, and its verdict
//!   is its own answer ([`Shell::checked`]). While it is pending, another tmux start with the
//!   server down is refused. Linux has no responsible process to disclaim: tmux
//!   daemonizes and rlx adds nothing, so a scope or cgroup kill of the app could still reach a
//!   server it started; the rule stays there. Windows has no tmux.
//! - **Pause is one agent's.** `fleet pause <label>` goes only where rlx's own help says it
//!   takes a LABEL ([`Shell::can_pause`], asked once per run); on rlx 0.10.x a bare `fleet pause`
//!   pauses the whole fleet ([`actions`]).

pub mod actions;
pub mod check;
pub mod follow;
pub mod listing;
#[cfg(all(test, unix))]
mod tests;

use crate::terminal::backend::{
    Host, PaneInfo, PtyId, Status, Target, TerminalBackend, TerminalError,
};
use crate::terminal::fleet::{self, Ptys};
use crate::terminal::tmux::control::{Notice, Watcher};
use crate::terminal::{NO_RLX, Terminals, Tools};
use actions::{Action, Board, BoardJson, HostSetting, Outcome, PAUSE_NEEDS, PAUSE_UNSUPPORTED};
use check::{Busy, CHECK_PENDING, CHECK_PENDING_CODE, Checks, Probe, Ticket};
use follow::{Follow, FollowEvent, FollowStart};
use listing::{FleetProject, ProjectEntry};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

/// How long a listing (`project list`, `fleet ls`, `board`, `config get`) may take.
const LIST_LIMIT: Duration = Duration::from_secs(15);
/// How long an action may take (a stop's grace period, a spawn's admission): over it, the
/// command is left to finish on its own and the next read shows what it did.
const ACTION_LIMIT: Duration = Duration::from_secs(180);

/// What the app says instead of starting a fleet (the stability rule, 2026-12-05).
pub const START_FLEET: &str = "Start the fleet from a terminal first (rlx fleet spawn …)";

/// The first tmux with `-D` (foreground server), which rlx needs to start the server
/// disclaimed (rlx caee40c4b `start_disclaimed`); on an older one rlx starts it as before.
const TMUX_DISCLAIMS: (u32, u32) = (3, 2);

/// The relaxed tmux rule (the module doc): may rlx start the fleet's tmux server for a tmux
/// start? Only when every condition holds; `tmux` (the resolved tmux's version) is asked last,
/// and only then. Otherwise the tmux rule as it always was: [`START_FLEET`].
fn relaxed(
    on_macos: bool,
    strict: bool,
    spawn_host: bool,
    tmux: impl FnOnce() -> Option<(u32, u32)>,
) -> bool {
    on_macos && !strict && spawn_host && tmux().is_some_and(|version| version >= TMUX_DISCLAIMS)
}

/// How an action that may start an agent goes, when it goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Start {
    /// Its host runs (or it starts nothing): as ever.
    AsEver,
    /// A tmux start while the fleet's tmux server is down, under the relaxed rule: rlx starts
    /// the server, and the core checks after who owns it ([`check`]).
    StartsTmux,
}

/// What a restart or resume of an agent the last listing didn't show says.
pub const NOT_LISTED_AGENT: &str =
    "rlx didn't list that agent at the last read. Refresh, then try again.";

/// Which projects a read asks rlx about.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadRequest {
    /// Only these (by `project.id`, from the last project list); every one when absent, and
    /// `rlx --json project list` is asked again first.
    #[serde(default)]
    pub projects: Option<Vec<String>>,
    /// Also every project whose panes changed on the fleet server since the last read (a
    /// window came, went, was renamed or its program ended). A fleet session no project is known
    /// for, that wasn't there before, makes it a full read.
    #[serde(default)]
    pub changed: bool,
    /// Of `projects`, only those whose panes printed something since their last read (tmux's
    /// `window_activity`, with ACTIVITY_GRACE for rlx to catch up), or that weren't read for
    /// ACTIVE_MAX_AGE, or that have no session or a running rlxd agent (nothing tmux can tell
    /// by): a timed read of a quiet tmux fleet asks rlx nothing.
    #[serde(default)]
    pub if_active: bool,
}

/// A project is read again this long after its panes last printed (rlx sets a state a moment
/// after the pane shows it).
const ACTIVITY_GRACE: u64 = 10;
/// A project is read at least this often while asked, active or not.
const ACTIVE_MAX_AGE: u64 = 300;

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// What each session of the server held at the last read: its panes, their windows and
/// whether each has ended.
type Layout = HashMap<String, Vec<(String, String, bool)>>;

fn layout_of(panes: &[PaneInfo]) -> Layout {
    let mut layout: Layout = HashMap::new();
    for pane in panes {
        layout.entry(pane.session.clone()).or_default().push((
            pane.target.pane_id.clone(),
            pane.window.clone(),
            pane.dead,
        ));
    }
    for panes in layout.values_mut() {
        panes.sort();
    }
    layout
}

/// The fleet sessions whose panes differ between two layouts, and whether one of them is new.
fn changed_sessions(before: &Layout, now: &Layout) -> Vec<(String, bool)> {
    let mut sessions: Vec<(String, bool)> = now
        .iter()
        .filter(|(session, panes)| before.get(*session) != Some(*panes))
        .map(|(session, _)| (session.clone(), !before.contains_key(session)))
        .chain(
            before
                .keys()
                .filter(|session| !now.contains_key(*session))
                .map(|session| (session.clone(), false)),
        )
        .filter(|(session, _)| fleet::codename(session).is_some())
        .collect();
    sessions.sort();
    sessions
}

/// One line of the fleet: the shape `fleet ls --every-project` prints, one project per line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FleetLine {
    Project {
        project: FleetProject,
    },
    /// The follow stream's: a project gone from the sidebar.
    Removed {
        id: String,
    },
    /// After a full read: every project there is was in this batch.
    Synced {
        projects: usize,
    },
}

/// One read's answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetRead {
    /// ready, no-fleet (no server and no agent anywhere) or unavailable (no rlx, say).
    pub status: Status,
    /// The fleet's tmux server is running: a tmux spawn can go.
    pub server: bool,
    /// Why some of it couldn't be read, when so.
    pub problem: Option<String>,
    pub lines: Vec<FleetLine>,
}

/// Where the watcher's notices go.
type OnNotice = Arc<dyn Fn(Notice) + Send + Sync>;

/// The fleet shell's state.
#[derive(Default)]
pub struct Shell {
    /// The fleet's projects as rlx last listed them, in its order.
    projects: Mutex<Vec<ProjectEntry>>,
    /// Each project's agents as its last answered read listed them (a project rlx didn't
    /// answer for keeps its earlier ones): their panes and PTYs, together the listed-target
    /// gate, and where each agent runs (what a restart or resume of it would start).
    known: Mutex<HashMap<String, Known>>,
    /// Where new agents start, as rlx last said (`spawn_host`, `config get fleet.host`).
    host: Mutex<Option<String>>,
    /// The server's sessions and panes at the last read, and which project each session is.
    layout: Mutex<Layout>,
    sessions: Mutex<HashMap<String, String>>,
    watcher: Mutex<Option<Watcher>>,
    /// Where the watcher's notices go while the UI listens.
    sink: Mutex<Option<OnNotice>>,
    /// When each project was last listed (Unix seconds, as the read began).
    read_at: Mutex<HashMap<String, u64>>,
    /// The projects whose last listing had a running rlxd agent. Its PTY prints nothing tmux
    /// sees, so the activity gate can't tell such a project is quiet, and never skips it.
    on_rlxd: Mutex<HashSet<String>>,
    /// ACTIVITY_GRACE, unless a test set another.
    grace: Mutex<Option<u64>>,
    /// The follow stream's one child, while it runs.
    follow: Follow,
    /// Whether this rlx pauses ONE agent (`fleet pause --help` names a LABEL): None until rlx
    /// is asked, at most once per run. A pause that exits 2 sets it false for the run.
    pause: Mutex<Option<bool>>,
    /// How long `fleet pause --help` may take: LIST_LIMIT, unless a test set another.
    pause_help_limit: Mutex<Option<Duration>>,
    /// The version of the tmux the app resolved (`tmux -V`): None until asked, at most once per
    /// run and only on macOS; Some(None) when it couldn't be read, which counts as older.
    tmux_version: Mutex<Option<Option<(u32, u32)>>>,
    /// The checks after tmux starts under the relaxed rule, one at a time, and the strict rule
    /// they may turn on for the rest of the run ([`check`]).
    checks: Checks,
    /// How long rlx's narrow doctor may take: LIST_LIMIT, unless a test set another.
    doctor_limit: Mutex<Option<Duration>>,
    /// How long an action may take before rlx is let go: ACTION_LIMIT, unless a test set another.
    action_limit: Mutex<Option<Duration>>,
}

/// One project's agents, as its last answered read listed them.
#[derive(Default)]
struct Known {
    /// Their panes and PTYs: this project's part of the listed-target gate.
    targets: Vec<Target>,
    /// Each agent's host, by label.
    hosts: HashMap<String, Host>,
    /// The listing carried a top-level `spawn_host`: an rlx that starts the tmux server
    /// disclaimed (rlx caee40c4b; 0.10.x prints none).
    spawn_host: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn rlx_of<'a>(tools: &Tools<'a>) -> Result<&'a std::path::Path, TerminalError> {
    tools
        .rlx
        .ok_or_else(|| TerminalError::Unavailable(NO_RLX.into()))
}

impl Shell {
    /// The fleet, read now.
    pub fn read(
        &self,
        terminals: &Terminals,
        request: &ReadRequest,
    ) -> Result<FleetRead, TerminalError> {
        // A test build told of no fleet says so as its status, as a missing rlx does below.
        if let Some(reason) = terminals.unconnected() {
            return Ok(FleetRead {
                status: Status::Unavailable {
                    reason: reason.to_owned(),
                },
                server: false,
                problem: None,
                lines: Vec::new(),
            });
        }
        let tools = terminals.tools()?;
        let tmux_status = tools.tmux.status();
        let (panes, server) = match tools.tmux.list_panes() {
            Ok(panes) => (panes, true),
            Err(_) => (Vec::new(), false),
        };
        if !tools.fleet {
            // A private server (RLXAPP_TMUX_SOCKET): its sessions are the projects.
            let projects = listing::from_panes(&panes);
            self.remember(&projects, true, &HashSet::new(), terminals);
            let count = projects.len();
            let mut lines: Vec<FleetLine> = projects
                .into_iter()
                .map(|project| FleetLine::Project { project })
                .collect();
            lines.push(FleetLine::Synced { projects: count });
            return Ok(FleetRead {
                status: if server { Status::Ready } else { tmux_status },
                server,
                problem: None,
                lines,
            });
        }
        let Some(rlx) = tools.rlx else {
            return Ok(FleetRead {
                status: Status::Unavailable {
                    reason: NO_RLX.into(),
                },
                server,
                problem: None,
                lines: Vec::new(),
            });
        };
        let env = tools.tmux.env();
        let layout = layout_of(&panes);
        let before = std::mem::replace(&mut *lock(&self.layout), layout.clone());
        let mut asked = request.projects.clone();
        // A quiet project is skipped first; one whose panes changed is added back below.
        let now = unix_now();
        if request.if_active
            && let Some(ids) = asked.as_mut()
            && let Some(socket) = tools.tmux.sockets().first()
        {
            let activity = tools.tmux.activity_on(socket).unwrap_or_default();
            let sessions = lock(&self.sessions);
            let read_at = lock(&self.read_at);
            let on_rlxd = lock(&self.on_rlxd);
            let grace = lock(&self.grace).unwrap_or(ACTIVITY_GRACE);
            ids.retain(|id| {
                let Some(&last) = read_at.get(id) else {
                    return true;
                };
                if on_rlxd.contains(id) {
                    return true;
                }
                let newest = sessions
                    .iter()
                    .filter(|(_, project)| *project == id)
                    .filter_map(|(session, _)| activity.get(session))
                    .max();
                now.saturating_sub(last) >= ACTIVE_MAX_AGE
                    || newest.is_none_or(|&at| at + grace >= last)
            });
        }
        if request.changed
            && let Some(ids) = asked.as_mut()
        {
            let sessions = lock(&self.sessions);
            for (session, new) in changed_sessions(&before, &layout) {
                match sessions.get(&session) {
                    Some(id) if !ids.contains(id) => ids.push(id.clone()),
                    Some(_) => {}
                    // A fleet started for a project not seen yet: every project, then.
                    None if new => {
                        asked = None;
                        break;
                    }
                    None => {}
                }
            }
        }
        let full = asked.is_none();
        let mut problem = None;
        if full {
            match fleet::run(rlx, env, &["--json", "project", "list"], LIST_LIMIT)
                .filter(fleet::Reply::ok)
                .and_then(|r| serde_json::from_slice::<Vec<ProjectEntry>>(&r.stdout).ok())
            {
                Some(entries) => {
                    *lock(&self.projects) =
                        entries.into_iter().filter(ProjectEntry::in_fleet).collect();
                }
                None => problem = Some("rlx couldn't list its projects.".to_owned()),
            }
        }
        let entries: Vec<ProjectEntry> = {
            let known = lock(&self.projects);
            match &asked {
                None => known.clone(),
                Some(ids) => known
                    .iter()
                    .filter(|e| ids.contains(&e.id))
                    .cloned()
                    .collect(),
            }
        };
        let reads = listings(rlx, env, &entries);
        // rlxd is asked only when a listing has a running rlxd agent, and lets go after unless
        // a view holds it (its lazy connection): a PTY it no longer has is no target.
        let ptys = if reads.iter().flatten().any(listing::has_rlxd_agent) {
            match tools.rlxd.list_panes() {
                Ok(ptys) => Ptys::Listed(
                    ptys.into_iter()
                        .filter_map(|p| PtyId::parse(&p.pty_id).ok().map(|id| (id, p.cols, p.rows)))
                        .collect(),
                ),
                // Not running, or too old: the rows keep their targets, and opening one says why.
                Err(_) => Ptys::Unknown,
            }
        } else {
            Ptys::Unknown
        };
        {
            let mut read_at = lock(&self.read_at);
            let mut on_rlxd = lock(&self.on_rlxd);
            for (entry, read) in entries.iter().zip(&reads) {
                if let Some(read) = read {
                    read_at.insert(entry.id.clone(), now);
                    if listing::has_rlxd_agent(read) {
                        on_rlxd.insert(entry.id.clone());
                    } else {
                        on_rlxd.remove(&entry.id);
                    }
                }
            }
        }
        let projects: Vec<FleetProject> = entries
            .iter()
            .zip(&reads)
            .map(|(entry, read)| listing::project(entry, read.as_ref(), &panes, &ptys))
            .collect();
        if reads.iter().any(Option::is_none) && problem.is_none() {
            problem = Some("rlx didn't answer for every project.".to_owned());
        }
        if let Some(host) = projects.iter().find_map(|p| p.spawn_host.clone()) {
            *lock(&self.host) = Some(host);
        }
        {
            let mut sessions = lock(&self.sessions);
            if full {
                sessions.clear();
            }
            for project in &projects {
                if let Some(session) = &project.tmux_session {
                    sessions.insert(session.clone(), project.id.clone());
                }
            }
        }
        // A project rlx didn't answer for keeps what it listed before: its agents are unknown
        // now, not gone.
        let unanswered: HashSet<&str> = entries
            .iter()
            .zip(&reads)
            .filter(|(_, read)| read.is_none())
            .map(|(entry, _)| entry.id.as_str())
            .collect();
        self.remember(&projects, full && problem.is_none(), &unanswered, terminals);
        let any_agent = projects.iter().any(|p| !p.agents.is_empty());
        let count = projects.len();
        let mut lines: Vec<FleetLine> = projects
            .into_iter()
            .map(|project| FleetLine::Project { project })
            .collect();
        self.mark_starts_tmux(terminals, &mut lines);
        if full && problem.is_none() {
            lines.push(FleetLine::Synced { projects: count });
        }
        Ok(FleetRead {
            status: status_of(tmux_status, any_agent, count),
            server,
            problem,
            lines,
        })
    }

    /// Starts the follow stream (ending any there is): its events go to `send`, each batch
    /// built by `build` (the app's: [`Shell::build_follow`] on its managed state). No follow
    /// for a private server, no rlx or a test build told of no fleet: the UI reads instead.
    pub fn follow(
        &self,
        terminals: &Terminals,
        retry: bool,
        build: follow::Build,
        send: follow::Sender,
    ) -> FollowStart {
        let unsupported = |reason: &str| FollowStart::Unsupported {
            reason: reason.to_owned(),
        };
        if let Some(reason) = terminals.unconnected() {
            self.follow.stop();
            return unsupported(reason);
        }
        let tools = match terminals.tools() {
            Ok(tools) => tools,
            Err(error) => {
                self.follow.stop();
                return unsupported(&error.to_string());
            }
        };
        let Some(rlx) = tools.rlx.filter(|_| tools.fleet) else {
            self.follow.stop();
            return unsupported(NO_RLX);
        };
        let command = fleet::command(rlx, tools.tmux.env());
        self.follow.start(rlx, command, retry, build, send)
    }

    /// Ends the follow stream (the UI's window is hidden, or the app quits).
    pub fn stop_follow(&self) -> bool {
        self.follow.stop()
    }

    /// Ends the follow stream because the window was closed to hidden or minimised, telling
    /// the UI, which follows again when the window shows.
    pub fn pause_follow(&self) {
        self.follow.pause();
    }

    /// The follower's pid, while one runs (tests).
    #[cfg(test)]
    pub fn follower_pid(&self) -> Option<u32> {
        self.follow.pid()
    }

    /// One batch of the follow stream, built as a read builds its lines: each snapshot joined
    /// with the server's panes (listed once per batch) and, when it has a running rlxd agent,
    /// rlxd's PTYs; the listed-target gate, hosts, sessions and activity marks kept as a read
    /// keeps them. A batch with `synced` is every project there is. A snapshot names its group
    /// by id only, so `project list` names them (its LIST_LIMIT): once for the start batch, and
    /// once for a later batch that brings a project the app hasn't seen; never per line. A
    /// snapshot out of the fleet (its codename gone) is a removal, as a read drops it.
    pub fn build_follow(
        &self,
        terminals: &Terminals,
        lines: Vec<follow::Line>,
        skipped: usize,
    ) -> FollowEvent {
        let Ok(tools) = terminals.tools() else {
            return FollowEvent::Lines {
                status: Status::Unavailable {
                    reason: NO_RLX.into(),
                },
                server: false,
                problem: None,
                lines: Vec::new(),
                skipped,
            };
        };
        let synced = lines
            .iter()
            .any(|l| matches!(l, follow::Line::Synced { .. }));
        let unseen = !synced && {
            let known = lock(&self.projects);
            lines.iter().any(|l| {
                matches!(l, follow::Line::Project(s)
                    if s.entry.in_fleet() && !known.iter().any(|e| e.id == s.entry.id))
            })
        };
        // Group names, by project id. Not listed (rlx failed): each keeps the one it had.
        let groups: Option<HashMap<String, Option<String>>> = (synced || unseen)
            .then_some(tools.rlx)
            .flatten()
            // A read: one past its limit is killed and reaped, never left behind.
            .and_then(|rlx| {
                fleet::run_read(
                    rlx,
                    tools.tmux.env(),
                    &["--json", "project", "list"],
                    LIST_LIMIT,
                )
            })
            .filter(fleet::Reply::ok)
            .and_then(|r| serde_json::from_slice::<Vec<ProjectEntry>>(&r.stdout).ok())
            .map(|listed| listed.into_iter().map(|e| (e.id, e.group)).collect());
        let tmux_status = tools.tmux.status();
        let (panes, server) = match tools.tmux.list_panes() {
            Ok(panes) => (panes, true),
            Err(_) => (Vec::new(), false),
        };
        *lock(&self.layout) = layout_of(&panes);
        let ptys = if lines
            .iter()
            .any(|l| matches!(l, follow::Line::Project(s) if listing::has_rlxd_agent(&s.read)))
        {
            match tools.rlxd.list_panes() {
                Ok(ptys) => Ptys::Listed(
                    ptys.into_iter()
                        .filter_map(|p| PtyId::parse(&p.pty_id).ok().map(|id| (id, p.cols, p.rows)))
                        .collect(),
                ),
                Err(_) => Ptys::Unknown,
            }
        } else {
            Ptys::Unknown
        };
        let now = unix_now();
        let mut out = Vec::with_capacity(lines.len());
        let mut built: Vec<FleetProject> = Vec::new();
        let mut gone: Vec<String> = Vec::new();
        {
            let mut entries = lock(&self.projects);
            let mut read_at = lock(&self.read_at);
            let mut on_rlxd = lock(&self.on_rlxd);
            // A synced batch is every project: its entries replace the known ones, in its order.
            let mut batch: Vec<ProjectEntry> = Vec::new();
            for line in lines {
                // Only fleet projects, as a read lists them (`project list`'s codename): one that
                // left the fleet is gone from the sidebar.
                let line = match line {
                    follow::Line::Project(s) if !s.entry.in_fleet() => {
                        let id = s.entry.id;
                        if !entries.iter().any(|e| e.id == id) && !built.iter().any(|p| p.id == id)
                        {
                            continue;
                        }
                        follow::Line::Removed { id }
                    }
                    line => line,
                };
                match line {
                    follow::Line::Project(snapshot) => {
                        let follow::Snapshot { mut entry, read } = *snapshot;
                        entry.group = match groups.as_ref().and_then(|g| g.get(&entry.id)) {
                            Some(group) => group.clone(),
                            None => entries
                                .iter()
                                .find(|e| e.id == entry.id)
                                .and_then(|e| e.group.clone()),
                        };
                        read_at.insert(entry.id.clone(), now);
                        if listing::has_rlxd_agent(&read) {
                            on_rlxd.insert(entry.id.clone());
                        } else {
                            on_rlxd.remove(&entry.id);
                        }
                        let project = listing::project(&entry, Some(&read), &panes, &ptys);
                        let into = if synced { &mut batch } else { &mut *entries };
                        match into.iter_mut().find(|e| e.id == entry.id) {
                            Some(known) => *known = entry,
                            None => into.push(entry),
                        }
                        gone.retain(|id| *id != project.id);
                        built.retain(|p| p.id != project.id);
                        built.push(project.clone());
                        out.push(FleetLine::Project { project });
                    }
                    follow::Line::Removed { id } => {
                        entries.retain(|e| e.id != id);
                        batch.retain(|e| e.id != id);
                        built.retain(|p| p.id != id);
                        read_at.remove(&id);
                        on_rlxd.remove(&id);
                        gone.push(id.clone());
                        out.push(FleetLine::Removed { id });
                    }
                    follow::Line::Synced { .. } => {
                        out.push(FleetLine::Synced {
                            projects: batch.len(),
                        });
                    }
                }
            }
            if synced {
                *entries = batch;
            }
        }
        if let Some(host) = built.iter().find_map(|p| p.spawn_host.clone()) {
            *lock(&self.host) = Some(host);
        }
        {
            let mut sessions = lock(&self.sessions);
            if synced {
                sessions.clear();
            }
            sessions.retain(|_, id| !gone.contains(id));
            for project in &built {
                if let Some(session) = &project.tmux_session {
                    sessions.insert(session.clone(), project.id.clone());
                }
            }
        }
        self.forget(&gone);
        self.remember(&built, synced, &HashSet::new(), terminals);
        self.mark_starts_tmux(terminals, &mut out);
        let (any_agent, count) = {
            let known = lock(&self.known);
            (
                known.values().any(|k| !k.hosts.is_empty()),
                lock(&self.projects).len(),
            )
        };
        FollowEvent::Lines {
            status: status_of(tmux_status, any_agent, count),
            server,
            problem: None,
            lines: out,
            skipped,
        }
    }

    /// Says on each project line whether the relaxed tmux rule applies to it, as the gate would
    /// decide it now ([`Shell::starts_tmux`]): what the UI gates Spawn, Restart and Resume on.
    /// Asks rlx nothing; tmux only its version, once per run, on macOS.
    fn mark_starts_tmux(&self, terminals: &Terminals, lines: &mut [FleetLine]) {
        for line in lines {
            if let FleetLine::Project { project } = line {
                project.starts_tmux = self.starts_tmux(terminals, &project.id);
            }
        }
    }

    /// Does the relaxed tmux rule apply to `project` ([`relaxed`])? Its spawn host is the one
    /// its last answered listing carried.
    fn starts_tmux(&self, terminals: &Terminals, project: &str) -> bool {
        let spawn_host = lock(&self.known).get(project).is_some_and(|k| k.spawn_host);
        let strict = self.checks.strict();
        relaxed(cfg!(target_os = "macos"), strict, spawn_host, || {
            self.tmux_version(terminals)
        })
    }

    /// The resolved tmux's version, asked once per run (`tmux -V`) and kept; None (older) when
    /// it couldn't be read, or there is no tmux to ask.
    fn tmux_version(&self, terminals: &Terminals) -> Option<(u32, u32)> {
        *lock(&self.tmux_version).get_or_insert_with(|| {
            terminals
                .tools()
                .ok()
                .and_then(|tools| tools.tmux.version())
        })
    }

    /// After a start that went while the fleet's tmux server was down ([`Start::StartsTmux`]),
    /// once rlx answered it (`answered`) or was let go past the action's limit: the check of who
    /// owns the server, on its own thread ([`check`]), with what it reads with. Without tools or
    /// rlx to ask (neither can be, after rlx ran the start), who owns it can't be told.
    fn check_started_server(&self, terminals: &Terminals, answered: bool, ticket: Ticket) {
        let tools = terminals.tools().ok();
        let Some((tools, rlx)) = tools.as_ref().and_then(|t| Some((t, t.rlx?))) else {
            return ticket.settle(Some(actions::DOCTOR_SILENT.to_owned()));
        };
        ticket.run(Probe {
            rlx: rlx.to_owned(),
            env: tools.tmux.env().clone(),
            sockets: tools.tmux.sockets().to_vec(),
            answered,
            limit: lock(&self.doctor_limit).unwrap_or(LIST_LIMIT),
        });
    }

    /// The verdict of the check `id` (an outcome's `check`), once it is in: it waits while the
    /// check is pending, at most its doctor's limit. What to tell the person (the run is strict
    /// then), or None.
    pub fn checked(&self, id: u64) -> Option<String> {
        self.checks.verdict(id)
    }

    /// Ends the pending check, if any (the window hidden, the app quitting): its doctor is
    /// killed and reaped before this returns; one not started yet never starts.
    pub fn stop_check(&self) {
        self.checks.stop();
    }

    /// The pending check's doctor, while one runs (tests).
    #[cfg(test)]
    pub fn doctor_pid(&self) -> Option<u32> {
        self.checks.doctor_pid()
    }

    /// Begins a check and runs only its doctor, with `rlx` (tests: the app's quit and hide).
    #[cfg(test)]
    pub fn check_doctor(&self, rlx: &std::path::Path, limit: Duration) -> u64 {
        let ticket = self.checks.begin().expect("no check pending");
        let id = ticket.id();
        ticket.run_doctor(Probe {
            rlx: rlx.to_owned(),
            env: crate::terminal::env::ToolEnv::current(),
            sockets: Vec::new(),
            answered: true,
            limit,
        });
        id
    }

    /// How long rlx's narrow doctor may take (tests).
    #[cfg(test)]
    pub fn set_doctor_limit(&self, limit: Duration) {
        *lock(&self.doctor_limit) = Some(limit);
    }

    /// How long an action may take before rlx is let go (tests).
    #[cfg(test)]
    pub fn set_action_limit(&self, limit: Duration) {
        *lock(&self.action_limit) = Some(limit);
    }

    /// Drops projects gone from the follow stream from the listed-target gate.
    fn forget(&self, gone: &[String]) {
        if gone.is_empty() {
            return;
        }
        let mut known = lock(&self.known);
        for id in gone {
            known.remove(id);
        }
    }

    /// Keeps each answered project's agents (their panes, PTYs and hosts) and sets the
    /// listed-target gate to every project's, rlxd's included (on every read), and starts the
    /// watcher when the UI listens and there is none. `all`: these are every project there is.
    /// `unanswered`: projects rlx didn't answer for, which keep what they had.
    fn remember(
        &self,
        projects: &[FleetProject],
        all: bool,
        unanswered: &HashSet<&str>,
        terminals: &Terminals,
    ) {
        {
            let mut known = lock(&self.known);
            if all {
                known.clear();
            }
            for project in projects
                .iter()
                .filter(|p| !unanswered.contains(p.id.as_str()))
            {
                known.insert(
                    project.id.clone(),
                    Known {
                        targets: project
                            .agents
                            .iter()
                            .filter_map(|a| a.target.clone())
                            .collect(),
                        hosts: project
                            .agents
                            .iter()
                            .map(|a| (a.label.clone(), a.host))
                            .collect(),
                        spawn_host: project.spawn_host.is_some(),
                    },
                );
            }
            terminals.set_listed(known.values().flat_map(|k| k.targets.iter().cloned()));
        }
        if lock(&self.sink).is_some() {
            self.ensure_watcher(terminals);
        }
    }

    fn ensure_watcher(&self, terminals: &Terminals) {
        let Some(sink) = lock(&self.sink).clone() else {
            return;
        };
        let mut watcher = lock(&self.watcher);
        if watcher.as_ref().is_some_and(Watcher::alive) {
            return;
        }
        let Ok(tools) = terminals.tools() else {
            return;
        };
        let Some(socket) = tools.tmux.sockets().first().cloned() else {
            return;
        };
        *watcher = tools.tmux.watch(&socket, sink).ok();
    }

    /// The UI listens for the fleet server's window changes (`on` gets each notice).
    pub fn watch(&self, terminals: &Terminals, on: OnNotice) {
        *lock(&self.sink) = Some(on);
        lock(&self.watcher).take();
        self.ensure_watcher(terminals);
    }

    /// The UI stopped listening (its window hidden): the watcher detaches.
    pub fn unwatch(&self) {
        lock(&self.sink).take();
        lock(&self.watcher).take();
    }

    /// The watcher's tmux client, while there is one (tests).
    #[cfg(test)]
    pub fn watcher_pid(&self) -> Option<u32> {
        lock(&self.watcher)
            .as_ref()
            .filter(|w| w.alive())
            .map(Watcher::pid)
    }

    /// Would `action` start an agent only on a host that already runs? rlx would otherwise
    /// start the fleet's tmux server from inside the app, which then becomes its macOS
    /// "responsible process" (the 2026-12-05 outage). An rlxd host is fine: an rlx that has
    /// one (0.11.0 or later) starts rlxd detached from its caller (rlx #869).
    /// - Restart and Resume start the agent on its OWN host, whatever `fleet.host` says (rlx
    ///   0.11.0's rule): a tmux agent needs the fleet's server up. An agent the last listing
    ///   didn't show is refused: its host isn't known.
    /// - Spawn starts on `fleet.host`: tmux needs the server up. When only the cached setting
    ///   says rlxd, rlx is asked again first (it may have changed in a terminal since).
    /// - Where the relaxed tmux rule applies to the project ([`Shell::starts_tmux`]), a tmux
    ///   start goes with the server down ([`Start::StartsTmux`]): rlx starts it disclaimed.
    ///
    /// How it goes, or the refusal.
    fn starts_on_a_running_host(
        &self,
        terminals: &Terminals,
        action: &Action,
    ) -> Result<Start, Box<Outcome>> {
        let tmux_up = || {
            terminals
                .tools()
                .is_ok_and(|tools| tools.tmux.status() == Status::Ready)
        };
        let down = |project: &str| {
            if self.starts_tmux(terminals, project) {
                Ok(Start::StartsTmux)
            } else {
                Err(Box::new(Outcome::failed("host_not_running", START_FLEET)))
            }
        };
        match action {
            Action::Restart { project, label } | Action::Resume { project, label } => {
                let host = lock(&self.known)
                    .get(project)
                    .and_then(|k| k.hosts.get(label))
                    .copied();
                match host {
                    None => Err(Box::new(Outcome::failed("not_listed", NOT_LISTED_AGENT))),
                    Some(Host::Tmux) if !tmux_up() => down(project),
                    Some(_) => Ok(Start::AsEver),
                }
            }
            Action::Spawn { project, .. } => {
                if tmux_up() {
                    return Ok(Start::AsEver);
                }
                if lock(&self.host).as_deref() != Some("rlxd") {
                    return down(project);
                }
                match self.host(terminals) {
                    Ok(HostSetting::Set { value }) if value == "rlxd" => Ok(Start::AsEver),
                    _ => down(project),
                }
            }
            // Pause, like Stop, starts nothing: no host to wait for.
            Action::Stop { .. } | Action::Tell { .. } | Action::Pause { .. } => Ok(Start::AsEver),
        }
    }

    /// Can this rlx pause ONE agent? `rlx fleet pause --help` (a read: the same rlx and tool
    /// environment as the listings, killed past its limit) answers it with no side effect: yes
    /// only when it exits 0 and its usage line names a LABEL. Asked at most once per run, the
    /// first time the UI wants to know or a pause would go, and kept: the lock is held while
    /// rlx answers, so a second caller waits for the one answer. Help that fails, times out or
    /// lacks LABEL is no. With no rlx to ask, it is no, and nothing is kept.
    ///
    /// Never the version: rc builds of rlx 0.11.0 still report 0.10.4.
    pub fn can_pause(&self, terminals: &Terminals) -> bool {
        let mut known = lock(&self.pause);
        if let Some(answer) = *known {
            return answer;
        }
        if terminals.unconnected().is_some() {
            return false;
        }
        let Ok(tools) = terminals.tools() else {
            return false;
        };
        let Some(rlx) = tools.rlx else {
            return false;
        };
        let limit = lock(&self.pause_help_limit).unwrap_or(LIST_LIMIT);
        let answer = fleet::run_read(rlx, tools.tmux.env(), &actions::pause_help_argv(), limit)
            .is_some_and(|reply| reply.ok() && actions::pause_takes_a_label(&reply.stdout));
        *known = Some(answer);
        answer
    }

    /// How long `fleet pause --help` may take (tests).
    #[cfg(test)]
    pub fn set_pause_help_limit(&self, limit: Duration) {
        *lock(&self.pause_help_limit) = Some(limit);
    }

    /// Asks rlx to do `action`, and what it answered, as soon as it answered. After a tmux start
    /// with the server down, the check of who owns the server follows on its own: the outcome
    /// says its id ([`Outcome::check`]), and [`Shell::checked`] its verdict.
    pub fn act(&self, terminals: &Terminals, action: &Action) -> Outcome {
        let argv = match action.argv() {
            Ok(argv) => argv,
            Err(why) => return Outcome::failed("refused", why),
        };
        let start = match self.starts_on_a_running_host(terminals, action) {
            Ok(start) => start,
            Err(refused) => return *refused,
        };
        let pause = matches!(action, Action::Pause { .. });
        // A pause goes only where rlx's help said it takes a label: on rlx 0.10.x the label
        // would be its usage error, and a bare `fleet pause` the whole fleet's.
        if pause && !self.can_pause(terminals) {
            return Outcome::failed(PAUSE_UNSUPPORTED, PAUSE_NEEDS);
        }
        let tools = match terminals.tools() {
            Ok(tools) => tools,
            Err(error) => return Outcome::failed("unavailable", error.to_string()),
        };
        let rlx = match rlx_of(&tools) {
            Ok(rlx) => rlx,
            Err(error) => return Outcome::failed("unavailable", error.to_string()),
        };
        // A tmux start with the server down is checked after; while a check is pending, no
        // other goes, so none slips through before its verdict.
        let ticket = match start {
            Start::AsEver => None,
            Start::StartsTmux => match self.checks.begin() {
                Ok(ticket) => Some(ticket),
                Err(Busy::Strict) => return Outcome::failed("host_not_running", START_FLEET),
                Err(Busy::Pending) => return Outcome::failed(CHECK_PENDING_CODE, CHECK_PENDING),
            },
        };
        let limit = lock(&self.action_limit).unwrap_or(ACTION_LIMIT);
        let reply = fleet::run(rlx, tools.tmux.env(), &argv, limit);
        let answered = reply.is_some();
        let mut outcome = match reply {
            // Belt and braces: rlx read the label as a usage error after all (exit 2, raised
            // while parsing, before anything ran). No pause for the rest of the run; nothing
            // is retried.
            Some(reply) if pause && reply.code == Some(2) => {
                *lock(&self.pause) = Some(false);
                Outcome::failed(PAUSE_UNSUPPORTED, PAUSE_NEEDS)
            }
            Some(reply) => Outcome::read(reply.code, &reply.stdout),
            None => Outcome::failed(
                "no_answer",
                "rlx is still working on it, or couldn't start. The list shows what it did.",
            ),
        };
        // rlx may have started the fleet's tmux server: who owns it, once, on its own.
        if let Some(ticket) = ticket {
            outcome.check = Some(ticket.id());
            self.check_started_server(terminals, answered, ticket);
        }
        outcome
    }

    /// A project's board.
    pub fn board(&self, terminals: &Terminals, project: &str) -> Result<Board, TerminalError> {
        let tools = terminals.tools()?;
        let rlx = rlx_of(&tools)?;
        let argv = actions::board_argv(project).map_err(TerminalError::Refused)?;
        let reply = fleet::run(rlx, tools.tmux.env(), &argv, LIST_LIMIT)
            .ok_or_else(|| TerminalError::Unavailable("rlx didn't answer.".into()))?;
        let outcome = Outcome::read(reply.code, &reply.stdout);
        if !outcome.ok {
            return Err(TerminalError::Unavailable(
                outcome.detail.or(outcome.error).unwrap_or_default(),
            ));
        }
        serde_json::from_value::<BoardJson>(outcome.data)
            .map(Board::from)
            .map_err(|e| TerminalError::Unavailable(format!("rlx's board didn't read: {e}")))
    }

    /// `fleet.host`: `rlx --json config get fleet.host`.
    pub fn host(&self, terminals: &Terminals) -> Result<HostSetting, TerminalError> {
        self.config(terminals, actions::host_get_argv())
    }

    /// Sets `fleet.host` (`rlx --json config set fleet.host <value>`); never config.toml.
    pub fn set_host(
        &self,
        terminals: &Terminals,
        value: &str,
    ) -> Result<HostSetting, TerminalError> {
        let argv = actions::host_set_argv(value).map_err(TerminalError::Refused)?;
        self.config(terminals, argv)
    }

    fn config(
        &self,
        terminals: &Terminals,
        argv: Vec<String>,
    ) -> Result<HostSetting, TerminalError> {
        let tools = terminals.tools()?;
        let rlx = rlx_of(&tools)?;
        let reply = fleet::run(rlx, tools.tmux.env(), &argv, LIST_LIMIT)
            .ok_or_else(|| TerminalError::Unavailable("rlx didn't answer.".into()))?;
        let setting = actions::read_host(&Outcome::read(reply.code, &reply.stdout));
        match &setting {
            HostSetting::Set { value } => *lock(&self.host) = Some(value.clone()),
            HostSetting::Unsupported => *lock(&self.host) = Some("tmux".into()),
            HostSetting::Unknown { .. } => {}
        }
        Ok(setting)
    }
}

/// The fleet's status for the UI: the tmux server's, but rlx's word stands when it listed
/// agents (on rlxd, or ended) or projects without a server.
fn status_of(tmux: Status, any_agent: bool, projects: usize) -> Status {
    match tmux {
        Status::Ready => Status::Ready,
        // No server: still rlx's word, for agents on rlxd and the ended ones.
        _ if any_agent => Status::Ready,
        Status::NoFleet => Status::NoFleet,
        Status::Unavailable { .. } if projects > 0 => Status::Ready,
        other => other,
    }
}

/// `rlx --json fleet ls --all --project=<id>` for each project, in parallel; None for a
/// project rlx didn't answer for.
fn listings(
    rlx: &std::path::Path,
    env: &crate::terminal::env::ToolEnv,
    entries: &[ProjectEntry],
) -> Vec<Option<listing::Read>> {
    let handles: Vec<_> = entries
        .iter()
        .map(|entry| {
            let (rlx, env) = (rlx.to_owned(), env.clone());
            let argv = ls_argv(&entry.id);
            std::thread::spawn(move || {
                let reply = fleet::run(&rlx, &env, &argv?, LIST_LIMIT).filter(fleet::Reply::ok)?;
                listing::parse(&reply.stdout)
            })
        })
        .collect();
    handles
        .into_iter()
        .map(|h| h.join().ok().flatten())
        .collect()
}

/// `rlx --json fleet ls --all --project=<id>`, or None for an id that can't be sent.
pub fn ls_argv(project: &str) -> Option<Vec<String>> {
    actions::project_id(project).ok()?;
    Some(
        ["--json", "fleet", "ls", "--all"]
            .map(String::from)
            .into_iter()
            .chain([format!("--project={project}")])
            .collect(),
    )
}

/// A notice for the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WatchEvent {
    Windows,
    Sessions,
    Ended,
}

impl From<Notice> for WatchEvent {
    fn from(notice: Notice) -> Self {
        match notice {
            Notice::Windows => Self::Windows,
            Notice::Sessions => Self::Sessions,
            Notice::Ended => Self::Ended,
        }
    }
}

/// Runs `work` off the async runtime's threads: rlx and tmux calls block.
async fn blocking<R: Runtime, T: Send + 'static>(
    app: AppHandle<R>,
    work: impl FnOnce(&Shell, &Terminals) -> Result<T, TerminalError> + Send + 'static,
) -> Result<T, TerminalError> {
    tauri::async_runtime::spawn_blocking(move || {
        work(&app.state::<Shell>(), &app.state::<Terminals>())
    })
    .await
    .map_err(|e| TerminalError::Tmux(e.to_string()))?
}

#[tauri::command]
pub async fn fleet_read<R: Runtime>(
    app: AppHandle<R>,
    request: ReadRequest,
) -> Result<FleetRead, TerminalError> {
    blocking(app, move |shell, terminals| shell.read(terminals, &request)).await
}

#[tauri::command]
pub async fn fleet_watch<R: Runtime>(
    app: AppHandle<R>,
    events: Channel<WatchEvent>,
) -> Result<(), TerminalError> {
    let on: Arc<dyn Fn(Notice) + Send + Sync> = Arc::new(move |notice| {
        let _ = events.send(notice.into());
    });
    blocking(app, move |shell, terminals| {
        shell.watch(terminals, on);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn fleet_unwatch<R: Runtime>(app: AppHandle<R>) -> Result<(), TerminalError> {
    blocking(app, |shell, _| {
        shell.unwatch();
        Ok(())
    })
    .await
}

/// Starts the follow stream: its events arrive on `events`. `retry`: the user asked (Refresh),
/// so an rlx found without `--follow`, or a death's backoff, doesn't hold it back.
#[tauri::command]
pub async fn fleet_follow<R: Runtime>(
    app: AppHandle<R>,
    events: Channel<FollowEvent>,
    retry: bool,
) -> Result<FollowStart, TerminalError> {
    let send: follow::Sender = Arc::new(move |event| {
        let _ = events.send(event);
    });
    let on = app.clone();
    let build: follow::Build = Box::new(move |lines, skipped| {
        on.state::<Shell>()
            .build_follow(&on.state::<Terminals>(), lines, skipped)
    });
    blocking(app, move |shell, terminals| {
        Ok(shell.follow(terminals, retry, build, send))
    })
    .await
}

/// Ends the follow stream (the window is hidden).
#[tauri::command]
pub async fn fleet_unfollow<R: Runtime>(app: AppHandle<R>) -> Result<(), TerminalError> {
    blocking(app, |shell, _| {
        shell.stop_follow();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn fleet_act<R: Runtime>(
    app: AppHandle<R>,
    action: Action,
) -> Result<Outcome, TerminalError> {
    blocking(app, move |shell, terminals| {
        Ok(shell.act(terminals, &action))
    })
    .await
}

/// The verdict of the check that followed an action (its outcome's `check`), once it is in:
/// what to tell the person, or null ([`Shell::checked`]).
#[tauri::command]
pub async fn fleet_checked<R: Runtime>(
    app: AppHandle<R>,
    check: u64,
) -> Result<Option<String>, TerminalError> {
    blocking(app, move |shell, _| Ok(shell.checked(check))).await
}

/// Whether this rlx pauses one agent: asked of rlx once per run ([`Shell::can_pause`]).
#[tauri::command]
pub async fn fleet_can_pause<R: Runtime>(app: AppHandle<R>) -> Result<bool, TerminalError> {
    blocking(app, |shell, terminals| Ok(shell.can_pause(terminals))).await
}

#[tauri::command]
pub async fn fleet_board<R: Runtime>(
    app: AppHandle<R>,
    project: String,
) -> Result<Board, TerminalError> {
    blocking(app, move |shell, terminals| {
        shell.board(terminals, &project)
    })
    .await
}

#[tauri::command]
pub async fn fleet_host<R: Runtime>(app: AppHandle<R>) -> Result<HostSetting, TerminalError> {
    blocking(app, |shell, terminals| shell.host(terminals)).await
}

#[tauri::command]
pub async fn fleet_set_host<R: Runtime>(
    app: AppHandle<R>,
    value: String,
) -> Result<HostSetting, TerminalError> {
    blocking(app, move |shell, terminals| {
        shell.set_host(terminals, &value)
    })
    .await
}
