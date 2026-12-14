//! Test-only: a PRIVATE rlxd on a throwaway home (`RLX_HOME=<temp dir>`), never the real home
//! or its rlxd. The harness, unlike the app, starts and stops its own rlxd, and makes the
//! dummy PTYs the tests show through its own `cli` connection (rlxd-client's), never through
//! the app's code. No test reads ~/.rlx.
//!
//! The rlxd binary is named by `RLXAPP_TEST_RLXD` (built from rlx at ci.yml's `RLXD_REV`, the
//! rev Cargo.lock pins rlxd-client to: CI builds it, .github/workflows/ci.yml). Without it the
//! rlxd tests are skipped, unless `RLXAPP_REQUIRE_RLXD` is set, as it is in CI's macOS and
//! Linux jobs: then they fail.

use crate::terminal::backend::{PtyId, PtyTarget};
use crate::terminal::rlxd::RlxdBackend;
use rlxd_client::proto::{HelloParams, Outcome, Params, PtyInfo, PtyScreen, Role};
use rlxd_client::{Connection, Home};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

/// The variable naming the rlxd binary to test with.
pub const RLXD_VAR: &str = "RLXAPP_TEST_RLXD";
/// Set in CI where rlxd is built: a missing binary fails instead of skipping.
pub const REQUIRE_VAR: &str = "RLXAPP_REQUIRE_RLXD";

static HOMES: AtomicU32 = AtomicU32::new(0);
static REPLAYS: AtomicU32 = AtomicU32::new(0);

/// The rlxd to test with, or `None` (the test is skipped).
pub fn rlxd() -> Option<PathBuf> {
    let found = std::env::var_os(RLXD_VAR)
        .map(PathBuf::from)
        .filter(|p| p.is_file());
    if found.is_none() && std::env::var_os(REQUIRE_VAR).is_some() {
        panic!("{REQUIRE_VAR} is set and {RLXD_VAR} names no rlxd binary");
    }
    if found.is_none() {
        eprintln!("skipped: {RLXD_VAR} names no rlxd binary");
    }
    found
}

/// A fresh, empty temp folder for a home (not started), under the system's temp dir.
pub fn temp_home(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or_default();
    let dir = std::env::temp_dir().join(format!(
        "rlxapp-rlxd-{tag}-{}-{nanos:x}-{}",
        std::process::id(),
        HOMES.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let dir = std::fs::canonicalize(&dir).unwrap();
    assert!(
        dir.starts_with(std::fs::canonicalize(std::env::temp_dir()).unwrap()),
        "a test home is a temp folder, never the real one"
    );
    dir
}

/// A private rlxd serving a temp home.
pub struct TestRlxd {
    pub home: PathBuf,
    rlxd: PathBuf,
}

impl TestRlxd {
    /// Starts an rlxd on a fresh temp home, or `None` with no binary to test.
    pub fn start() -> Option<Self> {
        let rlxd = rlxd()?;
        let me = Self {
            home: temp_home("home"),
            rlxd,
        };
        let out = me
            .command()
            .args(["serve", "--detach"])
            .output()
            .expect("rlxd runs");
        assert!(
            out.status.success(),
            "rlxd serve: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Some(me)
    }

    /// rlxd with this home and nothing of the real one: no rlx brain and no Claude Code are
    /// found (both named as paths that don't exist), and no other home variable.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.rlxd);
        command
            .env("RLX_HOME", &self.home)
            .env_remove("AISQUARE_HOME")
            .env("RLXD_RLX_BIN", self.home.join("no-rlx"))
            .env("RLXD_CLAUDE_BIN", self.home.join("no-claude"));
        command
    }

    /// A backend over this home, as the app makes one.
    pub fn backend(&self) -> RlxdBackend {
        RlxdBackend::new(Some(self.home.clone()))
    }

    /// The harness's own connection, as role cli.
    pub fn cli(&self) -> Connection {
        let home = Home::at(&self.home);
        let token = std::fs::read_to_string(home.token()).unwrap();
        let mut conn = Connection::open(&home).unwrap();
        let hello = HelloParams::new(token.trim(), "rlxapp-tests", "0", Role::Cli).unwrap();
        assert!(conn.hello(&hello).unwrap().is_ok());
        conn
    }

    /// One request on a fresh cli connection; its data.
    pub fn call(&self, method: &str, params: Value) -> Value {
        let params: Params = match params {
            Value::Object(map) => map,
            _ => Params::new(),
        };
        let reply = self.cli().request(method, params).unwrap();
        match reply.envelope.outcome {
            Outcome::Ok { data, .. } => Value::Object(data),
            Outcome::Err { error, .. } => panic!("{method}: {} {}", error.code, error.message),
        }
    }

    /// A dummy PTY running `sh -c script`, 80x24.
    pub fn spawn(&self, script: &str) -> PtyTarget {
        self.spawn_sized(script, 80, 24)
    }

    /// A dummy PTY running `sh -c script`, `cols` x `rows`.
    pub fn spawn_sized(&self, script: &str, cols: u16, rows: u16) -> PtyTarget {
        let data = self.call(
            concat!("pty", ".spawn"),
            json!({"argv": ["sh", "-c", script], "cols": cols, "rows": rows, "label": "rlxapp-test"}),
        );
        PtyTarget {
            pty_id: PtyId::parse(data["pty_id"].as_str().unwrap()).unwrap(),
        }
    }

    /// A fresh terminal of `cols` x `rows` written `bytes`, as a view's xterm.js is written
    /// its Screen and Output: a PTY of this rlxd whose program writes them out raw (`stty
    /// -opost`, so no newline gains a carriage return). rlxd's screen model, which is tmux's,
    /// stands in for xterm.js: [`TestRlxd::screen_with_modes`] then says what that terminal shows
    /// and which modes it is in.
    pub fn replay(&self, bytes: &str, cols: u16, rows: u16) -> PtyTarget {
        let file = self.home.join(format!(
            "replay-{}",
            REPLAYS.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&file, bytes).unwrap();
        let script = format!(
            "stty -opost -echo; cat '{}'; exec sleep 600",
            file.display()
        );
        self.spawn_sized(&script, cols, rows)
    }

    /// Kills `pty`, as `rlx fleet` would: from the test's own cli connection.
    pub fn kill(&self, pty: &PtyTarget) {
        self.call(
            concat!("pty", ".kill"),
            json!({"pty_id": pty.pty_id.as_str()}),
        );
    }

    pub fn list(&self) -> Vec<PtyInfo> {
        serde_json::from_value(self.call("pty.list", json!({}))["ptys"].clone()).unwrap()
    }

    pub fn screen(&self, pty: &PtyTarget) -> PtyScreen {
        serde_json::from_value(self.call("pty.screen", json!({"pty_id": pty.pty_id.as_str()})))
            .unwrap()
    }

    /// `pty`'s screen with the modes and the main screen under an alternate one, as the app
    /// asks for it; each row's trailing spaces kept when `keep`, as the app keeps them.
    ///
    /// Kept, they are tmux's `-N`: a row is printed to the width tmux's grid allocated it,
    /// which grows in steps (a quarter, a half, the whole width) with what was written to it,
    /// not with what shows. So two terminals that show the same rows can print them
    /// differently; without `keep`, two such terminals print the same.
    pub fn screen_with_modes(&self, pty: &PtyTarget, keep: bool) -> PtyScreen {
        let params = json!({
            "pty_id": pty.pty_id.as_str(), "keep_trailing_spaces": keep, "include_modes": true
        });
        serde_json::from_value(self.call("pty.screen", params)).unwrap()
    }

    /// `pty`'s screen with all the history it holds (at most the cap, 50,000 lines): what a
    /// terminal shows and what it scrolled off.
    pub fn screen_with_history(&self, pty: &PtyTarget) -> PtyScreen {
        let params = json!({"pty_id": pty.pty_id.as_str(), "scrollback": 50_000});
        serde_json::from_value(self.call("pty.screen", params)).unwrap()
    }

    /// `status`: rlxd's pid, and the connections open by role (`clients.tui` is the app's).
    pub fn status(&self) -> Value {
        self.call("status", json!({}))
    }

    /// The app's connections open now: status's tui clients.
    pub fn tui_clients(&self) -> u64 {
        self.status()["clients"]["tui"].as_u64().unwrap()
    }

    pub fn pid(&self) -> u64 {
        self.status()["pid"].as_u64().unwrap()
    }

    pub fn file(&self, name: &str) -> PathBuf {
        self.home.join(name)
    }

    pub fn home(&self) -> &Path {
        &self.home
    }
}

impl Drop for TestRlxd {
    fn drop(&mut self) {
        // The private rlxd only (its home is a temp folder, checked at start).
        let _ = self.command().arg("stop").output();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// `pty_id → (pid, exited)` for every PTY, to compare before and after.
pub fn ptys(list: &[PtyInfo]) -> Vec<(String, u32, bool)> {
    let mut rows: Vec<_> = list
        .iter()
        .map(|p| (p.pty_id.clone(), p.pid, p.exited))
        .collect();
    rows.sort();
    rows
}

/// How long the rlxd tests wait for anything.
pub const LIMIT: Duration = Duration::from_secs(10);
