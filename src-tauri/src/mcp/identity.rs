//! Who is calling: the fleet agent whose process started this server.
//!
//! rlx sets `AISQUARE_FLEET_AGENT` (the fleet row id, `fleet ls`'s `agent.id`) on every agent it
//! spawns, and the agent's children (this server, under Claude Code) inherit it. A row id names
//! one incarnation only (a restart, resume or switch makes a new one under the same label), so
//! the first write looks the row up in rlx's own listing and records the actor as
//! `<project.id>.<label>`. The answer is kept for the life of this process, which is that
//! incarnation's. A failed lookup is kept for [`RETRY_AFTER`] and said in each refusal, so a row
//! rlx doesn't list costs one listing a minute, not one per write. Without the variable (`rlx launch`, `accounts run`, a person's shell) every
//! write is refused; reads work.
//!
//! This is attribution, not security: the person's confirm in the app is the safety.
//!
//! The listing's rlx calls are this server's only processes: `rlx --json fleet ls --all
//! --every-project` when the installed rlx has it, else `rlx --json project list` and `rlx --json
//! fleet ls --all --project <id>` per fleet project, all read-only, through the app's one rlx
//! runner ([`fleet::run_read`], which sets the one resolved `RLX_HOME`, and kills a listing that
//! runs past its 15 s). `--every-project` without `--follow` is the one-shot listing (the stream
//! is `--follow`'s). rlx is found on this process's PATH: no login shell is asked.

use crate::dashboards::Actor;
use crate::terminal::env::ToolEnv;
use crate::terminal::fleet;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The variable rlx sets on every fleet agent it spawns: its row id.
pub const AGENT_VAR: &str = "AISQUARE_FLEET_AGENT";

/// How long one rlx listing may take.
const LIST_LIMIT: Duration = Duration::from_secs(15);

/// How long a failed lookup stands before rlx is asked again.
pub const RETRY_AFTER: Duration = Duration::from_secs(60);

pub const NOT_AN_AGENT: &str = "Run this from an rlx fleet agent: changing dashboards needs one (AISQUARE_FLEET_AGENT isn't set here). Reading works from anywhere.";
pub const NO_RLX: &str =
    "rlx isn't on this agent's PATH, so it can't say which fleet agent this is.";

/// The actor for this process's writes, looked up once.
pub struct Identity {
    row: Option<String>,
    rlx: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    env: ToolEnv,
    found: Mutex<Found>,
    retry_after: Duration,
}

/// The lookup's outcome so far.
#[derive(Default)]
enum Found {
    #[default]
    NotYet,
    Agent(Actor),
    /// Why it failed, and when.
    Failed(String, Instant),
}

impl Identity {
    /// From this process's environment: the row id, and rlx on its PATH.
    pub fn from_env() -> Self {
        let env = ToolEnv::current();
        let finder = env.clone();
        Self {
            row: std::env::var(AGENT_VAR)
                .ok()
                .filter(|id| !id.trim().is_empty()),
            rlx: Box::new(move || finder.find("rlx")),
            env,
            found: Mutex::new(Found::NotYet),
            retry_after: RETRY_AFTER,
        }
    }

    /// Whether a fleet row id was given at all (reads never ask).
    pub fn row(&self) -> Option<&str> {
        self.row.as_deref()
    }

    /// The actor, looked up at the first write and then kept. A failed lookup stands for
    /// [`RETRY_AFTER`] (rlx may have been busy, or the row not listed yet), and each refusal
    /// in that time says when rlx is asked again.
    pub fn actor(&self) -> Result<Actor, String> {
        let Some(row) = self.row.as_deref() else {
            return Err(NOT_AN_AGENT.into());
        };
        let mut found = self.found.lock().unwrap_or_else(|p| p.into_inner());
        match &*found {
            Found::Agent(actor) => return Ok(actor.clone()),
            Found::Failed(why, at) if at.elapsed() < self.retry_after => {
                return Err(retry_note(why, self.retry_after - at.elapsed()));
            }
            _ => {}
        }
        match self.look_up(row) {
            Ok(actor) => {
                *found = Found::Agent(actor.clone());
                Ok(actor)
            }
            Err(why) => {
                let note = retry_note(&why, self.retry_after);
                *found = Found::Failed(why, Instant::now());
                Err(note)
            }
        }
    }

    fn look_up(&self, row: &str) -> Result<Actor, String> {
        let rlx = (self.rlx)().ok_or(NO_RLX)?;
        let (project, label) = lookup(&rlx, &self.env, row).ok_or_else(|| {
            format!("rlx doesn't list the fleet agent {row}, so this can't change dashboards. Run this from an rlx fleet agent.")
        })?;
        Actor::agent(&format!("{project}.{label}")).map_err(|_| {
            format!(
                "This agent's project and label ({project}.{label}) are too long, or have characters a dashboards label can't hold (64 letters, digits, dots, dashes or underscores)."
            )
        })
    }
}

/// A failed lookup's refusal, with when it is tried again (whole seconds, rounded up).
fn retry_note(why: &str, left: Duration) -> String {
    let secs = left.as_secs() + u64::from(left.subsec_nanos() > 0);
    format!("{why} This server asks rlx again in {secs} s.")
}

/// The row's project id and label, from rlx's listing: the one-shot every-project listing, or
/// (an rlx without it) the project list and each fleet project's listing.
fn lookup(rlx: &std::path::Path, env: &ToolEnv, row: &str) -> Option<(String, String)> {
    let every = ["--json", "fleet", "ls", "--all", "--every-project"];
    if let Some(reply) = fleet::run_read(rlx, env, &every, LIST_LIMIT)
        && reply.ok()
    {
        return find_row(&reply.stdout, row);
    }
    let reply = fleet::run_read(rlx, env, &["--json", "project", "list"], LIST_LIMIT)?;
    if !reply.ok() {
        return None;
    }
    let projects: Vec<Value> = serde_json::from_slice(&reply.stdout).ok()?;
    projects
        .iter()
        .filter(|p| {
            p.get("codename")
                .and_then(Value::as_str)
                .is_some_and(|c| !c.is_empty())
        })
        .filter_map(|p| p.get("id").and_then(Value::as_str))
        .find_map(|id| {
            let args = ["--json", "fleet", "ls", "--all", "--project", id];
            let reply = fleet::run_read(rlx, env, &args, LIST_LIMIT)?;
            if !reply.ok() {
                return None;
            }
            find_row(&reply.stdout, row)
        })
}

/// The row `id` in a listing: one JSON document (`fleet ls --project`), or one per line (the
/// every-project lines). The project id is the row's own `agent.project_id`, else its listing's
/// `project.id`.
pub fn find_row(stdout: &[u8], id: &str) -> Option<(String, String)> {
    let values: Vec<Value> = match serde_json::from_slice::<Value>(stdout) {
        Ok(value) => vec![value],
        Err(_) => stdout
            .split(|b| *b == b'\n')
            .filter_map(|line| serde_json::from_slice(line).ok())
            .collect(),
    };
    values.iter().find_map(|value| search(value, id, None))
}

fn search(value: &Value, id: &str, project: Option<&str>) -> Option<(String, String)> {
    match value {
        Value::Object(map) => {
            let project = map
                .get("project")
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                .or(project);
            if let Some(agent) = map.get("agent").filter(|a| a.get("id") == Some(&id.into())) {
                let label = agent.get("label").and_then(Value::as_str)?;
                let project = agent
                    .get("project_id")
                    .and_then(Value::as_str)
                    .or(project)?;
                return Some((project.to_owned(), label.to_owned()));
            }
            map.values().find_map(|v| search(v, id, project))
        }
        Value::Array(items) => items.iter().find_map(|v| search(v, id, project)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_row_is_found_in_a_project_listing_by_its_own_project_id() {
        let listing = json!({
            "project": { "id": "prj_aaa", "codename": "app" },
            "agents": [
                { "agent": { "id": "agt_1", "project_id": "prj_aaa", "label": "coder-1" } },
                { "agent": { "id": "agt_2", "project_id": "prj_aaa", "label": "coder-2" } }
            ]
        });
        let bytes = serde_json::to_vec(&listing).unwrap();
        assert_eq!(
            find_row(&bytes, "agt_2"),
            Some(("prj_aaa".into(), "coder-2".into()))
        );
        assert_eq!(find_row(&bytes, "agt_9"), None);
    }

    #[test]
    fn a_row_is_found_in_the_every_project_lines_by_its_listings_project_id() {
        let lines = [
            json!({ "kind": "project", "project": { "id": "prj_aaa", "agents": [] } }),
            json!({ "kind": "project", "project": { "id": "prj_bbb", "agents": [
                { "agent": { "id": "agt_7", "label": "helper" } }
            ] } }),
            json!({ "kind": "synced", "projects": 2 }),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n");
        assert_eq!(
            find_row(lines.as_bytes(), "agt_7"),
            Some(("prj_bbb".into(), "helper".into()))
        );
    }

    #[test]
    fn without_the_variable_a_write_is_refused_and_nothing_is_run() {
        let identity = Identity {
            row: None,
            rlx: Box::new(|| panic!("no rlx call without a row id")),
            env: ToolEnv::default(),
            found: Mutex::new(Found::NotYet),
            retry_after: RETRY_AFTER,
        };
        assert_eq!(identity.actor(), Err(NOT_AN_AGENT.into()));
        assert_eq!(identity.actor(), Err(NOT_AN_AGENT.into()));
    }

    fn counting(retry_after: Duration) -> (Identity, std::sync::Arc<AtomicUsize>) {
        let asked = std::sync::Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        let identity = Identity {
            row: Some("agt_1".into()),
            rlx: Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                None
            }),
            env: ToolEnv::default(),
            found: Mutex::new(Found::NotYet),
            retry_after,
        };
        (identity, asked)
    }

    #[test]
    fn without_rlx_a_write_is_refused_and_says_when_it_is_tried_again() {
        let (identity, _) = counting(RETRY_AFTER);
        assert_eq!(
            identity.actor(),
            Err(format!("{NO_RLX} This server asks rlx again in 60 s."))
        );
    }

    #[test]
    fn a_failed_lookup_stands_for_a_minute_then_is_tried_again() {
        let (identity, asked) = counting(RETRY_AFTER);
        for _ in 0..5 {
            let refusal = identity.actor().unwrap_err();
            assert!(refusal.starts_with(NO_RLX), "{refusal}");
            assert!(refusal.contains("asks rlx again in"), "{refusal}");
        }
        assert_eq!(
            asked.load(Ordering::SeqCst),
            1,
            "one lookup for five writes"
        );

        let (identity, asked) = counting(Duration::ZERO);
        for _ in 0..3 {
            identity.actor().unwrap_err();
        }
        assert_eq!(
            asked.load(Ordering::SeqCst),
            3,
            "past the wait, rlx is asked again"
        );
    }

    #[test]
    fn retry_note_rounds_up_to_whole_seconds() {
        assert_eq!(
            retry_note("No.", Duration::from_millis(59_001)),
            "No. This server asks rlx again in 60 s."
        );
        assert_eq!(
            retry_note("No.", Duration::from_secs(12)),
            "No. This server asks rlx again in 12 s."
        );
    }
}
