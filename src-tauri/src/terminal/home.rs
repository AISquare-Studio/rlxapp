//! The rlx home: resolved once, here, as rlx 0.10.2 resolves it (`aisquare.core.paths.home_of`).
//! Every rlx call gets it as `RLX_HOME` ([`super::fleet::Rlx`]), and rlxd is reached at the same
//! home ([`super::rlxd::RlxdBackend`]), so the app, rlx and rlxd never disagree on it.
//!
//! - `RLX_HOME`, then `AISQUARE_HOME`: the first set and not empty, a leading `~` being the
//!   user's home directory. An explicit value wins, unless it names `~/.aisquare` itself (by any
//!   spelling: a link to it, a trailing slash, `..`), which counts as the default home.
//! - Otherwise `~/.rlx` if it exists, else `~/.aisquare` if it exists, else `~/.rlx`.
//!
//! The variables are the login shell's ([`super::env::ToolEnv`]): an app launched from Finder
//! has none of its own. The user's home directory is the one rlx sees ([`user_home`]).
//!
//! [`of`] is the one call: the rlxd connection is made at its answer, and every rlx call gets
//! it as `RLX_HOME` ([`super::fleet::run`]).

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
    home_of(
        env.get(HOME_VAR),
        env.get(LEGACY_HOME_VAR),
        user_home.filter(|h| !h.as_os_str().is_empty()),
    )
}

/// [`resolve`], given the two variables' values.
pub fn home_of(
    rlx_home: Option<&OsStr>,
    legacy_home: Option<&OsStr>,
    user_home: Option<&Path>,
) -> Option<PathBuf> {
    let named = [rlx_home, legacy_home]
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .map(|value| expand_user(Path::new(value), user_home));
    let Some(base) = user_home else {
        // No home directory: only a named home (with no `~` to expand) can be said.
        return named.filter(|n| !starts_with_tilde(n));
    };
    if let Some(named) = named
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
/// resolved (`os.path.realpath`).
fn names_the_old_default(named: &Path, base: &Path) -> bool {
    let old = base.join(OLD_HOME_NAME);
    match (std::fs::metadata(named), std::fs::metadata(&old)) {
        (Ok(one), Ok(other)) => same_file(named, &one, &old, &other),
        _ => realpath(named) == realpath(&old),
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

/// `path` made absolute, with the longest part of it that exists canonicalized (links
/// followed) and the rest as spelled, `.` and `..` folded: Python's `os.path.realpath` for a
/// path that may not exist.
fn realpath(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut folded = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                // A `..` after a link is the link's target's parent: resolve what is there.
                folded = std::fs::canonicalize(&folded).unwrap_or(folded);
                folded.pop();
            }
            other => folded.push(other),
        }
    }
    let mut existing = folded.clone();
    let mut rest = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => {
                rest.push(name.to_owned());
                existing.pop();
            }
            None => break,
        }
    }
    let mut resolved = std::fs::canonicalize(&existing).unwrap_or(existing);
    resolved.extend(rest.iter().rev());
    resolved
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
}
