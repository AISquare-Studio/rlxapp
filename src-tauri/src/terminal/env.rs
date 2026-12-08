//! Where `tmux` and `rlx` are, and the environment they run with.
//!
//! An app launched from Finder inherits no shell environment: PATH lacks Homebrew and
//! ~/.local/bin, and RLX_HOME, AISQUARE_HOME and TMUX_TMPDIR are unset. So, once, the user's
//! login shell is asked for its environment (`$SHELL -l -c 'env -0'`, 5 s at most), as editors
//! do. Non-interactive on purpose: an interactive shell reads ~/.zshrc, where "start tmux if
//! not inside it" lines live, and rlx.app must never start a tmux server. Known install
//! places are searched after PATH.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Set while the login shell is asked, so a shell config can tell (and skip anything slow).
pub const RESOLVING_VAR: &str = "RLXAPP_RESOLVING_ENVIRONMENT";

/// The variables taken from the login shell: where things are, and rlx's home.
const KEPT: &[&str] = &[
    "PATH",
    "RLX_HOME",
    "AISQUARE_HOME",
    "TMUX_TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
];

/// Where tmux and rlx are installed when PATH doesn't say.
fn fallback_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        dirs.push(home.join(".local/bin"));
    }
    for dir in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/opt/local/bin",
        "/home/linuxbrew/.linuxbrew/bin",
        "/usr/bin",
        "/bin",
    ] {
        dirs.push(PathBuf::from(dir));
    }
    dirs
}

/// The environment `tmux` and `rlx` run with.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolEnv {
    vars: Vec<(String, OsString)>,
}

impl ToolEnv {
    /// This process's own environment (tests, and a launch from a terminal).
    pub fn current() -> Self {
        Self::from_pairs(std::env::vars_os())
    }

    /// The login shell's environment over this process's, or this process's alone when the
    /// shell can't say in time.
    pub fn resolve() -> Self {
        let mut env = Self::current();
        if cfg!(unix)
            && let Some(shell) = std::env::var_os("SHELL").filter(|s| !s.is_empty())
            && let Some(login) = login_env(Path::new(&shell), Duration::from_secs(5))
        {
            for (key, value) in login.vars {
                env.set(&key, value);
            }
        }
        env
    }

    pub fn from_pairs<I, K, V>(pairs: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<OsStr>,
        V: Into<OsString>,
    {
        let mut env = Self::default();
        for (key, value) in pairs {
            if let Some(key) = key.as_ref().to_str()
                && KEPT.contains(&key)
            {
                env.set(key, value.into());
            }
        }
        env
    }

    fn set(&mut self, key: &str, value: OsString) {
        self.vars.retain(|(k, _)| k != key);
        self.vars.push((key.to_owned(), value));
    }

    /// This environment with `key` set to `value`: rlx's calls get the resolved home so.
    pub fn with(mut self, key: &str, value: OsString) -> Self {
        self.set(key, value);
        self
    }

    pub fn get(&self, key: &str) -> Option<&OsStr> {
        self.vars
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_os_str())
    }

    /// `program` on PATH, else in a known install place.
    pub fn find(&self, program: &str) -> Option<PathBuf> {
        let exe = if cfg!(windows) {
            format!("{program}.exe")
        } else {
            program.to_owned()
        };
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let path_dirs = self
            .get("PATH")
            .map(|p| std::env::split_paths(p).collect::<Vec<_>>())
            .unwrap_or_default();
        path_dirs
            .into_iter()
            .chain(fallback_dirs(home.as_deref()))
            .map(|dir| dir.join(&exe))
            .find(|candidate| candidate.is_file())
    }

    /// A command for `program` with this environment: the kept variables set, and tmux's own
    /// (`TMUX`, `TMUX_PANE`) removed, so a client never thinks it runs inside a pane.
    pub fn command(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        command.env_remove("TMUX").env_remove("TMUX_PANE");
        for (key, value) in &self.vars {
            command.env(key, value);
        }
        command
    }
}

/// `shell -l -c 'env -0'`'s variables, or `None` when it fails or takes longer than `limit`
/// (the shell is then stopped: it is this app's own helper, never a tmux process).
fn login_env(shell: &Path, limit: Duration) -> Option<ToolEnv> {
    let mut child = Command::new(shell)
        .args(["-l", "-c", "/usr/bin/env -0"])
        .env(RESOLVING_VAR, "1")
        .env("TERM", "dumb")
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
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
            Ok(None) if start.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    let out = reader.join().ok()?.ok()?;
    Some(parse_env0(&out))
}

/// `env -0`'s output: `KEY=VALUE` records, each ended by a NUL.
fn parse_env0(out: &[u8]) -> ToolEnv {
    let pairs = out.split(|b| *b == 0).filter_map(|record| {
        let text = std::str::from_utf8(record).ok()?;
        let (key, value) = text.split_once('=')?;
        Some((key.to_owned(), OsString::from(value)))
    });
    ToolEnv::from_pairs(pairs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_kept_variables_are_taken() {
        let env = parse_env0(b"PATH=/a:/b\0SECRET=x\0TMUX=/tmp/t,1,0\0RLX_HOME=/h\0");
        assert_eq!(env.get("PATH"), Some(OsStr::new("/a:/b")));
        assert_eq!(env.get("RLX_HOME"), Some(OsStr::new("/h")));
        assert_eq!(env.get("SECRET"), None);
        assert_eq!(env.get("TMUX"), None);
    }

    #[test]
    fn a_command_never_carries_tmux_s_own_variables() {
        let env = ToolEnv::from_pairs([("PATH", "/x")]);
        let command = env.command(Path::new("tmux"));
        let removed: Vec<_> = command
            .get_envs()
            .filter(|(_, v)| v.is_none())
            .map(|(k, _)| k.to_owned())
            .collect();
        assert!(removed.contains(&OsString::from("TMUX")));
        assert!(removed.contains(&OsString::from("TMUX_PANE")));
    }

    #[cfg(unix)]
    #[test]
    fn programs_are_found_on_path_first() {
        let env = ToolEnv::from_pairs([("PATH", "/bin")]);
        assert_eq!(env.find("sh"), Some(PathBuf::from("/bin/sh")));
        assert_eq!(env.find("rlxapp-no-such-program"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_login_shell_that_hangs_is_given_up_on() {
        // A "shell" that ignores its arguments and sleeps: resolve gives up at the limit.
        let dir = std::env::temp_dir().join(format!("rlxapp-env-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = dir.join("slow-shell");
        std::fs::write(&shell, "#!/bin/sh\nsleep 30\n").unwrap();
        let mut perms = std::fs::metadata(&shell).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&shell, perms).unwrap();
        let start = Instant::now();
        assert_eq!(login_env(&shell, Duration::from_millis(300)), None);
        assert!(start.elapsed() < Duration::from_secs(5));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
