//! The one place a tmux command is built (stability rule 4, docs/architecture.md "Terminals"),
//! and the one list of rlxd methods the app may call (the rlxd part's rule 1).
//!
//! Every command rlx.app sends to tmux is a [`Cmd`], whether it goes down a control client's
//! pipe as a line or to a one-shot `tmux` process as argv. [`Cmd::new`] refuses any name off
//! [`ALLOWED`], and [`Cmd::check`] refuses the arguments that would make an allowed command
//! harmful (a pane turned `off`, someone else's paste buffer). Nothing on the list starts a
//! server or ends a process: agent lifecycle goes through `rlx fleet …` only.
//!
//! rlxd is the same: every request on an rlxd connection is a [`Method`], and [`Method::new`]
//! refuses any name off [`RLXD_METHODS`]: reads, typing and the explicit resize, never
//! `pty.spawn` or `pty.kill` (agent lifecycle is `rlx fleet …`'s), never rlxd's own start or
//! stop. [`Method::check`] refuses a `hello` as any role but `tui`.
//!
//! The tests at the bottom fail when a destructive command or method is added to a list, when
//! a product source names one as a string, or when product code would run an rlxd binary.

use std::fmt;

/// Every tmux command rlx.app may send, and why. Reviewed: adding one fails
/// `the_allowlist_is_exactly_the_reviewed_one` until that test is updated with it.
pub const ALLOWED: &[&str] = &[
    // The control client (tmux::control): `-C attach-session -E -f ignore-size,…`.
    "attach-session",
    // Is a fleet running, and what does it hold?
    "list-sessions",
    "list-panes",
    // A pane's current screen and history, to seed a view.
    "capture-pane",
    // Typing: key names, and text as `-H` bytes.
    "send-keys",
    // A paste: staged in a buffer of the app's own name, pasted with -p (bracketed when the
    // pane asked for it) and -d, or deleted when it could not be pasted.
    "set-buffer",
    "paste-buffer",
    "delete-buffer",
    // This client's own output: `no-output` off, and a pane paused or continued for it.
    "refresh-client",
    // The agent's window sized to the view: an explicit user action only (rule 3).
    "resize-window",
];

/// Commands that end a process, start one, change what other clients see, or run arbitrary
/// commands. None may ever be on [`ALLOWED`]. Spelt in pieces so a source scan for them finds
/// only real uses.
pub const FORBIDDEN: &[&str] = &[
    concat!("kill", "-server"),
    concat!("kill", "-session"),
    concat!("kill", "-window"),
    concat!("kill", "-pane"),
    concat!("respawn", "-pane"),
    concat!("respawn", "-window"),
    concat!("start", "-server"),
    concat!("new", "-session"),
    concat!("new", "-window"),
    concat!("split", "-window"),
    concat!("run", "-shell"),
    concat!("if", "-shell"),
    concat!("source", "-file"),
    concat!("pipe", "-pane"),
    concat!("detach", "-client"),
    concat!("suspend", "-client"),
    concat!("lock", "-server"),
    concat!("lock", "-session"),
    concat!("lock", "-client"),
    concat!("unlink", "-window"),
    concat!("break", "-pane"),
    concat!("join", "-pane"),
    concat!("move", "-pane"),
    concat!("move", "-window"),
    concat!("swap", "-pane"),
    concat!("swap", "-window"),
    concat!("link", "-window"),
    concat!("select", "-window"),
    concat!("select", "-pane"),
    concat!("switch", "-client"),
    concat!("clear", "-history"),
    concat!("set", "-option"),
    concat!("set", "-hook"),
    concat!("set", "-environment"),
    concat!("rename", "-session"),
    concat!("rename", "-window"),
    concat!("server", "-access"),
    concat!("display", "-popup"),
    concat!("command", "-prompt"),
    // Layout, the current window and the window's options: rlx's TUI and the agents' own
    // clients would see them change (and resize-pane could shrink an agent's pane).
    concat!("resize", "-pane"),
    concat!("select", "-layout"),
    concat!("next", "-layout"),
    concat!("previous", "-layout"),
    concat!("rotate", "-window"),
    concat!("next", "-window"),
    concat!("previous", "-window"),
    concat!("last", "-window"),
    concat!("last", "-pane"),
    concat!("set", "-window-option"),
    concat!("send", "-prefix"),
    concat!("copy", "-mode"),
];

/// Every rlxd method rlx.app may call, and why. Reviewed: adding one fails
/// `the_rlxd_allowlist_is_exactly_the_reviewed_one` until that test is updated with it.
pub const RLXD_METHODS: &[&str] = &[
    // The handshake, the first frame of every connection: role tui only (Method::check).
    "hello",
    // Is rlxd there, and which version (RlxdBackend::status).
    "status",
    // The PTYs, to size the rlxd agents' rows and drop the gone ones.
    "pty.list",
    // A view's screen with its history: on open, after a lag, after the explicit resize, and
    // once after a size change's snapshots (anyone's resize) stop: the refetch.
    "pty.screen",
    // A view's stream: the snapshot, then pty.output and pty.exited (read_only false, so the
    // same role may type; no connection of the app's ever subscribes as app).
    "pty.subscribe",
    // Typing: text, tmux key names, a paste as a paste.
    "pty.write",
    // The agent's PTY sized to the view: the explicit ⋯ action only.
    "pty.resize",
];

/// rlxd methods that start or end a process, stop rlxd, run Claude Code, change settings,
/// pair a gate or stream every event. None may ever be on [`RLXD_METHODS`]. Spelt in pieces so
/// a source scan for them finds only real uses.
pub const RLXD_FORBIDDEN: &[&str] = &[
    concat!("pty", ".spawn"),
    concat!("pty", ".kill"),
    concat!("st", "op"),
    concat!("events", ".subscribe"),
    concat!("run", ".start"),
    concat!("run", ".cancel"),
    concat!("run", ".resume"),
    concat!("run", ".decide"),
    concat!("job", ".put"),
    concat!("job", ".delete"),
    concat!("job", ".run_now"),
    concat!("env", ".set"),
    concat!("settings", ".set"),
    concat!("settings", ".delete"),
    concat!("space", ".ensure"),
    concat!("space", ".erase"),
    concat!("connectors", ".call"),
    concat!("connectors", ".login"),
    concat!("gate", ".pair"),
    concat!("gate", ".pair_answer"),
    concat!("gate", ".unpair"),
];

/// The prefix of every paste buffer the app makes; it touches no other buffer.
pub const PASTE_PREFIX: &str = "rlxapp-paste-";

/// Why tmux was not asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refused(pub String);

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "refused: {}", self.0)
    }
}

impl std::error::Error for Refused {}

/// One tmux command and its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    name: &'static str,
    args: Vec<String>,
}

impl Cmd {
    /// A command off [`ALLOWED`]; anything else is refused.
    pub fn new(name: &str) -> Result<Self, Refused> {
        match ALLOWED.iter().find(|allowed| **allowed == name) {
            Some(allowed) => Ok(Self {
                name: allowed,
                args: Vec::new(),
            }),
            None => Err(Refused(format!("{name} is not on the tmux allowlist"))),
        }
    }

    pub fn arg(mut self, arg: impl Into<String>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn arguments(&self) -> &[String] {
        &self.args
    }

    /// The value after `flag`, if the command has it.
    fn value_of(&self, flag: &str) -> Option<&str> {
        let at = self.args.iter().position(|a| a == flag)?;
        self.args.get(at + 1).map(String::as_str)
    }

    /// Refuses the arguments that would make an allowed command harmful.
    pub fn check(&self) -> Result<(), Refused> {
        let refuse = |why: &str| Err(Refused(format!("{}: {why}", self.name)));
        match self.name {
            "attach-session" => {
                // Out of window sizing, so no agent's window changes size (rule 3), and no
                // update-environment, so no session's environment changes.
                let flags = self.value_of("-f").unwrap_or_default();
                if !flags.split(',').any(|f| f == "ignore-size") {
                    return refuse("a client must attach with ignore-size");
                }
                if !self.args.iter().any(|a| a == "-E") {
                    return refuse("a client must attach with -E");
                }
                if self.args.iter().any(|a| a == "-d" || a == "-x") {
                    return refuse("never detach other clients");
                }
            }
            "refresh-client" => {
                // `off` freezes a pane while every client attached is a control client that
                // turned it off; only pause and continue (this client's own output) are sent.
                for (i, arg) in self.args.iter().enumerate() {
                    let value = |flag: &str| {
                        (arg == flag)
                            .then(|| self.args.get(i + 1))
                            .flatten()
                            .map(String::as_str)
                    };
                    if let Some(sub) = value("-A") {
                        let (pane, state) = sub.split_once(':').unwrap_or((sub, ""));
                        if !is_pane_id(pane) || !matches!(state, "pause" | "continue") {
                            return refuse("a pane is only paused or continued");
                        }
                    }
                    if let Some(flags) = value("-f")
                        && !matches!(flags, "!no-output" | "no-output")
                    {
                        return refuse("only no-output is changed");
                    }
                    if matches!(arg.as_str(), "-C" | "-S" | "-l" | "-B" | "-c" | "-L" | "-R")
                        || arg.starts_with("-U")
                        || arg.starts_with("-D")
                    {
                        return refuse("a client's size and subscriptions are left alone");
                    }
                }
            }
            "send-keys" => {
                // -R resets the pane's terminal, -X runs copy-mode commands, -N repeats.
                for arg in &self.args {
                    if arg.starts_with('-') && !matches!(arg.as_str(), "-t" | "-H" | "-l") {
                        return refuse("only -t, -H and -l");
                    }
                }
            }
            "set-buffer" | "paste-buffer" | "delete-buffer" => {
                if !self
                    .value_of("-b")
                    .is_some_and(|b| b.starts_with(PASTE_PREFIX))
                {
                    return refuse("only the app's own paste buffers");
                }
                if self.name == "paste-buffer" && !self.args.iter().any(|a| a == "-p") {
                    return refuse("a paste goes as a paste (-p)");
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// The command as one line of tmux's command language, for a control client's pipe.
    pub fn to_line(&self) -> Result<String, Refused> {
        self.check()?;
        let mut line = String::from(self.name);
        for arg in &self.args {
            line.push(' ');
            line.push_str(&quote(arg)?);
        }
        Ok(line)
    }

    /// The command as argv for a one-shot `tmux` process. tmux ends a command at any argument
    /// whose LAST character is `;` (even after `--`), so such an argument is refused.
    pub fn to_argv(&self) -> Result<Vec<String>, Refused> {
        self.check()?;
        if let Some(bad) = self.args.iter().find(|a| a.ends_with(';')) {
            return Err(Refused(format!("{bad:?} would end the command")));
        }
        let mut argv = vec![self.name.to_owned()];
        argv.extend(self.args.iter().cloned());
        Ok(argv)
    }
}

/// One rlxd method off [`RLXD_METHODS`]: the only thing an rlxd connection sends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Method(&'static str);

impl Method {
    /// A method off [`RLXD_METHODS`]; anything else is refused.
    pub fn new(name: &str) -> Result<Self, Refused> {
        match RLXD_METHODS.iter().find(|allowed| **allowed == name) {
            Some(allowed) => Ok(Self(allowed)),
            None => Err(Refused(format!("{name} is not on the rlxd allowlist"))),
        }
    }

    pub fn name(self) -> &'static str {
        self.0
    }

    /// Refuses the params that would make an allowed method more than the app may do: a
    /// `hello` as any role but `tui` (role `app` is read-only on PTYs, and the gate is a
    /// separate connection, never this one's) or carrying a gate credential.
    pub fn check(self, params: &serde_json::Map<String, serde_json::Value>) -> Result<(), Refused> {
        if self.0 == "hello" {
            if params.get("role").and_then(|r| r.as_str()) != Some("tui") {
                return Err(Refused("hello: only as role tui".into()));
            }
            if params.contains_key("gate_credential") {
                return Err(Refused("hello: never with a gate credential".into()));
            }
        }
        Ok(())
    }
}

/// `%` and digits: a pane id.
pub fn is_pane_id(value: &str) -> bool {
    value
        .strip_prefix('%')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A token tmux's parser reads as itself. `%` only as a whole pane id: `%1:pause` unquoted
/// is a parse error, and a token starting with `%` is otherwise a directive.
fn is_plain(arg: &str) -> bool {
    is_pane_id(arg)
        || (!arg.is_empty()
            && !arg.starts_with('%')
            && arg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"@=:._,/+-".contains(&b)))
}

/// `arg` as ONE token of tmux's command language, whatever it holds: a plain token as it is,
/// anything else double-quoted, with `\`, `"` and `$` escaped and every `~` and control
/// character as an octal escape (a `~` opening a quoted string is a home directory to tmux,
/// and a newline would end the line). A NUL cannot be carried.
pub fn quote(arg: &str) -> Result<String, Refused> {
    if is_plain(arg) {
        return Ok(arg.to_owned());
    }
    if arg.contains('\0') {
        return Err(Refused("a NUL cannot go to tmux".into()));
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for ch in arg.chars() {
        match ch {
            '\\' | '"' | '$' => {
                out.push('\\');
                out.push(ch);
            }
            '~' => out.push_str("\\176"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                out.push_str(&format!("\\{:03o}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_allowlist_is_exactly_the_reviewed_one() {
        // A command added to ALLOWED must be added here too, by someone who read rule 4.
        assert_eq!(
            ALLOWED,
            [
                "attach-session",
                "list-sessions",
                "list-panes",
                "capture-pane",
                "send-keys",
                "set-buffer",
                "paste-buffer",
                "delete-buffer",
                "refresh-client",
                "resize-window",
            ]
        );
    }

    #[test]
    fn the_allowlist_holds_no_destructive_command() {
        for name in ALLOWED {
            assert!(
                !FORBIDDEN.contains(name),
                "{name} is destructive and must not be on the tmux allowlist"
            );
            assert!(!name.starts_with("kill"), "{name} ends a process");
            assert!(!name.starts_with("respawn"), "{name} ends a process");
        }
    }

    #[test]
    fn the_rlxd_allowlist_is_exactly_the_reviewed_one() {
        // A method added to RLXD_METHODS must be added here too, by someone who read rule 1:
        // never pty.spawn, never pty.kill, never rlxd's start or stop.
        assert_eq!(
            RLXD_METHODS,
            [
                "hello",
                "status",
                "pty.list",
                "pty.screen",
                "pty.subscribe",
                "pty.write",
                "pty.resize",
            ]
        );
    }

    #[test]
    fn the_rlxd_allowlist_holds_no_lifecycle_method() {
        for name in RLXD_METHODS {
            assert!(
                !RLXD_FORBIDDEN.contains(name),
                "{name} must not be on the rlxd allowlist"
            );
            assert!(
                !name.ends_with(".kill") && !name.ends_with(".spawn"),
                "{name}"
            );
        }
        for name in RLXD_FORBIDDEN {
            assert!(Method::new(name).is_err(), "{name} was not refused");
        }
        assert_eq!(Method::new("pty.list").unwrap().name(), "pty.list");
    }

    #[test]
    fn the_rlxd_allowlist_test_fails_when_a_lifecycle_method_is_added() {
        // What the two tests above would see with pty.kill or pty.spawn added.
        for added in [concat!("pty", ".kill"), concat!("pty", ".spawn")] {
            let mut list = RLXD_METHODS.to_vec();
            list.push(added);
            assert_ne!(list, RLXD_METHODS, "the exact-list test fails");
            assert!(
                list.iter().any(|m| RLXD_FORBIDDEN.contains(m)),
                "the no-lifecycle test fails"
            );
        }
    }

    #[test]
    fn hello_is_only_ever_as_role_tui() {
        let hello = Method::new("hello").unwrap();
        let params = |role: &str| {
            serde_json::json!({"token": "t", "role": role, "client": "rlx.app"})
                .as_object()
                .unwrap()
                .clone()
        };
        assert!(hello.check(&params("tui")).is_ok());
        for role in ["app", "cli", "remote", ""] {
            assert!(hello.check(&params(role)).is_err(), "{role}");
        }
        let mut gated = params("tui");
        gated.insert("gate_credential".into(), "x".into());
        assert!(hello.check(&gated).is_err());
    }

    #[test]
    fn a_command_off_the_allowlist_is_refused() {
        for name in FORBIDDEN {
            assert!(Cmd::new(name).is_err(), "{name} was not refused");
        }
        assert!(Cmd::new("list-panes").is_ok());
    }

    #[test]
    fn a_pane_is_never_turned_off_for_this_client() {
        let pause = Cmd::new("refresh-client").unwrap().args(["-A", "%3:pause"]);
        assert!(pause.check().is_ok());
        let resume = Cmd::new("refresh-client")
            .unwrap()
            .args(["-A", "%3:continue"]);
        assert!(resume.check().is_ok());
        let off = Cmd::new("refresh-client").unwrap().args(["-A", "%3:off"]);
        assert!(off.check().is_err());
        let sized = Cmd::new("refresh-client").unwrap().args(["-C", "80x24"]);
        assert!(sized.check().is_err());
        let flags = Cmd::new("refresh-client")
            .unwrap()
            .args(["-f", "!no-output"]);
        assert!(flags.check().is_ok());
        let other = Cmd::new("refresh-client")
            .unwrap()
            .args(["-f", "read-only"]);
        assert!(other.check().is_err());
    }

    #[test]
    fn a_client_attaches_out_of_window_sizing_and_environment() {
        let good = Cmd::new("attach-session").unwrap().args([
            "-E",
            "-t",
            "$1",
            "-f",
            "ignore-size,no-output",
        ]);
        assert!(good.check().is_ok());
        let sized = Cmd::new("attach-session")
            .unwrap()
            .args(["-E", "-t", "$1", "-f", "no-output"]);
        assert!(sized.check().is_err());
        let env = Cmd::new("attach-session")
            .unwrap()
            .args(["-t", "$1", "-f", "ignore-size"]);
        assert!(env.check().is_err());
        let detach =
            Cmd::new("attach-session")
                .unwrap()
                .args(["-E", "-d", "-t", "$1", "-f", "ignore-size"]);
        assert!(detach.check().is_err());
    }

    #[test]
    fn keys_cannot_reset_a_pane_or_drive_copy_mode() {
        let ok = Cmd::new("send-keys")
            .unwrap()
            .args(["-t", "%1", "-H", "68"]);
        assert!(ok.check().is_ok());
        for flag in ["-R", "-X", "-N"] {
            let bad = Cmd::new("send-keys").unwrap().args(["-t", "%1", flag, "x"]);
            assert!(bad.check().is_err(), "{flag}");
        }
    }

    #[test]
    fn buffers_are_only_the_apps_own() {
        let mine = Cmd::new("paste-buffer").unwrap().args([
            "-p",
            "-d",
            "-b",
            "rlxapp-paste-1-2",
            "-t",
            "%1",
        ]);
        assert!(mine.check().is_ok());
        let theirs = Cmd::new("delete-buffer")
            .unwrap()
            .args(["-b", "asq-paste-1"]);
        assert!(theirs.check().is_err());
        let unbracketed =
            Cmd::new("paste-buffer")
                .unwrap()
                .args(["-b", "rlxapp-paste-1", "-t", "%1"]);
        assert!(unbracketed.check().is_err());
    }

    #[test]
    fn quoting_makes_one_token_of_anything() {
        assert_eq!(quote("%12").unwrap(), "%12");
        assert_eq!(quote("list-panes").unwrap(), "list-panes");
        assert_eq!(quote("%1:pause").unwrap(), "\"%1:pause\"");
        assert_eq!(quote("a b").unwrap(), "\"a b\"");
        assert_eq!(quote("x;").unwrap(), "\"x;\"");
        assert_eq!(
            quote("$HOME ~/x \"q\" \\").unwrap(),
            "\"\\$HOME \\176/x \\\"q\\\" \\\\\""
        );
        assert_eq!(quote("a\nb\x1b").unwrap(), "\"a\\012b\\033\"");
        assert_eq!(quote("").unwrap(), "\"\"");
        assert_eq!(quote("漢字").unwrap(), "\"漢字\"");
        assert!(quote("a\0b").is_err());
    }

    #[test]
    fn argv_refuses_an_argument_that_ends_the_command() {
        let bad = Cmd::new("list-panes").unwrap().args(["-t", "x;"]);
        assert!(bad.to_argv().is_err());
        let good = Cmd::new("list-panes")
            .unwrap()
            .args(["-a", "-F", "#{pane_id}"]);
        assert_eq!(
            good.to_argv().unwrap(),
            ["list-panes", "-a", "-F", "#{pane_id}"]
        );
    }

    /// Product sources that name a forbidden command as a string literal. The allowlist
    /// itself (which spells them in pieces) and test-only files are left out.
    pub(crate) fn destructive_literals(path: &str, source: &str) -> Vec<String> {
        let mut found = Vec::new();
        for name in FORBIDDEN.iter().chain(RLXD_FORBIDDEN) {
            if source.contains(&format!("\"{name}\"")) || source.contains(&format!("\"{name} ")) {
                found.push(format!("{path} names {name}"));
            }
        }
        found
    }

    #[test]
    fn the_source_scan_catches_a_destructive_command() {
        // The scan below must be able to fail: a source that sends one is flagged.
        let planted = format!("Cmd::new(\"{}\")", FORBIDDEN[0]);
        assert_eq!(destructive_literals("planted.rs", &planted).len(), 1);
        for method in [concat!("pty", ".kill"), concat!("pty", ".spawn")] {
            let planted = format!("Method::new(\"{method}\")");
            assert_eq!(destructive_literals("planted.rs", &planted).len(), 1);
        }
        assert!(destructive_literals("clean.rs", "Method::new(\"pty.write\")").is_empty());
        assert!(destructive_literals("clean.rs", "Cmd::new(\"list-panes\")").is_empty());
    }

    /// rlx CLI verbs that share a word with an rlxd method, each in the one file that sends it:
    /// the fleet shell's Stop is `rlx --json fleet stop` (src/rlx/actions.rs), sent to rlx through
    /// fleet::run, never to rlxd, whose `stop` method (it stops rlxd) is what the scan keeps out.
    /// The file must not use the rlxd module, so the word can't reach rlxd from there.
    const RLX_CLI_VERBS: &[(&str, &str)] = &[("rlx/actions.rs", concat!("st", "op"))];

    #[test]
    fn no_product_source_names_a_destructive_tmux_command() {
        let root = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
        let mut offenders = Vec::new();
        let mut dirs = vec![root.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(&dir).expect("src dir").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    dirs.push(path);
                    continue;
                }
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                let test_only = name == "tests.rs" || name == "testkit.rs";
                if !name.ends_with(".rs") || name == "allowlist.rs" || test_only {
                    continue;
                }
                let text = std::fs::read_to_string(&path).expect("readable");
                let rel = path
                    .strip_prefix(root)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                let verbs: Vec<&str> = RLX_CLI_VERBS
                    .iter()
                    .filter(|(file, _)| *file == rel)
                    .map(|(_, verb)| *verb)
                    .collect();
                if !verbs.is_empty() {
                    assert!(
                        !text.contains("rlxd::") && !text.contains("RlxdBackend"),
                        "{rel} sends rlx CLI verbs, so it must not use the rlxd module"
                    );
                }
                offenders.extend(
                    destructive_literals(&path.display().to_string(), &text)
                        .into_iter()
                        .filter(|o| !verbs.iter().any(|v| o.ends_with(&format!(" names {v}")))),
                );
            }
        }
        assert_eq!(offenders, Vec::<String>::new());
    }

    /// The listed-target gate (which panes and PTYs the webview may open, type into or size)
    /// has one writer in the app: the fleet read (`Shell::remember` → `Terminals::set_listed`).
    /// No command the webview can call sets it any other way, as the old `terminal_agents` did.
    #[test]
    fn the_listed_target_gate_has_one_writer_the_fleet_read() {
        let sources = product_sources();
        let callers: Vec<(&str, usize)> = sources
            .iter()
            .map(|(rel, text)| {
                let calls =
                    text.matches("set_listed(").count() - text.matches("fn set_listed(").count();
                (rel.as_str(), calls)
            })
            .filter(|(_, calls)| *calls > 0)
            .collect();
        assert_eq!(callers, [("rlx/mod.rs", 1)]);
        let (_, terminal) = sources
            .iter()
            .find(|(rel, _)| rel == "terminal/mod.rs")
            .expect("terminal/mod.rs");
        // The set itself: read through its accessor, written only in set_listed.
        assert_eq!(terminal.matches("self.listed.lock()").count(), 1);
        let uses = terminal.matches("self.listed()").count();
        let reads = terminal.matches("self.listed().contains(").count();
        let write = terminal
            .matches("*self.listed() = targets.into_iter().collect()")
            .count();
        assert_eq!((write, uses - reads), (1, 1), "a write outside set_listed");
        assert!(
            terminal.contains(
                "fn set_listed(&self, targets: impl IntoIterator<Item = Target>) {\n        *self.listed() = targets.into_iter().collect();"
            ),
            "set_listed is the one write"
        );
        // And the old agent list (by codename) is the tests' only, with no command.
        assert!(
            !sources
                .iter()
                .any(|(_, text)| text.contains("terminal_agents"))
        );
    }

    /// Product sources (test files and `#[cfg(test)]` modules left out), with their paths
    /// relative to src/.
    fn product_sources() -> Vec<(String, String)> {
        let root = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
        let mut found = Vec::new();
        let mut dirs = vec![root.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(&dir).expect("src dir").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    dirs.push(path);
                    continue;
                }
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if !name.ends_with(".rs") || name == "tests.rs" || name == "testkit.rs" {
                    continue;
                }
                let text = std::fs::read_to_string(&path)
                    .expect("readable")
                    .replace("\r\n", "\n");
                let product = text
                    .split("#[cfg(test)]\nmod tests")
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                let relative = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                found.push((relative, product));
            }
        }
        found.sort();
        found
    }

    /// Everything the scans above check rests on every tmux process being started in one of
    /// two files, with argv from a [`Cmd`]. A tmux spawned anywhere else (with an alias such
    /// as `killp`, which the literal scan can't see) fails here first.
    #[test]
    fn only_the_reviewed_files_start_processes_and_only_two_start_tmux() {
        let sources = product_sources();
        let starting = |needle: &str| -> Vec<String> {
            sources
                .iter()
                .filter(|(_, text)| text.contains(needle))
                .map(|(path, _)| path.clone())
                .collect()
        };
        // std's Command is built in one place, ToolEnv (which also runs the login shell).
        assert_eq!(starting("Command::new("), ["terminal/env.rs"]);
        // ToolEnv::command: rlx's listings, and tmux.
        assert_eq!(
            starting(".command("),
            [
                "terminal/fleet.rs",
                "terminal/tmux/control.rs",
                "terminal/tmux/mod.rs"
            ]
        );
        // tmux is found in one place, and only the backend holds it.
        assert_eq!(starting("find(\"tmux\")"), ["terminal/tmux/mod.rs"]);
        // rlxd is never run: it is reached at its socket (or pipe) only. No product source looks
        // for an rlxd binary or names a subcommand that starts or stops it (`rlxd serve`,
        // `rlxd here --start`, `rlxd stop`); only the rlxd tests' harness runs one.
        assert_eq!(starting("find(\"rlxd"), Vec::<String>::new());
        for (path, text) in &sources {
            for start in ["\"serve\"", "\"--start\"", "\"--detach\"", "\"here\""] {
                assert!(!text.contains(start), "{path} names {start}");
            }
            if path.starts_with("terminal/rlxd/") {
                assert!(
                    !text.contains(".command(") && !text.contains("Command::new("),
                    "{path} starts a process"
                );
            }
        }
        for (path, text) in &sources {
            if path.starts_with("terminal/tmux/") {
                assert!(
                    !text.contains("Command::new("),
                    "{path} builds a command outside ToolEnv"
                );
            }
        }
    }
}
