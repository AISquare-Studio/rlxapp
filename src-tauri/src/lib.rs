//! rlxapp core: the Tauri process that hosts the web UI.
//!
//! The general-user app's widget host (agent-made HTML widgets in a child webview) and its
//! isolation probe are kept in deprecated/src-tauri/ (the developer pivot, 2026-12-05).

pub mod chrome;
pub mod dashboards;
pub mod engine_home;
pub mod mcp;
mod probe;
pub mod rlx;
pub mod session;
mod signals;
pub mod terminal;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use probe::Probe;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, WindowEvent};

/// The user-facing app name. Must equal `productName` in tauri.conf.json (checked by a test);
/// the crate and repository keep the name `rlxapp`.
pub const PRODUCT_NAME: &str = "rlx";

/// rlx's own bundle identifier, tauri.conf.json's (a test holds them equal). Fixed before the first
/// release: it keys app data and Keychain items. Not the running build's: a build made with another
/// config (a check build's overlay, `--config`) has its own, its compiled [`context`]'s
/// ([`dashboards::identifier`]). Code reads it only to tell rlx itself from such a build
/// (`terminal::reach`).
pub const BUNDLE_ID: &str = "studio.aisquare.rlx";

/// The app's compiled Tauri context: its config as the build merged it (tauri.conf.json, the
/// platform's file, any `--config`). The one place it is made, so the app and its agents' tool
/// server (`<exe> mcp`, which reads only its identifier) always agree on where the app's data is.
pub fn context<R: Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

/// Static facts about the running build, shown in the About box.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    /// Launched under the startup probe (scripts/measure-budgets.sh). The UI no longer reads it:
    /// every launch opens on Developer, so the budgets are measured there. (The preview's fake
    /// host still writes its settings blob at launch, as any launch does.)
    pub measuring: bool,
    /// This executable's path: Settings › Agents shows the command that registers the agents'
    /// dashboard tools (`<exe> mcp`) with it. None when the OS can't say.
    pub exe: Option<String>,
    /// `exe` is somewhere that goes when the app quits ([`temporary_exe`]), so a command naming it
    /// would stop working: Settings › Agents says where to open rlx from instead.
    pub exe_temporary: bool,
}

impl AppInfo {
    pub fn current() -> Self {
        let exe = lasting_exe(
            std::env::current_exe().ok(),
            std::env::var_os("APPIMAGE").filter(|_| cfg!(target_os = "linux")),
            std::env::var_os("APPDIR"),
        );
        Self {
            name: PRODUCT_NAME,
            version: env!("CARGO_PKG_VERSION"),
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            measuring: std::env::var_os(probe::ENV_VAR).is_some(),
            exe_temporary: exe.as_deref().is_some_and(|exe| {
                temporary_exe(Path::new(exe), std::env::consts::OS, read_only_volume)
            }),
            exe,
        }
    }
}

/// The executable's path as it stays after the app quits. An AppImage runs from a mount
/// (`$APPDIR`) that goes when it quits, and its runtime names the AppImage's own file in
/// `$APPIMAGE`: that is taken, but only for an executable under `$APPDIR`. Anything started from
/// inside an AppImage (a terminal there) inherits both, and an rlx installed elsewhere and started
/// from that terminal is its own file.
fn lasting_exe(
    current: Option<PathBuf>,
    appimage: Option<OsString>,
    appdir: Option<OsString>,
) -> Option<String> {
    let current = current?;
    let in_mount = appdir.is_some_and(|dir| !dir.is_empty() && current.starts_with(dir));
    let image = appimage.filter(|image| in_mount && !image.is_empty());
    Some(image.map_or(current, PathBuf::from).display().to_string())
}

/// Whether the executable runs from somewhere that goes when the app quits, so a command naming
/// it would stop working. On macOS: a copy the system set aside before opening it
/// (`AppTranslocation`: an app opened where it was downloaded), or a read-only volume under
/// `/Volumes` (`read_only`: a disk image it wasn't copied out of). An app on a writable external
/// drive stays where it is. On Linux: an AppImage's mount (`.mount_…`) that `$APPIMAGE` couldn't
/// stand in for ([`lasting_exe`]).
fn temporary_exe(exe: &Path, os: &str, read_only: impl FnOnce(&Path) -> bool) -> bool {
    let has_part = |test: fn(&str) -> bool| {
        exe.components()
            .any(|part| part.as_os_str().to_str().is_some_and(test))
    };
    match os {
        "macos" => {
            has_part(|part| part == "AppTranslocation")
                || (exe.starts_with("/Volumes") && read_only(exe))
        }
        "linux" => has_part(|part| part.starts_with(".mount_")),
        _ => false,
    }
}

/// Whether `path` is on a volume mounted read-only (statfs's MNT_RDONLY): a disk image.
#[cfg(target_os = "macos")]
fn read_only_volume(path: &Path) -> bool {
    rustix::fs::statvfs(path).is_ok_and(|volume| {
        volume
            .f_flag
            .contains(rustix::fs::StatVfsMountFlags::RDONLY)
    })
}

#[cfg(not(target_os = "macos"))]
fn read_only_volume(_: &Path) -> bool {
    false
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo::current()
}

#[tauri::command]
fn report_first_paint(
    probe: tauri::State<'_, Probe>,
    epoch_ms: f64,
    source: String,
) -> Result<(), String> {
    probe
        .record_first_paint(epoch_ms, &source)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Brings the main window back: from a second launch (single instance), the Dock, or the rlx
/// service tray's "Open rlx app" (which launches the app, so it arrives as a second launch).
fn show_main<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    let _ = app.set_dock_visibility(true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// `rlx mcp`: the agents' dashboard tools on stdin and stdout (src/mcp/), with no window, no
/// webview and no Tauri runtime. main.rs calls it before [`run`].
pub fn is_mcp(args: &[std::ffi::OsString]) -> bool {
    args.get(1).is_some_and(|arg| arg == "mcp")
}

/// Closing the window hides it and keeps the process alive, so the app's gate stays connected
/// for scheduled jobs. The app draws no tray: the one tray icon belongs to the rlx service
/// (rlxd). On macOS the Dock icon goes too, until the window comes back.
fn hide_main<R: Runtime>(window: &tauri::Window<R>) {
    let _ = window.hide();
    // Hidden: the dashboards watcher stops looking, and the fleet's follow stream ends.
    dashboards::window_shown(window.app_handle(), false);
    pause_fleet(window.app_handle());
    #[cfg(target_os = "macos")]
    let _ = window.app_handle().set_dock_visibility(false);
}

/// The window was closed to hidden or minimised: the fleet's follow stream ends (src/rlx/follow.rs),
/// and so does a pending check of the tmux server's owner (src/rlx/check.rs: its doctor killed and
/// reaped), off the main thread (ending either waits for its child). Unless the window shows
/// again by then: the stream the UI started for it stays.
fn pause_fleet<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let shows = app.get_webview_window("main").is_some_and(|window| {
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
        });
        if shows {
            return;
        }
        if let Some(shell) = app.try_state::<rlx::Shell>() {
            shell.pause_follow();
            shell.stop_check();
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // First, so a second launch exits early and focuses this one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .manage(Probe::from_env())
        .manage(terminal::Terminals::default())
        .manage(rlx::Shell::default())
        // The main window, with this OS's chrome (src/chrome.rs).
        .setup(|app| {
            // The store first: the window's first dashboards_read must find it.
            dashboards::install(app)?;
            chrome::build_main(app)?;
            quit_on_end_signals(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
            {
                api.prevent_close();
                hide_main(window);
            }
            // Focus reads the dashboards file at once (an agent may have written it).
            if let WindowEvent::Focused(true) = event
                && window.label() == "main"
            {
                dashboards::window_shown(window.app_handle(), true);
            }
            // Minimised (it loses focus, and on some systems only resizes): the fleet's follow
            // stream ends on every OS, whether or not the webview sees itself hidden. The UI
            // follows again when the window shows.
            if matches!(event, WindowEvent::Focused(false) | WindowEvent::Resized(_))
                && window.label() == "main"
                && window.is_minimized().unwrap_or(false)
            {
                pause_fleet(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            report_first_paint,
            terminal::terminal_status,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_ack,
            terminal::terminal_close,
            rlx::fleet_read,
            rlx::fleet_watch,
            rlx::fleet_unwatch,
            rlx::fleet_follow,
            rlx::fleet_unfollow,
            rlx::fleet_act,
            rlx::fleet_checked,
            rlx::fleet_can_pause,
            rlx::fleet_board,
            rlx::fleet_host,
            rlx::fleet_set_host,
            dashboards::dashboards_read,
            dashboards::dashboards_apply,
            dashboards::dashboards_watch
        ]);

    // Test builds of the fleet shell's terminals: a scripted run (src/terminal/drive.rs).
    #[cfg(feature = "terminal-drive")]
    let builder = builder.on_page_load(terminal::drive::page_loaded);

    let app = builder
        .build(context())
        .expect("error while building tauri application");

    app.run(|app, event| on_run_event(app, &event));
}

/// From here on, a plain SIGTERM or Ctrl-C (SIGINT) quits rlx as its Quit does, so
/// `RunEvent::Exit` runs ([`signals`]); on Windows, Ctrl-C and closing a console. If they can't
/// be caught, they end the process at once, as before.
fn quit_on_end_signals<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match signals::Ends::catch() {
            Ok(ends) => ends.quit_on_first(|| app.exit(0)).await,
            Err(error) => {
                eprintln!("rlx: SIGTERM and SIGINT will end rlx without its Quit: {error}")
            }
        }
    });
}

/// The app's life events, past setup.
fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: &tauri::RunEvent) {
    // Quitting, however it's asked for (on macOS, Cmd-Q, the Dock's Quit and a logout all end
    // here, and so do a plain SIGTERM and Ctrl-C: quit_on_end_signals): a dashboards file removed
    // while the window was hidden is put back first.
    if let tauri::RunEvent::Exit = event {
        dashboards::put_back_on_exit(app);
        // The fleet's follow stream ends with the app (rlx would also notice its parent gone),
        // and so does a pending check's doctor: no child of the app is left running.
        if let Some(shell) = app.try_state::<rlx::Shell>() {
            shell.stop_follow();
            shell.stop_check();
        }
    }
    // Opening the app again (Finder, Spotlight, the Dock) while it runs hidden brings the
    // window back.
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen { .. } = event {
        show_main(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).expect("valid JSON")
    }

    // Not on Windows: a mock app can't start in a Windows test binary (Cargo.toml's
    // dev-dependencies).
    #[cfg(not(windows))]
    #[test]
    fn quitting_puts_back_a_dashboards_file_removed_while_the_window_was_hidden() {
        use std::sync::Arc;
        let dir = std::env::temp_dir().join(format!("rlxapp-exit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Arc::new(dashboards::Dashboards::open(
            dir.clone(),
            Box::new(|| 0),
            None,
        ));
        let op = serde_json::json!({ "op": "create_dashboard", "name": "Main" });
        let op = serde_json::from_value(op).expect("an op");
        store.apply(op, &dashboards::Actor::User).expect("made");
        // Removed outside rlx while hidden: no look has seen it.
        let file = dir.join("dashboards.json");
        std::fs::remove_file(&file).expect("removed");
        let app = tauri::test::mock_builder()
            .build(context())
            .expect("a mock app");
        app.manage(store);
        on_run_event(app.handle(), &tauri::RunEvent::Exit);
        let kept = json(&std::fs::read_to_string(&file).expect("put back at exit"));
        assert_eq!(kept["dashboards"][0]["name"], "Main");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Quitting (`RunEvent::Exit`) and hiding or minimising the window (`pause_fleet`) each end
    /// a pending check of the fleet's tmux server: its doctor (here a stand-in rlx that never
    /// answers; never the real one) is killed and reaped, and the check's verdict says why.
    #[cfg(unix)]
    #[test]
    fn quitting_or_hiding_the_window_leaves_no_doctor_running() {
        use std::time::{Duration, Instant};
        let alive = |pid: u32| {
            std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        };
        let until = |what: &str, done: &dyn Fn() -> bool| {
            let start = Instant::now();
            while !done() {
                assert!(start.elapsed() < Duration::from_secs(10), "{what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let dir =
            std::env::temp_dir().join(format!("rlxapp-test-quit-check-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a scratch folder");
        let rlx = dir.join("rlx");
        std::fs::write(&rlx, "#!/bin/sh\nexec sleep 60\n").expect("a stand-in rlx");
        let mut perms = std::fs::metadata(&rlx).expect("written").permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&rlx, perms).expect("runnable");
        for how in ["quit", "hide"] {
            let app = tauri::test::mock_builder()
                .build(context())
                .expect("a mock app");
            app.manage(rlx::Shell::default());
            let shell = app.state::<rlx::Shell>();
            let id = shell.check_doctor(&rlx, Duration::from_secs(60));
            until("the doctor runs", &|| shell.doctor_pid().is_some());
            let pid = shell.doctor_pid().expect("running");
            if how == "quit" {
                on_run_event(app.handle(), &tauri::RunEvent::Exit);
                assert!(!alive(pid), "{how}: ended before Exit's handler returned");
            } else {
                // Off the main thread, as the window's own events call it.
                pause_fleet(app.handle());
                until("the doctor is ended", &|| !alive(pid));
            }
            assert_eq!(
                shell.checked(id).as_deref(),
                Some(rlx::check::CHECK_STOPPED),
                "{how}"
            );
            assert_eq!(shell.doctor_pid(), None, "{how}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_info_matches_the_crate_and_host() {
        let info = AppInfo::current();
        assert_eq!(info.name, "rlx");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.os, std::env::consts::OS);
        assert_eq!(info.arch, std::env::consts::ARCH);
    }

    #[test]
    fn app_info_serializes_to_the_shape_the_ui_expects() {
        let json = serde_json::to_value(AppInfo::current()).unwrap();
        let mut keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "arch",
                "exe",
                "exeTemporary",
                "measuring",
                "name",
                "os",
                "version"
            ]
        );
    }

    #[test]
    fn an_appimage_registers_its_own_file_not_the_mount_it_runs_from() {
        let at = |path: &str| Some(PathBuf::from(path));
        let mount = at("/tmp/.mount_rlxAbC/usr/bin/rlxapp");
        let image = || Some(OsString::from("/home/me/Apps/rlx.AppImage"));
        let appdir = || Some(OsString::from("/tmp/.mount_rlxAbC"));
        assert_eq!(
            lasting_exe(mount.clone(), image(), appdir()),
            Some("/home/me/Apps/rlx.AppImage".into())
        );
        // An rlx installed elsewhere, started from a terminal inside another AppImage: the
        // variables are inherited, and name that AppImage, not this rlx.
        assert_eq!(
            lasting_exe(
                at("/usr/bin/rlxapp"),
                image(),
                Some("/tmp/.mount_otherXyZ".into())
            ),
            Some("/usr/bin/rlxapp".into())
        );
        assert_eq!(
            lasting_exe(at("/tmp/.mount_rlxAbCd/usr/bin/rlxapp"), image(), appdir()),
            Some("/tmp/.mount_rlxAbCd/usr/bin/rlxapp".into()),
            "a mount whose name only starts the same is another mount"
        );
        let as_is = Some("/tmp/.mount_rlxAbC/usr/bin/rlxapp".into());
        assert_eq!(lasting_exe(mount.clone(), image(), None), as_is);
        assert_eq!(lasting_exe(mount.clone(), image(), Some("".into())), as_is);
        assert_eq!(lasting_exe(mount.clone(), Some("".into()), appdir()), as_is);
        assert_eq!(lasting_exe(mount, None, appdir()), as_is);
        assert_eq!(lasting_exe(None, image(), appdir()), None);
    }

    #[test]
    fn only_a_place_that_goes_when_rlx_quits_holds_back_the_command() {
        let never = |_: &Path| -> bool { panic!("only a /Volumes path is looked at") };
        let temporary = |exe: &str, os: &str, read_only: bool| {
            temporary_exe(Path::new(exe), os, |path: &Path| {
                assert_eq!(path, Path::new(exe));
                read_only
            })
        };
        // macOS: a copy set aside before opening, or a read-only volume (a disk image).
        let translocated = "/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/rlx.app/Contents/MacOS/rlxapp";
        assert!(temporary_exe(Path::new(translocated), "macos", never));
        assert!(temporary(
            "/Volumes/rlx/rlx.app/Contents/MacOS/rlxapp",
            "macos",
            true
        ));
        // An app on a writable external drive stays where it is.
        assert!(!temporary(
            "/Volumes/Work/Apps/rlx.app/Contents/MacOS/rlxapp",
            "macos",
            false
        ));
        assert!(!temporary_exe(
            Path::new("/Applications/rlx.app/Contents/MacOS/rlxapp"),
            "macos",
            never
        ));
        assert!(!temporary_exe(
            Path::new("/Users/me/Apps/AppTranslocationNotes/rlx.app/Contents/MacOS/rlxapp"),
            "macos",
            never
        ));
        // Linux: an AppImage's mount, never its own file or an installed binary.
        assert!(temporary_exe(
            Path::new("/tmp/.mount_rlxAbC/usr/bin/rlxapp"),
            "linux",
            never
        ));
        assert!(temporary_exe(
            Path::new("/run/user/1000/.mount_rlxAbC/usr/bin/rlxapp"),
            "linux",
            never
        ));
        assert!(!temporary_exe(
            Path::new("/home/me/Apps/rlx.AppImage"),
            "linux",
            never
        ));
        assert!(!temporary_exe(Path::new("/usr/bin/rlxapp"), "linux", never));
        assert!(!temporary_exe(
            Path::new("C:\\Users\\me\\AppData\\Local\\rlx\\rlxapp.exe"),
            "windows",
            never
        ));
    }

    /// The real check, on the host: macOS's system volume is mounted read-only (sealed), a temp
    /// dir's volume is not.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_read_only_volume_is_told_from_a_writable_one() {
        assert!(read_only_volume(Path::new("/System/Library")));
        assert!(!read_only_volume(&std::env::temp_dir()));
        assert!(
            !read_only_volume(Path::new("/no/such/place")),
            "unknown: the command shows"
        );
    }

    #[test]
    fn tauri_config_uses_the_product_name_and_bundle_id() {
        let config = json(include_str!("../tauri.conf.json"));
        assert_eq!(config["productName"], PRODUCT_NAME);
        assert_eq!(config["identifier"], BUNDLE_ID);
        assert_eq!(config["app"]["windows"][0]["title"], PRODUCT_NAME);
    }

    #[test]
    fn crate_version_matches_package_json() {
        // tauri.conf.json takes its version from package.json; keep Cargo.toml in step.
        let package = json(include_str!("../../package.json"));
        assert_eq!(package["version"], env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn capability_grants_the_main_webview_only_core_the_window_controls_and_the_app_commands() {
        let capability = json(include_str!("../capabilities/default.json"));
        // A webview, never a window: a window grant would leak to any child webview.
        assert_eq!(capability["webviews"], serde_json::json!(["main"]));
        assert!(
            capability.get("windows").is_none(),
            "grant webviews, not windows"
        );
        assert_eq!(
            capability["permissions"],
            serde_json::json!([
                "core:default",
                "core:window:allow-minimize",
                "core:window:allow-toggle-maximize",
                "core:window:allow-close",
                "core:window:allow-start-dragging",
                "allow-app-info",
                "allow-report-first-paint",
                // Terminals (src/terminal/): a fleet agent's tmux pane.
                "allow-terminal-status",
                "allow-terminal-open",
                "allow-terminal-write",
                "allow-terminal-resize",
                "allow-terminal-ack",
                "allow-terminal-close",
                // The fleet shell (src/fleet/): rlx's fleet, board, actions (the check after a
                // tmux start, and whether it pauses one agent) and fleet.host.
                "allow-fleet-read",
                "allow-fleet-watch",
                "allow-fleet-unwatch",
                "allow-fleet-follow",
                "allow-fleet-unfollow",
                "allow-fleet-act",
                "allow-fleet-checked",
                "allow-fleet-can-pause",
                "allow-fleet-board",
                "allow-fleet-host",
                "allow-fleet-set-host",
                // Dashboards (src/dashboards/): read the store, and change it as the person.
                "allow-dashboards-read",
                "allow-dashboards-apply",
                "allow-dashboards-watch"
            ])
        );
    }

    #[test]
    fn main_csp_allows_no_frames_objects_base_or_forms() {
        let config = json(include_str!("../tauri.conf.json"));
        let csp = config["app"]["security"]["csp"]
            .as_object()
            .expect("CSP is set as an object");
        for directive in ["frame-src", "object-src", "base-uri", "form-action"] {
            assert_eq!(csp[directive], "'none'", "{directive}");
        }
        assert_eq!(csp["default-src"], "'self'");
        assert_eq!(csp["style-src"], "'self'");
        for (directive, sources) in csp {
            let sources = sources.as_str().unwrap_or_default();
            assert!(!sources.contains("'unsafe-"), "{directive}: {sources}");
            assert!(!sources.contains('*'), "{directive}: {sources}");
        }
    }

    #[test]
    fn the_e2e_config_overlay_only_adds_a_webview2_debugging_port() {
        // `npm run e2e:build` merges tauri.e2e.conf.json over tauri.conf.json, so msedgedriver
        // can attach on Windows. The overlay's window must otherwise equal the product's.
        let mut overlay = json(include_str!("../tauri.e2e.conf.json"))["app"]["windows"][0].clone();
        let args = overlay
            .as_object_mut()
            .unwrap()
            .remove("additionalBrowserArgs")
            .expect("the overlay sets additionalBrowserArgs");
        assert_eq!(
            args,
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9222"
        );
        let config = json(include_str!("../tauri.conf.json"));
        assert_eq!(overlay, config["app"]["windows"][0]);
    }

    #[test]
    fn linux_packages_are_named_rlxapp_but_the_desktop_entry_says_rlx() {
        // The deb/rpm package name follows productName; keep it off the rlx CLI's name.
        let linux = json(include_str!("../tauri.linux.conf.json"));
        assert_eq!(linux["productName"], "rlxapp");
        let template = "linux/rlx.desktop";
        assert_eq!(linux["bundle"]["linux"]["deb"]["desktopTemplate"], template);
        assert_eq!(linux["bundle"]["linux"]["rpm"]["desktopTemplate"], template);
        let desktop = include_str!("../linux/rlx.desktop");
        assert!(
            desktop
                .lines()
                .any(|line| line == format!("Name={PRODUCT_NAME}"))
        );
    }

    /// Every Rust source of the product build (src/).
    fn product_sources() -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut dirs = vec![std::path::PathBuf::from(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src"
        ))];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(&dir).expect("src dir").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    dirs.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let text = std::fs::read_to_string(&path).expect("readable");
                    out.push((path.display().to_string(), text));
                }
            }
        }
        out
    }

    #[test]
    fn the_app_draws_no_tray_icon() {
        // The one tray icon belongs to the rlx service (rlxd); the app creates none.
        let builder = concat!("Tray", "IconBuilder");
        let api = concat!("tauri::", "tray");
        for (path, text) in product_sources() {
            assert!(!text.contains(builder), "{path} builds a tray icon");
            assert!(!text.contains(api), "{path} uses the tray API");
        }
        let manifest = include_str!("../Cargo.toml");
        assert!(
            !manifest.contains(concat!("tray", "-icon")),
            "Cargo.toml enables the tray-icon feature"
        );
    }

    #[test]
    fn the_app_registers_no_login_item() {
        // "Start rlx at login" is the rlx service's registration, set through the Engine.
        let forbidden = [
            concat!("Launch", "Agents"),
            concat!("SMApp", "Service"),
            concat!("auto", "start"),
            concat!("auto", "_launch"),
            concat!("Login", "Items"),
        ];
        for (path, text) in product_sources() {
            for word in forbidden {
                assert!(!text.contains(word), "{path} mentions {word}");
            }
        }
        let manifest = include_str!("../Cargo.toml");
        for plugin in [
            concat!("tauri-plugin-auto", "start"),
            concat!("auto-", "launch"),
        ] {
            assert!(!manifest.contains(plugin), "Cargo.toml depends on {plugin}");
        }
    }
}
