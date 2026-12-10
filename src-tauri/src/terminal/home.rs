//! The rlx home: resolved once, here, as rlx 0.10.2 resolves it (`aisquare.core.paths.home_of`).
//! Every rlx call gets it as `RLX_HOME` ([`super::fleet::Rlx`]), and rlxd is reached at the same
//! home ([`super::rlxd::RlxdBackend`]), so the app, rlx and rlxd never disagree on it.
//!
//! - `RLX_HOME`, then `AISQUARE_HOME`: the first set and not empty, read as `pathlib` reads it
//!   (`.` parts and a trailing separator dropped), a leading `~` being the user's home
//!   directory. An explicit value wins, unless it names `~/.aisquare` itself (by any
//!   spelling: a link to it, a trailing slash, `..`), which counts as the default home.
//! - Otherwise `~/.rlx` if it exists, else `~/.aisquare` if it exists, else `~/.rlx`.
//!
//! The variables are the login shell's ([`super::env::ToolEnv`]): an app launched from Finder
//! has none of its own. The user's home directory is the one rlx sees ([`user_home`]).
//!
//! [`of`] is the one call: the rlxd connection is made at its answer, and every rlx call gets
//! it as `RLX_HOME` ([`super::fleet::run`]).
//!
//! rlx keeps a table of where the home is, which its own rule and rlxd-client's are held to
//! (fixtures/home-rule.json, copied from rlx at the rev rlxd-client is pinned to). This rule is
//! held to it too: every case must resolve to the table's home (the tests).

use super::env::ToolEnv;
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// The variable that names the home, and the one rlx.app sets on every rlx call.
pub const HOME_VAR: &str = "RLX_HOME";
/// The variable that named it before rlx 0.10.2, still honoured after [`HOME_VAR`].
pub const LEGACY_HOME_VAR: &str = "AISQUARE_HOME";
/// The home's folder in the user's home directory.
pub const HOME_NAME: &str = ".rlx";
/// The home's folder before rlx 0.10.2.
pub const OLD_HOME_NAME: &str = ".aisquare";

/// The one home, as `env` (the login shell's environment) names it: [`resolve`] for the user
/// home directory `env` says ([`user_home`]).
pub fn of(env: &ToolEnv) -> Option<PathBuf> {
    resolve(env, user_home(env).as_deref())
}

/// The user's home directory as rlx (Python's `expanduser`) reads it: `HOME` (`USERPROFILE`
/// on Windows) when `env` sets it (tests do), else this process's, which rlx inherits (the
/// tool environment doesn't carry it).
pub fn user_home(env: &ToolEnv) -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env.get(var)
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
}

/// The home `env` names, for the user whose home directory is `user_home`. `None` only when
/// there is no user home directory and no variable names a home.
pub fn resolve(env: &ToolEnv, user_home: Option<&Path>) -> Option<PathBuf> {
    resolve_from(env, user_home, None)
}

/// [`resolve`], a relative home read from `cwd`, as rlx run there reads it (`None`: this
/// process's working directory, where the rlx and rlxd it reaches read it from too).
fn resolve_from(env: &ToolEnv, user_home: Option<&Path>, cwd: Option<&Path>) -> Option<PathBuf> {
    home_of(
        env.get(HOME_VAR),
        env.get(LEGACY_HOME_VAR),
        user_home.filter(|h| !h.as_os_str().is_empty()),
        cwd,
    )
}

/// [`resolve`], given the two variables' values, and the folder a relative one is read from
/// (`None`: this process's working directory).
pub fn home_of(
    rlx_home: Option<&OsStr>,
    legacy_home: Option<&OsStr>,
    user_home: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    let named = [rlx_home, legacy_home]
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .map(|value| as_pathlib_reads(expand_user(Path::new(value), user_home)));
    let Some(base) = user_home else {
        // No home directory: only a named home (with no `~` to expand) can be said.
        return named
            .filter(|n| !starts_with_tilde(n))
            .map(|n| read_from(n, cwd));
    };
    if let Some(named) = named.map(|n| read_from(n, cwd))
        && !names_the_old_default(&named, base)
    {
        return Some(named);
    }
    let new = base.join(HOME_NAME);
    if new.exists() {
        return Some(new);
    }
    let old = base.join(OLD_HOME_NAME);
    if old.exists() {
        return Some(old);
    }
    Some(new)
}

/// `path`, read from `cwd` when it is relative and `cwd` is named.
fn read_from(path: PathBuf, cwd: Option<&Path>) -> PathBuf {
    match cwd {
        Some(cwd) if path.is_relative() => cwd.join(path),
        _ => path,
    }
}

/// `path` as `pathlib.Path` spells it, as rlx and rlxd-client read a home: its parts again,
/// without `.` parts or repeated or trailing separators (`..` is kept). So the app reaches the
/// socket rlxd hashes from the home's spelling while the home isn't there yet. An empty path is
/// `.`.
fn as_pathlib_reads(path: PathBuf) -> PathBuf {
    let parts: PathBuf = path
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .collect();
    if parts.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        parts
    }
}

fn starts_with_tilde(path: &Path) -> bool {
    matches!(path.components().next(), Some(Component::Normal(first)) if first == "~")
}

/// `path` with a leading `~` (alone, or `~/…`) as the user's home directory, as Python's
/// `Path.expanduser` reads it for this user. `~name` and every other path stay as written.
fn expand_user(path: &Path, user_home: Option<&Path>) -> PathBuf {
    let mut components = path.components();
    match (components.next(), user_home) {
        (Some(Component::Normal(first)), Some(home)) if first == "~" => {
            home.join(components.as_path())
        }
        _ => path.to_path_buf(),
    }
}

/// Whether `named` is `base`'s `~/.aisquare`: the same folder, links followed (so a link to
/// it, a trailing slash or a `..` spelling is it, and so is `~/.rlx` once `~/.aisquare` is a
/// link to it); or, when either isn't there, the same path with every link that is there
/// resolved (`os.path.realpath`), spelled alike, as rlxd-client compares them.
fn names_the_old_default(named: &Path, base: &Path) -> bool {
    let old = base.join(OLD_HOME_NAME);
    match (std::fs::metadata(named), std::fs::metadata(&old)) {
        (Ok(one), Ok(other)) => same_file(named, &one, &old, &other),
        _ => realpath(named).as_os_str() == realpath(&old).as_os_str(),
    }
}

#[cfg(unix)]
fn same_file(_: &Path, one: &std::fs::Metadata, _: &Path, other: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (one.dev(), one.ino()) == (other.dev(), other.ino())
}

#[cfg(not(unix))]
fn same_file(a: &Path, _: &std::fs::Metadata, b: &Path, _: &std::fs::Metadata) -> bool {
    // std has no stable file id on Windows: both exist, so both canonicalize.
    matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// Python's `os.path.realpath(path)`, not strict, as POSIX Python 3.13 reads it (rlx's
/// `paths.home_of` compares homes so, and rlxd-client's private `real_path` is the same walk):
/// from the root, or from the working directory for a relative path, each part in turn, a link
/// that is there followed (a link to nothing too: its target is read), `..` the parent of what
/// is resolved so far. A part that is not there or can't be read is taken as written, and so
/// is the link that closes a loop, after which the rest is still read.
#[cfg(unix)]
fn realpath(path: &Path) -> PathBuf {
    use std::collections::HashMap;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};

    /// What is still to be read: a part, or the mark that the link it names is resolved now,
    /// to what is resolved when the mark is reached.
    enum Next {
        Part(Vec<u8>),
        Resolved(Vec<u8>),
    }
    fn parts(text: &[u8]) -> impl Iterator<Item = Next> + '_ {
        text.split(|&b| b == b'/')
            .rev()
            .map(|part| Next::Part(part.to_vec()))
    }
    let at = |bytes: &[u8]| PathBuf::from(OsStr::from_bytes(bytes));
    let text = path.as_os_str().as_bytes();
    let mut resolved = if text.starts_with(b"/") {
        b"/".to_vec()
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.into_os_string().into_vec(),
            Err(_) => return path.to_path_buf(),
        }
    };
    let mut rest: Vec<Next> = parts(text).collect();
    let mut unread = rest.len();
    // Each link met: what it resolves to, or `None` while that is still being read (so a link
    // met again before then closes a loop).
    let mut links: HashMap<Vec<u8>, Option<Vec<u8>>> = HashMap::new();
    while unread > 0 {
        let name = match rest.pop() {
            Some(Next::Resolved(link)) => {
                links.insert(link, Some(resolved.clone()));
                continue;
            }
            Some(Next::Part(name)) => name,
            None => break,
        };
        unread -= 1;
        match name.as_slice() {
            b"" | b"." => continue,
            b".." => {
                let cut = resolved.iter().rposition(|&b| b == b'/').unwrap_or(0);
                resolved.truncate(cut.max(1));
                continue;
            }
            _ => {}
        }
        let mut next = resolved.clone();
        if next != b"/" {
            next.push(b'/');
        }
        next.extend_from_slice(&name);
        let target = match std::fs::symlink_metadata(at(&next)) {
            Ok(meta) if !meta.file_type().is_symlink() => Err(()),
            Ok(_) => match links.get(&next) {
                Some(Some(done)) => {
                    resolved = done.clone();
                    continue;
                }
                // The link that closes a loop: as written, and on.
                Some(None) => Err(()),
                None => std::fs::read_link(at(&next)).map_err(drop),
            },
            Err(_) => Err(()),
        };
        let Ok(target) = target else {
            resolved = next;
            continue;
        };
        let target = target.into_os_string().into_vec();
        if target.starts_with(b"/") {
            resolved = b"/".to_vec();
        }
        links.insert(next.clone(), None);
        rest.push(Next::Resolved(next));
        let before = rest.len();
        rest.extend(parts(&target));
        unread += rest.len() - before;
    }
    at(&resolved)
}

/// Python's `os.path.realpath(path)`, not strict, as Windows Python 3.13 reads it (and
/// rlxd-client's private `real_path`): the path made absolute (`.` and `..` by their
/// spelling), then its final path. While it is not there, the final path of its longest part
/// that is, the rest as written; but a link or junction to something not there is read, and
/// followed as far as links go ([`read_links`]), as `_getfinalpathname_nonstrict` does.
/// Without the `\\?\` prefix ([`plain`]).
#[cfg(not(unix))]
fn realpath(path: &Path) -> PathBuf {
    let mut there = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut rest = Vec::new();
    let found = loop {
        if let Ok(final_path) = std::fs::canonicalize(&there) {
            break final_path;
        }
        let followed = read_links(&there);
        if followed != there {
            break followed;
        }
        match (there.parent(), there.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                there = parent.to_path_buf();
            }
            _ => break there,
        }
    };
    let mut resolved = plain(found);
    resolved.extend(rest.iter().rev());
    resolved
}

/// Windows Python's `ntpath._readlink_deep`: `path`'s link or junction read, then its
/// target's, until one is no link or one comes again. A relative target is read from its
/// link's folder. `path` itself when it is no link.
#[cfg(not(unix))]
fn read_links(path: &Path) -> PathBuf {
    let mut seen = std::collections::HashSet::new();
    let mut path = path.to_path_buf();
    while seen.insert(path.to_string_lossy().to_lowercase()) {
        let Ok(target) = std::fs::read_link(&path) else {
            break;
        };
        if target.is_absolute() {
            path = target;
            continue;
        }
        let is_link = std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink());
        if !is_link {
            break;
        }
        let joined = path
            .parent()
            .map_or_else(|| target.clone(), |dir| dir.join(&target));
        path = std::path::absolute(&joined).unwrap_or(joined);
    }
    path
}

/// `path` without Windows' verbatim prefix where Python's `realpath` drops it: `\\?\C:\x` is
/// `C:\x`, and `\\?\UNC\server\share` is `\\server\share`. Any other path as it is.
#[cfg(not(unix))]
fn plain(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    let drive = |rest: &str| {
        let bytes = rest.as_bytes();
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == br":\"
    };
    match text.strip_prefix(r"\\?\") {
        Some(rest) if drive(rest) => PathBuf::from(rest),
        _ => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    /// A throwaway user home directory: tests never read the real ~/.rlx.
    struct UserHome(PathBuf);

    impl UserHome {
        fn new(name: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or_default();
            let dir = std::env::temp_dir().join(format!(
                "rlxapp-home-{name}-{}-{nanos:x}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            // Resolved, so it compares with what canonicalize returns (/var is /private/var).
            // Not on Windows, where that is a `\\?\` path, in which `/` isn't a separator.
            #[cfg(unix)]
            let dir = std::fs::canonicalize(&dir).unwrap();
            Self(dir)
        }

        fn make(&self, name: &str) -> PathBuf {
            let dir = self.0.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        }
    }

    impl Drop for UserHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn of(rlx: Option<&str>, legacy: Option<&str>, user: &UserHome) -> Option<PathBuf> {
        let env = ToolEnv::from_pairs(
            [(HOME_VAR, rlx), (LEGACY_HOME_VAR, legacy)]
                .into_iter()
                .filter_map(|(k, v)| v.map(|v| (k, OsString::from(v)))),
        );
        resolve(&env, Some(&user.0))
    }

    #[test]
    fn with_no_variable_it_is_rlx_then_aisquare_then_rlx() {
        let user = UserHome::new("default");
        // Neither exists: ~/.rlx, which rlx makes.
        assert_eq!(of(None, None, &user), Some(user.0.join(".rlx")));
        // Only the old one: ~/.aisquare.
        let old = user.make(".aisquare");
        assert_eq!(of(None, None, &user), Some(old));
        // Both: ~/.rlx.
        let new = user.make(".rlx");
        assert_eq!(of(None, None, &user), Some(new));
    }

    #[test]
    fn rlx_home_wins_then_aisquare_home() {
        let user = UserHome::new("named");
        user.make(".rlx");
        assert_eq!(
            of(Some("/srv/a"), Some("/srv/b"), &user),
            Some(PathBuf::from("/srv/a"))
        );
        assert_eq!(
            of(None, Some("/srv/b"), &user),
            Some(PathBuf::from("/srv/b"))
        );
        // An empty variable counts as unset.
        assert_eq!(
            of(Some(""), Some("/srv/b"), &user),
            Some(PathBuf::from("/srv/b"))
        );
        assert_eq!(of(Some(""), Some(""), &user), Some(user.0.join(".rlx")));
        // A named home that doesn't exist yet is still the named one.
        let missing = user.0.join("elsewhere");
        assert_eq!(
            of(Some(missing.to_str().unwrap()), None, &user),
            Some(missing)
        );
    }

    #[test]
    fn a_leading_tilde_is_the_user_s_home_and_nothing_else_is_expanded() {
        let user = UserHome::new("tilde");
        assert_eq!(of(Some("~/h"), None, &user), Some(user.0.join("h")));
        assert_eq!(
            of(Some("~other/h"), None, &user),
            Some(PathBuf::from("~other/h"))
        );
    }

    #[test]
    fn a_variable_naming_aisquare_itself_is_the_default_home() {
        let user = UserHome::new("old-named");
        let old = user.make(".aisquare");
        let new = user.make(".rlx");
        // By its own path, a trailing slash, a `..` spelling, `~`: the default home, ~/.rlx.
        let spellings = [
            old.display().to_string(),
            format!("{}/", old.display()),
            format!("{}/x/../.aisquare", user.0.display()),
            "~/.aisquare".to_owned(),
        ];
        for spelling in &spellings {
            assert_eq!(
                of(Some(spelling), None, &user),
                Some(new.clone()),
                "{spelling}"
            );
            assert_eq!(
                of(None, Some(spelling), &user),
                Some(new.clone()),
                "{spelling}"
            );
        }
        // A link to it is it too.
        #[cfg(unix)]
        {
            let link = user.0.join("link-to-aisquare");
            std::os::unix::fs::symlink(&old, &link).unwrap();
            assert_eq!(
                of(Some(link.to_str().unwrap()), None, &user),
                Some(new.clone())
            );
        }
        // With no ~/.rlx, the default home is ~/.aisquare itself.
        std::fs::remove_dir_all(&new).unwrap();
        assert_eq!(
            of(Some(old.to_str().unwrap()), None, &user),
            Some(old.clone())
        );
    }

    #[test]
    fn a_variable_naming_a_missing_aisquare_is_the_default_home_by_its_spelling() {
        let user = UserHome::new("old-missing");
        // ~/.aisquare isn't there: compared as resolved paths, so it is still the default.
        let spelled = format!("{}/.aisquare", user.0.display());
        assert_eq!(of(Some(&spelled), None, &user), Some(user.0.join(".rlx")));
        let other = format!("{}/.aisquare-2", user.0.display());
        assert_eq!(of(Some(&other), None, &user), Some(PathBuf::from(other)));
    }

    #[cfg(unix)]
    #[test]
    fn rlx_named_while_aisquare_links_to_it_is_the_default_home() {
        // After rlx's move, ~/.aisquare is a link to ~/.rlx: RLX_HOME=~/.rlx names the same
        // folder, so it is the default home, which is ~/.rlx.
        let user = UserHome::new("moved");
        let new = user.make(".rlx");
        std::os::unix::fs::symlink(&new, user.0.join(".aisquare")).unwrap();
        assert_eq!(
            of(Some(new.to_str().unwrap()), None, &user),
            Some(new.clone())
        );
    }

    #[test]
    fn the_user_home_is_the_environment_s_home() {
        let user = UserHome::new("env");
        let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let env = ToolEnv::default().with(var, user.0.clone().into_os_string());
        assert_eq!(user_home(&env), Some(user.0.clone()));
        // So `of` is that user's home: ~/.rlx while neither exists, then ~/.aisquare alone.
        assert_eq!(super::of(&env), Some(user.0.join(".rlx")));
        let old = user.make(".aisquare");
        assert_eq!(super::of(&env), Some(old));
        // A named home still wins.
        let env = env.with(HOME_VAR, "/srv/a".into());
        assert_eq!(super::of(&env), Some(PathBuf::from("/srv/a")));
    }

    #[test]
    fn with_no_user_home_only_a_named_home_resolves() {
        let env = |pairs: &[(&str, &str)]| ToolEnv::from_pairs(pairs.iter().copied());
        assert_eq!(resolve(&env(&[]), None), None);
        assert_eq!(resolve(&env(&[]), Some(Path::new(""))), None);
        assert_eq!(resolve(&env(&[(HOME_VAR, "~/h")]), None), None);
        assert_eq!(
            resolve(&env(&[(LEGACY_HOME_VAR, "/srv/b")]), None),
            Some(PathBuf::from("/srv/b"))
        );
    }

    /// rlx's table of where the home is, which rlx's rule and rlxd-client's are held to, and
    /// so is this one (fixtures/README.md says whence).
    const HOME_RULE: &str = include_str!("fixtures/home-rule.json");

    /// One case's folder, holding `user` (the user's home directory) and `elsewhere`, as rlx's
    /// own runs of the table make it; removed when dropped.
    struct Case(PathBuf);

    impl Case {
        fn new(index: usize) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or_default();
            let root = std::env::temp_dir().join(format!(
                "rlxapp-home-rule-{}-{index}-{nanos:x}",
                std::process::id()
            ));
            for folder in ["user", "elsewhere"] {
                std::fs::create_dir_all(root.join(folder)).unwrap();
            }
            Self(final_path(&root))
        }

        fn user(&self) -> PathBuf {
            self.0.join("user")
        }

        /// `text` with `{user}` and `{elsewhere}` spelled out.
        fn spelled(&self, text: &str) -> String {
            text.replace("{user}", &self.user().to_string_lossy())
                .replace("{elsewhere}", &self.0.join("elsewhere").to_string_lossy())
        }

        /// The table's `home`: a leading `~` is the user's home directory.
        fn expected(&self, home: &str) -> PathBuf {
            match home.strip_prefix("~/") {
                Some(rest) => self.user().join(rest),
                None => PathBuf::from(self.spelled(home)),
            }
        }

        /// `under`, a `/`-separated path in this folder.
        fn at(&self, under: &str) -> PathBuf {
            under
                .split('/')
                .fold(self.0.clone(), |path, part| path.join(part))
        }
    }

    impl Drop for Case {
        fn drop(&mut self) {
            // Removes links (and junctions), never what they lead to.
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// `path`'s final path, without Windows' `\\?\` (and its long names, not `RUNNER~1`), so
    /// a junction's target is spelled as the folder it is in resolves.
    fn final_path(path: &Path) -> PathBuf {
        let resolved = std::fs::canonicalize(path).unwrap();
        let text = resolved.to_string_lossy();
        match text.strip_prefix(r"\\?\") {
            Some(plain) if !plain.starts_with("UNC") => PathBuf::from(plain),
            _ => resolved,
        }
    }

    /// A link at `at` to `target`, which need not be there: a symbolic link on macOS and
    /// Linux, a junction on Windows (`mklink /J`, which needs no privilege), as rlx's runs of
    /// the table make them.
    fn link(at: &Path, target: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(at)
                .arg(target)
                .output()
                .unwrap();
            assert!(made.status.success(), "mklink /J: {made:?}");
        }
    }

    /// Everywhere a client may reach rlxd at `home`, whichever this machine's temp folder makes
    /// it take: the socket in the home and the short one a deep home takes (macOS and Linux), and
    /// the pipe (Windows; named on every OS). The short socket and the pipe hash the home.
    fn endpoints(home: &Path) -> Vec<String> {
        let home = rlxd_client::Home::at(home);
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut all = vec![home.endpoint(), home.pipe_name()];
        #[cfg(unix)]
        all.extend([home.socket_in_home(), home.short_socket()].map(|p| p.display().to_string()));
        all
    }

    /// Every case in rlx's table resolves, by this resolver, to the table's home: the home
    /// rlx and rlxd-client name for it. The case's variables reach the resolver only as its
    /// `env`, and its user's home directory only as `user_home`. The pinned rlxd-client is
    /// asked too, and the app's answer must reach rlxd where the table's home does
    /// ([`endpoints`]). On Windows the links are junctions: a variable naming a junction to
    /// `~/.aisquare` names `~/.aisquare`, as rlxd-client reads it.
    #[test]
    fn every_case_in_rlx_s_table_resolves_to_its_home() {
        use rlxd_client::Home;
        let table: serde_json::Value = serde_json::from_str(HOME_RULE).unwrap();
        let cases = table["cases"].as_array().unwrap();
        let mut ran = 0;
        let mut wrong = Vec::new();
        for (index, case) in cases.iter().enumerate() {
            let name = case["name"].as_str().unwrap();
            // A loop of links, which only symbolic links make.
            if case["unix_only"] == true && cfg!(windows) {
                continue;
            }
            let dir = Case::new(index);
            for folder in case["made"].as_array().unwrap() {
                std::fs::create_dir_all(dir.at(folder.as_str().unwrap())).unwrap();
            }
            for (at, target) in case["links"].as_object().into_iter().flatten() {
                link(&dir.at(at), &dir.at(target.as_str().unwrap()));
            }
            let vars: Vec<(String, OsString)> = case["env"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(var, value)| (var.clone(), dir.spelled(value.as_str().unwrap()).into()))
                .collect();
            let var = |wanted: &str| {
                vars.iter()
                    .find(|(var, _)| var == wanted)
                    .map(|(_, value)| value.clone())
            };
            let env = ToolEnv::from_pairs(vars.clone());
            let user = dir.user();
            // The folder the case is read from: a relative home is read from it.
            let cwd = dir.at(case["cwd"].as_str().unwrap_or("user"));
            let expected = dir.expected(case["home"].as_str().unwrap());

            let found = resolve_from(&env, Some(&user), Some(&cwd));
            if found.as_deref() != Some(expected.as_path()) {
                wrong.push(format!(
                    "{name}: the app's {found:?}, the table's {expected:?}"
                ));
            }
            let theirs =
                Home::from_values(var(HOME_VAR), var(LEGACY_HOME_VAR), Some(user), Some(&cwd))
                    .map(|home| home.root().to_path_buf());
            if theirs.as_deref() != Ok(expected.as_path()) {
                wrong.push(format!("{name}: rlxd-client's {theirs:?}"));
            }
            if let Some(found) = found {
                let (ours, rlxd) = (endpoints(&found), endpoints(&expected));
                if ours != rlxd {
                    wrong.push(format!("{name}: the app reaches {ours:?}, rlxd {rlxd:?}"));
                }
            }
            ran += 1;
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
        assert!(ran >= 25, "{ran} of the table's cases ran");
    }
}
