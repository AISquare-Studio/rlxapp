//! The main window's chrome (owner brief, remote and multi-device §2): in the window, the same
//! on every desktop, adapted to each OS.
//!
//! - **macOS:** the native traffic lights on the LEFT, over the app's own themed bar
//!   (`titleBarStyle` Overlay with a hidden title), so it feels like a Mac app.
//! - **Windows and Linux:** no system title bar (`decorations: false`). The web UI draws its
//!   own, with minimize, maximize and close on the RIGHT, drag regions (double-click
//!   maximizes) and, on Linux, resize edges (src/shell/WindowChrome.tsx).
//!
//! tauri.conf.json declares the main window with `create: false`, and the setup hook builds it
//! from that config with this chrome applied. So no window ever paints the system title bar
//! first, and the e2e config overlay, which replaces the whole windows array, keeps the chrome.

use tauri::{Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

/// The main window's label (capabilities/default.json grants this webview only).
pub const MAIN: &str = "main";

/// Where the traffic lights sit on macOS: centred on the app's 44 px bar (App.css --titlebar).
pub const TRAFFIC_LIGHTS: (f64, f64) = (16.0, 16.0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chrome {
    /// macOS: the native traffic lights over the app's bar.
    Overlay,
    /// Windows and Linux: no decorations; the app draws the title bar and its controls.
    Custom,
}

/// The chrome for an OS, named as `std::env::consts::OS` names it.
pub fn chrome_for(os: &str) -> Chrome {
    if os == "macos" {
        Chrome::Overlay
    } else {
        Chrome::Custom
    }
}

/// Builds the main window from its config, with this OS's chrome. Call once, from setup.
pub fn build_main<R: Runtime, M: Manager<R>>(manager: &M) -> tauri::Result<WebviewWindow<R>> {
    let config = manager
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN)
        .cloned()
        .ok_or_else(|| tauri::Error::WindowNotFound)?;
    let builder = WebviewWindowBuilder::from_config(manager, &config)?;
    apply(builder, chrome_for(std::env::consts::OS)).build()
}

fn apply<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    chrome: Chrome,
) -> WebviewWindowBuilder<'a, R, M> {
    match chrome {
        Chrome::Custom => builder.decorations(false),
        Chrome::Overlay => overlay(builder),
    }
}

#[cfg(target_os = "macos")]
fn overlay<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    let (x, y) = TRAFFIC_LIGHTS;
    builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(x, y))
}

#[cfg(not(target_os = "macos"))]
fn overlay<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    // Only macOS has traffic lights; chrome_for never picks Overlay elsewhere.
    builder
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).expect("valid JSON")
    }

    #[test]
    fn macos_overlays_the_traffic_lights_and_the_others_draw_their_own_bar() {
        assert_eq!(chrome_for("macos"), Chrome::Overlay);
        assert_eq!(chrome_for("windows"), Chrome::Custom);
        assert_eq!(chrome_for("linux"), Chrome::Custom);
    }

    #[test]
    fn the_main_window_is_built_in_setup_so_it_never_shows_the_system_bar_first() {
        // Both the product config and the e2e overlay (which replaces the windows array).
        for config in [
            json(include_str!("../tauri.conf.json")),
            json(include_str!("../tauri.e2e.conf.json")),
        ] {
            let window = &config["app"]["windows"][0];
            assert_eq!(window["label"], MAIN);
            assert_eq!(
                window["create"], false,
                "setup builds main (chrome::build_main)"
            );
            // The chrome is code, per OS: no config may set it for every OS at once.
            for key in [
                "decorations",
                "titleBarStyle",
                "hiddenTitle",
                "trafficLightPosition",
            ] {
                assert!(window.get(key).is_none(), "{key} is set in code, per OS");
            }
        }
        // Nor may a per-OS overlay replace the windows array (it would drop `create: false`).
        for overlay in [
            json(include_str!("../tauri.macos.conf.json")),
            json(include_str!("../tauri.linux.conf.json")),
        ] {
            assert!(overlay["app"]["windows"].is_null());
        }
    }

    #[test]
    fn the_traffic_lights_sit_inside_the_apps_bar() {
        // App.css: --titlebar: 44px, and the bar keeps 80 px clear on the left for them.
        let css = include_str!("../../src/App.css");
        assert!(css.contains("--titlebar: 44px;"));
        assert!(css.contains("--traffic-lights: 80px;"));
        let (x, y) = TRAFFIC_LIGHTS;
        assert!(x < 80.0 && y < 44.0 / 2.0);
    }
}
