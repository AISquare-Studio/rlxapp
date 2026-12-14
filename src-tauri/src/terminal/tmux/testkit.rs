//! Test-only: a private, throwaway tmux server (`-L rlxapp-test-<random>`) with dummy
//! processes, never rlx's `asq` socket. The harness, unlike the app, starts and kills its own
//! server. No test reads ~/.rlx.

use crate::terminal::backend::{Sink, Socket, ViewEvent};
use crate::terminal::env::ToolEnv;
use crate::terminal::tmux::TmuxBackend;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

static SERVERS: AtomicU32 = AtomicU32::new(0);

/// The tmux to test with, or `None` (the test is skipped) when there is none. CI sets
/// `RLXAPP_REQUIRE_TMUX=1` on macOS and Linux, where a missing tmux fails instead.
pub fn tmux() -> Option<PathBuf> {
    let found = ToolEnv::current().find("tmux");
    if found.is_none() && std::env::var_os("RLXAPP_REQUIRE_TMUX").is_some() {
        panic!("RLXAPP_REQUIRE_TMUX is set and no tmux was found");
    }
    if found.is_none() {
        eprintln!("skipped: no tmux on this machine");
    }
    found
}

pub struct TestServer {
    pub name: String,
    pub socket: Socket,
    tmux: PathBuf,
    pub dir: PathBuf,
    /// The socket file, removed with the server.
    path: Option<PathBuf>,
}

impl TestServer {
    /// A server whose first window (`agent-a`, 80x24, in session `asq-demo`) runs `script`.
    pub fn start(script: &str) -> Option<Self> {
        let tmux = tmux()?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or_default();
        let name = format!(
            "rlxapp-test-{}-{nanos:x}-{}",
            std::process::id(),
            SERVERS.fetch_add(1, Ordering::Relaxed)
        );
        assert!(name.starts_with("rlxapp-test-") && name != "asq");
        let dir = std::env::temp_dir().join(&name);
        std::fs::create_dir_all(&dir).unwrap();
        let mut server = Self {
            socket: Socket::parse(&name).unwrap(),
            name,
            tmux,
            dir,
            path: None,
        };
        server.tmux_ok(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            "asq-demo",
            "-x",
            "80",
            "-y",
            "24",
            "-n",
            "agent-a",
            script,
        ]);
        let path = server.tmux_ok(&["display-message", "-p", "#{socket_path}"]);
        server.path = Some(PathBuf::from(path.trim()));
        Some(server)
    }

    pub fn command(&self) -> Command {
        let mut command = ToolEnv::current().command(&self.tmux);
        command.args(["-L", &self.name]);
        command
    }

    /// Runs tmux against this server; its stdout.
    pub fn tmux_ok(&self, args: &[&str]) -> String {
        let out = self.command().args(args).output().expect("tmux runs");
        assert!(
            out.status.success(),
            "tmux {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// A new window (an agent) running `script`; its pane id.
    pub fn window(&self, session: &str, name: &str, script: &str) -> String {
        self.tmux_ok(&[
            "new-window",
            "-d",
            "-t",
            session,
            "-n",
            name,
            "-P",
            "-F",
            "#{pane_id}",
            script,
        ])
        .trim()
        .to_owned()
    }

    /// The first pane's id.
    pub fn first_pane(&self) -> String {
        self.tmux_ok(&["list-panes", "-t", "asq-demo:agent-a", "-F", "#{pane_id}"])
            .trim()
            .to_owned()
    }

    /// The server answers.
    pub fn alive(&self) -> bool {
        self.command()
            .args(["-N", "list-sessions"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// Clients attached, by pid.
    pub fn clients(&self) -> Vec<String> {
        let out = self
            .command()
            .args(["-N", "list-clients", "-F", "#{client_pid}"])
            .output()
            .expect("tmux runs");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::to_owned)
            .collect()
    }

    /// `pane_id → (dead, pid)` for every pane.
    pub fn panes(&self) -> Vec<(String, bool, String)> {
        self.tmux_ok(&[
            "list-panes",
            "-a",
            "-F",
            "#{pane_id} #{pane_dead} #{pane_pid}",
        ])
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(' ').collect();
            (f.len() == 3).then(|| (f[0].to_owned(), f[1] == "1", f[2].to_owned()))
        })
        .collect()
    }

    pub fn backend(&self) -> TmuxBackend {
        TmuxBackend::new(ToolEnv::current(), vec![self.socket.clone()])
    }

    pub fn file(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        // The private server only (its name was checked at start).
        let _ = self.command().arg("kill-server").output();
        if let Some(path) = &self.path
            && path
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("rlxapp-test-"))
        {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A sink that records events, and the receiver to read them from.
pub fn recorder() -> (Sink, Receiver<ViewEvent>) {
    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    let sink: Sink = Arc::new(move |event| {
        let _ = tx.lock().unwrap().send(event);
    });
    (sink, rx)
}

/// What a view has shown so far: its last screen, and the output after it.
#[derive(Debug, Default)]
pub struct Shown {
    pub screens: Vec<(u16, u16, String)>,
    pub output: String,
    pub ended: Option<String>,
}

impl Shown {
    /// Takes events until `done` says so, or panics after `limit`.
    pub fn until(
        &mut self,
        rx: &Receiver<ViewEvent>,
        limit: Duration,
        done: impl Fn(&Self) -> bool,
    ) {
        let start = Instant::now();
        while !done(self) {
            let left = limit.saturating_sub(start.elapsed());
            assert!(!left.is_zero(), "timed out; shown so far: {self:#?}");
            if let Ok(event) = rx.recv_timeout(left.min(Duration::from_millis(50))) {
                match event {
                    ViewEvent::Screen { cols, rows, data } => {
                        self.screens.push((cols, rows, data));
                        self.output.clear();
                    }
                    ViewEvent::Output { data } => self.output.push_str(&data),
                    ViewEvent::Ended { reason } => self.ended = Some(reason),
                }
            }
        }
    }
}

/// Polls `check` until it holds, or panics after `limit`.
pub fn eventually(limit: Duration, what: &str, check: impl Fn() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed() < limit, "timed out waiting for: {what}");
        std::thread::sleep(Duration::from_millis(25));
    }
}
