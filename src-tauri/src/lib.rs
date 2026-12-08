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
pub mod terminal;

use probe::Probe;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, WindowEvent};

/// The user-facing app name. Must equal `productName` in tauri.conf.json (checked by a test);
/// the crate and repository keep the name `rlxapp`.
pub const PRODUCT_NAME: &str = "rlx";

/// The bundle identifier in tauri.conf.json. Fixed before the first release: it keys app data and
/// Keychain items. A build made with another config (a check build's overlay, `--config`) has its
/// own: the running build's is its compiled [`context`]'s ([`dashboards::identifier`]).
pub const BUNDLE_ID: &str = "studio.aisquare.rlx";

/// The app's compiled Tauri context: its config as the build merged it (tauri.conf.json, the
/// platform's file, any `--config`). The one place it is made, so the app and its agents' tool
/// server (`<exe> mcp`, which reads only its identifier) always agree on where the app's data is.
pub fn context<R: Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

/// Static facts about the running build, shown in the About box.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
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
}

impl AppInfo {
    pub fn current() -> Self {
        Self {
            name: PRODUCT_NAME,
            version: env!("CARGO_PKG_VERSION"),
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            measuring: std::env::var_os(probe::ENV_VAR).is_some(),
            exe: lasting_exe(
                std::env::current_exe().ok(),
                std::env::var_os("APPIMAGE").filter(|_| cfg!(target_os = "linux")),
            ),
        }
    }
}

/// The executable's path as it stays after the app quits: an AppImage's own file (`$APPIMAGE`,
/// which the AppImage runtime sets) rather than the mount it runs from, which goes when it quits.
fn lasting_exe(
    current: Option<std::path::PathBuf>,
    appimage: Option<std::ffi::OsString>,
) -> Option<String> {
    appimage
        .filter(|image| !image.is_empty())
        .map(std::path::PathBuf::from)
        .or(current)
        .map(|path| path.display().to_string())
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
    // Hidden: the dashboards watcher stops looking.
    dashboards::window_shown(window.app_handle(), false);
    #[cfg(target_os = "macos")]
    let _ = window.app_handle().set_dock_visibility(false);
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
            rlx::fleet_act,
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

    app.run(|_app, _event| {
        // Opening the app again (Finder, Spotlight, the Dock) while it runs hidden brings the
        // window back.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            show_main(_app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).expect("valid JSON")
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
        assert_eq!(keys, ["arch", "exe", "measuring", "name", "os", "version"]);
    }

    #[test]
    fn an_appimage_registers_its_own_file_not_the_mount_it_runs_from() {
        let mount = Some(std::path::PathBuf::from(
            "/tmp/.mount_rlxAbC/usr/bin/rlxapp",
        ));
        assert_eq!(
            lasting_exe(mount.clone(), Some("/home/me/Apps/rlx.AppImage".into())),
            Some("/home/me/Apps/rlx.AppImage".into())
        );
        assert_eq!(
            lasting_exe(mount.clone(), Some("".into())),
            Some("/tmp/.mount_rlxAbC/usr/bin/rlxapp".into())
        );
        assert_eq!(
            lasting_exe(mount, None),
            Some("/tmp/.mount_rlxAbC/usr/bin/rlxapp".into())
        );
        assert_eq!(lasting_exe(None, None), None);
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
                // The fleet shell (src/fleet/): rlx's fleet, board, actions and fleet.host.
                "allow-fleet-read",
                "allow-fleet-watch",
                "allow-fleet-unwatch",
                "allow-fleet-act",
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
