//! Dashboards (docs/architecture.md "Dashboards"): many dashboards and the widgets on them, in
//! one store the core owns ([`store::Dashboards`], a versioned JSON file in the app's own data
//! dir), with the built-in widget catalog ([`catalog`]) and the declarative spec's validator
//! ([`spec`], the same rules as src/core/widgetSpec.ts).
//!
//! The UI reads the store with `dashboards_read` and changes it with `dashboards_apply`, always
//! as the person using the app. Every change, whoever made it, is announced with the
//! [`CHANGED`] event carrying the new view. The agents' tools (a later local MCP server) call
//! [`store::Dashboards::apply`] as an agent: they can do less ([`store::AGENT_OPS`]), and a delete
//! they ask for waits for the person's confirm in the app.

pub mod catalog;
pub mod spec;
pub mod store;
#[cfg(test)]
mod tests;

pub use store::{Actor, Applied, Dashboards, Op, View};

use std::path::PathBuf;
use tauri::{Emitter, Manager, Runtime};

/// The event after every change, with the new [`View`].
pub const CHANGED: &str = "dashboards:changed";

/// Test and debug builds only (the terminal-drive feature, or a debug build such as the native
/// e2e's): the store's dir, so a scripted run never touches the app's real data dir. A release
/// build ignores it.
#[cfg(any(debug_assertions, feature = "terminal-drive"))]
pub const DIR_VAR: &str = "RLXAPP_DASHBOARDS_DIR";

/// Where the store lives: the app's own data dir (in the sandbox when the app runs sandboxed).
fn store_dir<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<PathBuf> {
    #[cfg(any(debug_assertions, feature = "terminal-drive"))]
    if let Some(dir) = std::env::var_os(DIR_VAR).filter(|d| !d.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    app.path().app_data_dir()
}

/// Opens the store and hands it to Tauri's state, announcing each change to the UI.
pub fn install<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let dir = store_dir(app)?;
    let handle = app.handle().clone();
    let store = Dashboards::open(
        dir,
        Box::new(store::unix_ms),
        Some(Box::new(move |view: &View| {
            let _ = handle.emit(CHANGED, view);
        })),
    );
    app.manage(store);
    Ok(())
}

/// The whole store, as the UI shows it.
#[tauri::command]
pub async fn dashboards_read<R: Runtime>(app: tauri::AppHandle<R>) -> Result<View, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Dashboards>().view())
        .await
        .map_err(|e| e.to_string())
}

/// One change, as the person using the app. A refusal is one calm sentence.
#[tauri::command]
pub async fn dashboards_apply<R: Runtime>(
    app: tauri::AppHandle<R>,
    op: Op,
) -> Result<Applied, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Dashboards>().apply(op, &Actor::User))
        .await
        .map_err(|e| e.to_string())?
}
