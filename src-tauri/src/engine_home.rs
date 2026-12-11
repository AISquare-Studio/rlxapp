//! The rlx home the engine adapter points rlxd at: its `RLX_HOME`, which rlxd reads first,
//! with `AISQUARE_HOME` set to the same path ([`engine_env`]), as rlx tells every rlxd it
//! starts. So neither variable, inherited, can lead rlxd anywhere else.
//!
//! The app never reads or writes the owner's real rlx home. Dev builds use a sandbox
//! (`~/.rlx-sandbox`), and a configured home is refused if it IS the real home, or lies
//! inside it, however it's spelled: `~`, `..`, a trailing `/.`, a symlink, or different
//! letter case (APFS and NTFS are case-insensitive by default). The real home is every place
//! rlx's would be found ([`real_homes`]): `~/.rlx`, `~/.aisquare` (from before the rename; one
//! is often a link to the other), and the home the one resolver gives for the environment
//! ([`home::resolve`]: `RLX_HOME` or `AISQUARE_HOME` when set), unless that is the app's own
//! sandbox. A home the one resolver doesn't read back as itself is refused too: rlx's rule
//! takes one that names `~/.aisquare` (a link to it while it isn't there) as the default home,
//! so rlxd told it would open the real one. The engine adapter must take its home from
//! [`resolve_engine_home`], and its rlxd's environment from [`engine_env`]; the UI's check
//! (src/engine/adapter/home.ts) is only a friendly first pass.

use crate::terminal::env::ToolEnv;
use crate::terminal::home;
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// The sandboxed rlx 0.11.0 home for app development.
pub const SANDBOX_HOME: &str = "~/.rlx-sandbox";

/// The names of the owner's real rlx home under the user's home: rlx's, and the one from
/// before the rename.
const REAL_HOME_NAMES: [&str; 2] = [home::HOME_NAME, home::OLD_HOME_NAME];

/// Whether `part` is the old home's name, which no sandbox has: a path that names it anywhere
/// is refused. (`.rlx` is refused where rlx's home is, not by name: [`real_homes`].)
fn names_old_home(part: &str) -> bool {
    part.to_lowercase() == home::OLD_HOME_NAME
}

#[derive(Debug, PartialEq, Eq)]
pub enum HomeError {
    /// The path is the real rlx home, or inside it.
    RealHome,
    /// Neither absolute nor `~`-relative.
    NotAbsolute,
}

impl fmt::Display for HomeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RealHome => write!(
                f,
                "that is the real rlx home, or inside it; use a sandbox such as {SANDBOX_HOME}"
            ),
            Self::NotAbsolute => write!(f, "use an absolute path, or one that starts with ~"),
        }
    }
}

impl std::error::Error for HomeError {}

/// Removes `.` and resolves `..` without touching the disk.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The canonical form of the longest existing ancestor (symlinks resolved), plus the rest.
fn canonical(path: &Path) -> PathBuf {
    let path = lexical(path);
    let mut existing = path.as_path();
    let mut rest = Vec::new();
    loop {
        if let Ok(real) = existing.canonicalize() {
            return rest
                .iter()
                .rev()
                .fold(real, |acc: PathBuf, part| acc.join(part));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return path,
        }
    }
}

/// Lower-cased path components, for a case-insensitive comparison.
fn folded(path: &Path) -> Vec<String> {
    path.components()
        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
        .collect()
}

/// Every place the owner's real rlx home is found, symlinks resolved: rlx's two folders in
/// `user_home`, and the home the one resolver gives for `env` (its `RLX_HOME` or
/// `AISQUARE_HOME`, when one is set).
///
/// That last one is left out when it is the app's own sandbox ([`SANDBOX_HOME`], however it
/// is spelled): a shell that points rlx at the sandbox doesn't make the sandbox the owner's
/// real home. Counted, it would refuse the sandbox itself, the default, with a message that
/// says to use it. A home inside the sandbox, or one the sandbox is inside, still counts.
fn real_homes(user_home: &Path, env: &ToolEnv) -> Vec<PathBuf> {
    let sandbox = folded(&canonical(
        &expand(SANDBOX_HOME, user_home).unwrap_or_default(),
    ));
    let named = home::resolve(env, Some(user_home))
        .map(|named| canonical(&named))
        .filter(|named| folded(named) != sandbox);
    REAL_HOME_NAMES
        .iter()
        .map(|name| canonical(&user_home.join(name)))
        .chain(named)
        .collect()
}

/// `value` as a path: `~` and `~/…` (or `~\…`) in `user_home`, or an absolute path as it is.
/// `None` for anything else.
fn expand(value: &str, user_home: &Path) -> Option<PathBuf> {
    if value == "~" {
        Some(user_home.to_path_buf())
    } else if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        Some(user_home.join(rest))
    } else if Path::new(value).is_absolute() {
        Some(PathBuf::from(value))
    } else {
        None
    }
}

/// The home to give rlxd: the configured one if it's allowed, else the sandbox. `user_home` is
/// the OS user's home directory (`~`); `env` is the login shell's, whose `RLX_HOME` or
/// `AISQUARE_HOME` may name the real home elsewhere.
pub fn resolve_engine_home(
    configured: Option<&str>,
    user_home: &Path,
    env: &ToolEnv,
) -> Result<PathBuf, HomeError> {
    let value = configured
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(SANDBOX_HOME);
    // A path that names the real home anywhere is refused first, whatever the OS thinks of
    // its form ('/x/<real home>' isn't absolute on Windows, but it's never allowed).
    let names_real_home = value.split(['/', '\\']).any(names_old_home);
    if names_real_home {
        return Err(HomeError::RealHome);
    }
    let expanded = expand(value, user_home).ok_or(HomeError::NotAbsolute)?;
    let candidate = canonical(&expanded);
    // rlxd is told the home as both variables ([`engine_env`]) and reads them by the one rule
    // ([`home::home_of`]), which takes a home that names `~/.aisquare` (a link to it that
    // `canonical` can't follow because it isn't there, say) as the default home: the real one.
    // So the home must read back as itself.
    let told = Some(candidate.as_os_str());
    if home::home_of(told, told, Some(user_home), None).as_deref() != Some(candidate.as_path()) {
        return Err(HomeError::RealHome);
    }
    let candidate_parts = folded(&candidate);
    let inside_real = real_homes(user_home, env)
        .iter()
        .any(|real| candidate_parts.starts_with(&folded(real)));
    let names_real = candidate_parts.iter().any(|part| names_old_home(part));
    if inside_real || names_real {
        return Err(HomeError::RealHome);
    }
    Ok(candidate)
}

/// The environment the engine adapter starts rlxd with: `env` (the login shell's) with
/// `RLX_HOME` set to the engine home ([`resolve_engine_home`]), and `AISQUARE_HOME` set to
/// the same path, as rlx sets both for every rlxd it starts. A command made from it
/// ([`ToolEnv::command`]) sets both, so whatever either variable says in `env` or in this
/// process never reaches rlxd: a configured home that is the real one is refused first, and
/// an inherited value is replaced. (Removing `AISQUARE_HOME` instead would leave an older
/// reader of it the real `~/.aisquare`.)
pub fn engine_env(
    configured: Option<&str>,
    user_home: &Path,
    env: &ToolEnv,
) -> Result<ToolEnv, HomeError> {
    let home = resolve_engine_home(configured, user_home, env)?.into_os_string();
    Ok(env
        .clone()
        .with(home::HOME_VAR, home.clone())
        .with(home::LEGACY_HOME_VAR, home))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A login shell's environment that names no home.
    fn no_vars() -> ToolEnv {
        ToolEnv::from_pairs([("PATH", "/usr/bin:/bin")])
    }

    /// A throwaway user home with a real rlx home in it and a symlink pointing at it.
    struct FakeHome(PathBuf);

    impl FakeHome {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("rlx-home-guard-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(dir.join(home::OLD_HOME_NAME).join("sub")).unwrap();
            fs::create_dir_all(dir.join("projects")).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(dir.join(home::OLD_HOME_NAME), dir.join("alias")).unwrap();
            Self(dir)
        }
    }

    impl Drop for FakeHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn defaults_to_the_sandbox() {
        let home = FakeHome::new("default");
        let resolved = resolve_engine_home(None, &home.0, &no_vars()).unwrap();
        assert!(resolved.ends_with(".rlx-sandbox"), "{resolved:?}");
        assert_eq!(
            resolve_engine_home(Some("  "), &home.0, &no_vars()).unwrap(),
            resolved
        );
    }

    #[test]
    fn refuses_the_real_home_however_it_is_spelled() {
        let home = FakeHome::new("refuse");
        let real = home::OLD_HOME_NAME;
        let upper = real.to_uppercase();
        let absolute = home.0.join(real).display().to_string();
        let mut spellings = vec![
            format!("~/{real}"),
            format!("~/{real}/"),
            format!("~/{real}/."),
            format!("~/{real}/./"),
            format!("~/{upper}"),
            format!("~/{real}/sub"),
            format!("~/{real}/sub/deeper/not-yet"),
            format!("~/projects/../{real}"),
            absolute.clone(),
            format!("{absolute}/sub"),
            format!("/elsewhere/{real}"),
            format!("C:\\elsewhere\\{upper}\\sub"),
        ];
        if cfg!(unix) {
            spellings.push("~/alias".to_owned());
            spellings.push("~/alias/sub".to_owned());
        }
        for spelling in spellings {
            assert_eq!(
                resolve_engine_home(Some(&spelling), &home.0, &no_vars()),
                Err(HomeError::RealHome),
                "{spelling}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_sandbox_that_is_a_link_counts_by_its_target() {
        let home = FakeHome::new("sandbox-link");
        let user = &home.0;
        let sandbox = user.join(".rlx-sandbox");
        fs::create_dir_all(user.join(home::HOME_NAME)).unwrap();
        // Linked to either of rlx's folders, it is that folder: refused, by default and by
        // name, and a shell that names it doesn't make it the sandbox.
        for real in [home::HOME_NAME, home::OLD_HOME_NAME] {
            let _ = fs::remove_file(&sandbox);
            std::os::unix::fs::symlink(user.join(real), &sandbox).unwrap();
            let named = no_vars().with(home::HOME_VAR, sandbox.clone().into_os_string());
            for env in [no_vars(), named] {
                for configured in [None, Some("~/.rlx-sandbox")] {
                    assert_eq!(
                        resolve_engine_home(configured, user, &env),
                        Err(HomeError::RealHome),
                        "linked to {real}: {configured:?}"
                    );
                }
            }
        }
        // Linked anywhere else, it is that folder too.
        let elsewhere = user.join("projects").join("sandbox");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::remove_file(&sandbox).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &sandbox).unwrap();
        assert_eq!(
            resolve_engine_home(None, user, &no_vars()),
            Ok(elsewhere.canonicalize().unwrap())
        );
        // A shell that names that folder, not the link, names the sandbox all the same: the
        // exemption compares where each leads, not how it is spelled.
        let named = no_vars().with(home::HOME_VAR, elsewhere.clone().into_os_string());
        assert_eq!(
            resolve_engine_home(None, user, &named),
            Ok(elsewhere.canonicalize().unwrap())
        );
    }

    #[test]
    fn allows_a_sandbox_and_refuses_relative_paths() {
        let home = FakeHome::new("allow");
        let resolved = resolve_engine_home(Some("~/rlx-dev"), &home.0, &no_vars()).unwrap();
        assert!(resolved.ends_with("rlx-dev"));
        assert_eq!(
            resolve_engine_home(Some("relative/path"), &home.0, &no_vars()),
            Err(HomeError::NotAbsolute)
        );
    }

    #[test]
    fn refuses_rlx_s_home_its_link_and_the_home_the_environment_names() {
        let home = FakeHome::new("every");
        let user = &home.0;
        // Not made yet (the old home is rlx's for now): rlx makes it on its move, so it's
        // refused all the same.
        for spelling in ["~/.rlx", "~/.rlx/new"] {
            assert_eq!(
                resolve_engine_home(Some(spelling), user, &no_vars()),
                Err(HomeError::RealHome),
                "{spelling}"
            );
        }
        fs::create_dir_all(user.join(home::HOME_NAME).join("sub")).unwrap();
        let elsewhere = user.join("srv").join("rlx-home");
        fs::create_dir_all(elsewhere.join("sub")).unwrap();
        let mut refused = vec![
            "~/.rlx".to_owned(),
            "~/.RLX/".to_owned(),
            "~/.rlx/sub".to_owned(),
            "~/projects/../.rlx/./sub".to_owned(),
            user.join(".rlx").display().to_string(),
        ];
        // rlx's rename leaves one folder a link to the other; a link reaches either.
        #[cfg(unix)]
        std::os::unix::fs::symlink(user.join(".rlx"), user.join("to-rlx")).unwrap();
        if cfg!(unix) {
            refused.push("~/to-rlx".to_owned());
            refused.push("~/to-rlx/sub".to_owned());
        }
        for spelling in &refused {
            assert_eq!(
                resolve_engine_home(Some(spelling), user, &no_vars()),
                Err(HomeError::RealHome),
                "{spelling}"
            );
        }
        // A home the environment names is the real one: it and what's inside it are refused,
        // whichever variable names it, and a sibling isn't.
        let sibling = user.join("srv").join("rlx-dev");
        for var in [home::HOME_VAR, home::LEGACY_HOME_VAR] {
            let env = no_vars().with(var, elsewhere.clone().into_os_string());
            for path in [
                elsewhere.clone(),
                elsewhere.join("sub"),
                elsewhere.join("new"),
            ] {
                assert_eq!(
                    resolve_engine_home(Some(&path.display().to_string()), user, &env),
                    Err(HomeError::RealHome),
                    "{var} {path:?}"
                );
            }
            let allowed = resolve_engine_home(Some(&sibling.display().to_string()), user, &env);
            assert!(allowed.is_ok_and(|p| p.ends_with("rlx-dev")), "{var}");
            // The sandbox stays the default, with rlx's folders beside it.
            let default = resolve_engine_home(None, user, &env).unwrap();
            assert!(default.ends_with(".rlx-sandbox"), "{default:?}");
        }
        // Without the variable, that folder is just a folder.
        let path = elsewhere.display().to_string();
        assert!(resolve_engine_home(Some(&path), user, &no_vars()).is_ok());
    }

    #[test]
    fn a_shell_that_names_the_sandbox_leaves_it_the_sandbox() {
        let home = FakeHome::new("sandbox-named");
        let user = &home.0;
        fs::create_dir_all(user.join(".rlx-sandbox").join("runs")).unwrap();
        fs::create_dir_all(user.join(home::HOME_NAME)).unwrap();
        let sandbox = user.join(".rlx-sandbox").canonicalize().unwrap();
        let absolute = user.join(".rlx-sandbox").display().to_string();
        let mut spellings = vec![
            "~/.rlx-sandbox".to_owned(),
            "~/.rlx-sandbox/".to_owned(),
            "~/projects/../.rlx-sandbox".to_owned(),
            absolute.clone(),
        ];
        #[cfg(unix)]
        std::os::unix::fs::symlink(user.join(".rlx-sandbox"), user.join("to-sandbox")).unwrap();
        if cfg!(unix) {
            spellings.push("~/to-sandbox".to_owned());
        }
        for var in [home::HOME_VAR, home::LEGACY_HOME_VAR] {
            for spelling in &spellings {
                let env = no_vars().with(var, spelling.into());
                let why = format!("{var}={spelling}");
                // The default, and the sandbox named outright, are the sandbox.
                assert_eq!(
                    resolve_engine_home(None, user, &env),
                    Ok(sandbox.clone()),
                    "{why}"
                );
                assert_eq!(
                    resolve_engine_home(Some(&absolute), user, &env),
                    Ok(sandbox.clone()),
                    "{why}"
                );
                assert!(
                    resolve_engine_home(Some("~/.rlx-sandbox/runs"), user, &env).is_ok(),
                    "{why}"
                );
                // rlx's own folders are refused all the same (and the link to one, where
                // FakeHome makes it).
                let link = if cfg!(unix) {
                    "~/alias"
                } else {
                    "~/.aisquare/sub"
                };
                for real in ["~/.rlx", "~/.aisquare", link] {
                    assert_eq!(
                        resolve_engine_home(Some(real), user, &env),
                        Err(HomeError::RealHome),
                        "{why}: {real}"
                    );
                }
            }
        }
        // A home inside the sandbox is a real one: it is refused, and the sandbox around it
        // isn't. A home the sandbox is inside still refuses the sandbox.
        let inner = user.join(".rlx-sandbox").join("runs");
        let env = no_vars().with(home::HOME_VAR, inner.clone().into_os_string());
        assert_eq!(
            resolve_engine_home(Some(&inner.display().to_string()), user, &env),
            Err(HomeError::RealHome)
        );
        assert_eq!(resolve_engine_home(None, user, &env), Ok(sandbox.clone()));
        let env = no_vars().with(home::HOME_VAR, user.clone().into_os_string());
        assert_eq!(
            resolve_engine_home(None, user, &env),
            Err(HomeError::RealHome)
        );
    }

    /// `path` as a link's target reads back: links and (Windows) short names resolved, without
    /// Windows' `\\?\`.
    fn final_path(path: &Path) -> PathBuf {
        let resolved = path.canonicalize().unwrap();
        match resolved
            .to_str()
            .and_then(|text| text.strip_prefix(r"\\?\"))
        {
            Some(plain) if !plain.starts_with("UNC") => PathBuf::from(plain),
            _ => resolved,
        }
    }

    /// A link at `at` to `target`, which need not be there: a symbolic link, or on Windows a
    /// junction (`mklink /J`, which needs no privilege).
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

    /// [`engine_env`] for `configured`; when it gives an environment, the engine home it tells
    /// rlxd, checked: both variables name the home [`resolve_engine_home`] gives, a command made
    /// from it sets both over whatever this process inherited, and rlxd, reading them by its own
    /// rule (the pinned rlxd-client), is at that home.
    fn told_to_rlxd(
        configured: Option<&str>,
        user: &Path,
        env: &ToolEnv,
    ) -> Result<PathBuf, HomeError> {
        use std::ffi::OsStr;
        let told = engine_env(configured, user, env)?;
        let engine = resolve_engine_home(configured, user, env).unwrap();
        let why = format!("{configured:?} in {env:?}");
        let vars = [home::HOME_VAR, home::LEGACY_HOME_VAR];
        for var in vars {
            assert_eq!(told.get(var), Some(engine.as_os_str()), "{why}: {var}");
        }
        let command = told.command(Path::new("rlxd"));
        let set: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
        for var in vars {
            assert!(
                set.contains(&(OsStr::new(var), Some(engine.as_os_str()))),
                "{why}: {var} in {set:?}"
            );
        }
        let rlxd = rlxd_client::Home::from_values(
            told.get(home::HOME_VAR).map(OsStr::to_owned),
            told.get(home::LEGACY_HOME_VAR).map(OsStr::to_owned),
            Some(user.to_path_buf()),
            None,
        )
        .unwrap();
        assert_eq!(rlxd.root(), engine, "{why}");
        Ok(engine)
    }

    #[test]
    fn an_inherited_home_variable_naming_the_real_home_never_reaches_rlxd() {
        use std::ffi::OsString;
        let home = FakeHome::new("inherited");
        let user = &home.0;
        fs::create_dir_all(user.join(home::HOME_NAME)).unwrap();
        // The real home, as a login shell may name it: each folder by its path, by `~`, and
        // (where FakeHome makes it) by a link.
        let mut real: Vec<OsString> = [home::HOME_NAME, home::OLD_HOME_NAME]
            .iter()
            .flat_map(|name| [user.join(name).into_os_string(), format!("~/{name}").into()])
            .collect();
        if cfg!(unix) {
            real.push(user.join("alias").into_os_string());
        }
        // By either variable, or both (the second naming the other folder).
        let mut inherited = Vec::new();
        for value in &real {
            for var in [home::HOME_VAR, home::LEGACY_HOME_VAR] {
                inherited.push(no_vars().with(var, value.clone()));
            }
            for other in &real {
                inherited.push(
                    no_vars()
                        .with(home::HOME_VAR, value.clone())
                        .with(home::LEGACY_HOME_VAR, other.clone()),
                );
            }
        }
        // Engine homes that aren't the real one: the sandbox, by default and by name, and other
        // folders of the user's.
        let elsewhere = user.join("projects").join("engine").display().to_string();
        let allowed = [
            None,
            Some("~/.rlx-sandbox"),
            Some("~/rlx-dev"),
            Some(elsewhere.as_str()),
        ];
        for env in &inherited {
            // Named as the engine home, it is refused before any environment is made.
            for value in &real {
                let value = value.to_str().unwrap();
                assert_eq!(
                    told_to_rlxd(Some(value), user, env),
                    Err(HomeError::RealHome),
                    "{env:?}: {value}"
                );
            }
            // Any other is told to rlxd by both names, over what the shell said, and rlxd is
            // there ([`told_to_rlxd`]).
            for configured in allowed {
                let engine = told_to_rlxd(configured, user, env);
                assert!(engine.is_ok(), "{env:?}: {configured:?}: {engine:?}");
            }
            let sandbox = told_to_rlxd(None, user, env).unwrap();
            assert!(sandbox.ends_with(".rlx-sandbox"), "{env:?}: {sandbox:?}");
        }
    }

    /// rlx's rule (the app's [`home::home_of`] and rlxd-client's alike, the table's case) reads
    /// a home that is a link to a `~/.aisquare` that isn't there as `~/.aisquare`, the default
    /// home, which is `~/.rlx` here. `canonical` can't follow a link to nothing, so the link
    /// looks like a folder of its own; it is the real home all the same, as the engine home
    /// named or as the sandbox, whatever the shell says.
    #[test]
    fn a_link_to_a_missing_old_home_is_the_real_home() {
        use std::ffi::OsStr;
        let home = FakeHome::new("gone");
        let user = final_path(&home.0);
        let old = user.join(home::OLD_HOME_NAME);
        fs::remove_dir_all(&old).unwrap();
        let default = user.join(home::HOME_NAME);
        fs::create_dir_all(&default).unwrap();
        // FakeHome's ~/alias (a symbolic link to ~/.aisquare, made on unix); on Windows a
        // junction, made here.
        let alias = user.join("alias");
        #[cfg(windows)]
        link(&alias, &old);
        let reads = |path: &Path| {
            let told = Some(path.as_os_str());
            let rlxd = rlxd_client::Home::from_values(
                told.map(OsStr::to_owned),
                told.map(OsStr::to_owned),
                Some(user.clone()),
                None,
            )
            .map(|home| home.root().to_path_buf());
            (home::home_of(told, told, Some(&user), None), rlxd)
        };
        assert_eq!(reads(&alias), (Some(default.clone()), Ok(default.clone())));

        let named = |var: &str, path: &Path| no_vars().with(var, path.as_os_str().to_owned());
        let shells = [
            no_vars(),
            named(home::HOME_VAR, &alias),
            named(home::LEGACY_HOME_VAR, &alias),
        ];
        let by_path = alias.display().to_string();
        for env in &shells {
            for configured in ["~/alias", "~/alias/", by_path.as_str()] {
                assert_eq!(
                    told_to_rlxd(Some(configured), &user, env),
                    Err(HomeError::RealHome),
                    "{env:?}: {configured}"
                );
            }
            // The sandbox is still the default, and rlxd is told it.
            let sandbox = told_to_rlxd(None, &user, env).unwrap();
            assert!(sandbox.ends_with(".rlx-sandbox"), "{env:?}: {sandbox:?}");
        }

        // The sandbox as such a link is the real home too: refused by default and by name, and
        // a shell that names it doesn't make it the sandbox. Another folder is still allowed.
        let sandbox = user.join(".rlx-sandbox");
        link(&sandbox, &old);
        assert_eq!(
            reads(&sandbox),
            (Some(default.clone()), Ok(default.clone()))
        );
        let shells = [
            no_vars(),
            named(home::HOME_VAR, &sandbox),
            named(home::HOME_VAR, &alias),
        ];
        for env in &shells {
            for configured in [None, Some("~/.rlx-sandbox")] {
                assert_eq!(
                    told_to_rlxd(configured, &user, env),
                    Err(HomeError::RealHome),
                    "{env:?}: {configured:?}"
                );
            }
            let allowed = told_to_rlxd(Some("~/rlx-dev"), &user, env);
            assert!(allowed.is_ok_and(|p| p.ends_with("rlx-dev")), "{env:?}");
        }
    }
}
