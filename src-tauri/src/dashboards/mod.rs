//! Dashboards (docs/architecture.md "Dashboards"): many dashboards and the widgets on them, in
//! one store the core owns ([`store::Dashboards`], a versioned JSON file in the app's own data
//! dir), with the built-in widget catalog ([`catalog`]) and the declarative spec's validator
//! ([`spec`], the same rules as src/core/widgetSpec.ts).
//!
//! The UI reads the store with `dashboards_read` and changes it with `dashboards_apply`, always
//! as the person using the app. Every change, whoever made it, is announced with the
//! [`CHANGED`] event carrying the new view. The agents' tools (`<exe> mcp`, src/mcp/) open the same
//! file in their own process and call [`store::Dashboards::apply`] as an agent: they can do less
//! ([`store::AGENT_OPS`]), and a delete they ask for waits for the person's confirm in the app.
//! The app notices their writes with the [`Watcher`].

pub mod catalog;
pub mod spec;
pub mod store;
#[cfg(test)]
mod tests;

pub use store::{Actor, Applied, Dashboards, Op, View};

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;
use tauri::{Emitter, Manager, Runtime};

/// The event after every change, with the new [`View`].
pub const CHANGED: &str = "dashboards:changed";

/// Test and debug builds only (the terminal-drive feature, or a debug build such as the native
/// e2e's): the store's dir, so a scripted run never touches the app's real data dir. A release
/// build ignores it. The agents' tool server honours it under the same cfg.
#[cfg(any(debug_assertions, feature = "terminal-drive"))]
pub const DIR_VAR: &str = "RLXAPP_DASHBOARDS_DIR";

/// Is the macOS app sandboxed? Tauri's data dir is then inside its container; a process outside
/// it (the agents' tool server, started by an agent) must name the container itself. The app has
/// no sandbox entitlement now (a test holds this to tauri.macos.conf.json).
pub const SANDBOXED: bool = false;

/// The store's dir when the environment names one (see [`DIR_VAR`]).
pub fn dir_override() -> Option<PathBuf> {
    #[cfg(any(debug_assertions, feature = "terminal-drive"))]
    return dir_named(std::env::var_os(DIR_VAR));
    #[cfg(not(any(debug_assertions, feature = "terminal-drive")))]
    return dir_named(None);
}

/// [`dir_override`]'s rule for the variable's value: a test or debug build takes a non-empty
/// one; a release build never reads the variable at all.
fn dir_named(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    if !cfg!(any(debug_assertions, feature = "terminal-drive")) {
        return None;
    }
    value.filter(|d| !d.is_empty()).map(PathBuf::from)
}

/// The running build's bundle identifier: its compiled config's ([`crate::context`]), which is
/// what Tauri's `app_data_dir` joins. Read once (making the context is cheap but not free).
pub fn identifier() -> &'static str {
    static IDENTIFIER: OnceLock<String> = OnceLock::new();
    IDENTIFIER.get_or_init(|| crate::context::<tauri::Wry>().config().identifier.clone())
}

/// The app's data dir without Tauri's runtime, as Tauri's `app_data_dir` makes it: the OS data
/// dir (`~/Library/Application Support`, `$XDG_DATA_HOME` or `~/.local/share`, `%APPDATA%`) and
/// the build's [`identifier`]; in the app's container when the app is sandboxed. A test holds it
/// equal to Tauri's for the app's own context.
pub fn data_dir() -> Option<PathBuf> {
    let id = identifier();
    if SANDBOXED && cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        return Some(
            home.join("Library/Containers")
                .join(id)
                .join("Data/Library/Application Support")
                .join(id),
        );
    }
    dirs::data_dir().map(|dir| dir.join(id))
}

/// Where the store lives: the app's own data dir (in the sandbox when the app runs sandboxed).
fn store_dir<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<PathBuf> {
    match dir_override() {
        Some(dir) => Ok(dir),
        None => app.path().app_data_dir(),
    }
}

/// How often the watcher looks at the file while the window shows.
pub const WATCH_EVERY: Duration = Duration::from_secs(2);

/// Notices the agents' writes: while the window shows, one stat of the file every
/// [`WATCH_EVERY`] (the file is read only when it changed), and nothing at all while it is
/// hidden (the thread waits). The webview says when it shows (`dashboards_watch`); focus also
/// reads at once.
pub struct Watcher {
    shown: Mutex<bool>,
    wake: Condvar,
    /// The looks taken, for the tests.
    looks: std::sync::atomic::AtomicU64,
}

impl Watcher {
    /// Starts the thread: it calls `look` every `every` while shown.
    pub fn start(every: Duration, look: impl Fn() + Send + 'static) -> Arc<Self> {
        let watcher = Arc::new(Self {
            shown: Mutex::new(false),
            wake: Condvar::new(),
            looks: std::sync::atomic::AtomicU64::new(0),
        });
        let weak = Arc::downgrade(&watcher);
        std::thread::Builder::new()
            .name("dashboards-watch".into())
            .spawn(move || {
                while let Some(watcher) = weak.upgrade() {
                    if !watcher.wait(every) {
                        continue;
                    }
                    drop(watcher);
                    look();
                    if let Some(watcher) = weak.upgrade() {
                        watcher
                            .looks
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                }
            })
            .ok();
        watcher
    }

    /// Waits while hidden (no timer at all), then a whole `every` while shown; true when it
    /// should look now (still shown after the wait). Never sooner than `every` after the last.
    fn wait(&self, every: Duration) -> bool {
        let mut shown = self.shown.lock().unwrap_or_else(|p| p.into_inner());
        while !*shown {
            shown = self.wake.wait(shown).unwrap_or_else(|p| p.into_inner());
        }
        let (shown, _) = self
            .wake
            .wait_timeout_while(shown, every, |shown| *shown)
            .unwrap_or_else(|p| p.into_inner());
        *shown
    }

    /// The window shows, or doesn't.
    pub fn set_shown(&self, value: bool) {
        let mut shown = self.shown.lock().unwrap_or_else(|p| p.into_inner());
        if *shown != value {
            *shown = value;
            self.wake.notify_all();
        }
    }

    /// The looks taken so far.
    pub fn looks(&self) -> u64 {
        self.looks.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// The app's watcher, in Tauri's state.
pub struct Watch(pub Arc<Watcher>);

/// Opens the store and hands it to Tauri's state, announcing each change to the UI, and starts
/// the watcher (waiting until the window says it shows).
pub fn install<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let dir = store_dir(app)?;
    let handle = app.handle().clone();
    let store = Arc::new(Dashboards::open(
        dir,
        Box::new(store::unix_ms),
        Some(Box::new(move |view: &View| {
            let _ = handle.emit(CHANGED, view);
        })),
    ));
    let watched = store.clone();
    let watcher = Watcher::start(WATCH_EVERY, move || {
        watched.sync();
    });
    app.manage(store);
    app.manage(Watch(watcher));
    Ok(())
}

/// The window was hidden (closed to the background), or came back with focus: the watcher stops,
/// or reads at once and starts again.
pub fn window_shown<R: Runtime>(app: &tauri::AppHandle<R>, shown: bool) {
    if let Some(watch) = app.try_state::<Watch>() {
        watch.0.set_shown(shown);
    }
    if shown && let Some(store) = app.try_state::<Arc<Dashboards>>() {
        let store = store.inner().clone();
        tauri::async_runtime::spawn_blocking(move || store.sync());
    }
}

/// rlx is quitting: Cmd-Q, the Dock's Quit, a logout or a restart (on macOS each ends in
/// `RunEvent::Exit`), and a plain SIGTERM or Ctrl-C, which rlx turns into that quit
/// (src/signals.rs). A file removed outside rlx while the window was hidden, which no look has
/// seen, is put back now; otherwise what the app kept would go with the process. One stat while
/// the file is there. (A crash or a SIGKILL ends the process without that event.)
pub fn put_back_on_exit<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(store) = app.try_state::<Arc<Dashboards>>() {
        store.sync();
    }
}

/// The whole store, as the UI shows it.
#[tauri::command]
pub async fn dashboards_read<R: Runtime>(app: tauri::AppHandle<R>) -> Result<View, String> {
    // An agent's write the watcher hasn't seen yet (the window was hidden) shows at once.
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Arc<Dashboards>>();
        store.sync();
        store.view()
    })
    .await
    .map_err(|e| e.to_string())
}

/// One change, as the person using the app. A refusal is one calm sentence.
#[tauri::command]
pub async fn dashboards_apply<R: Runtime>(
    app: tauri::AppHandle<R>,
    op: Op,
) -> Result<Applied, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Arc<Dashboards>>().apply(op, &Actor::User)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The webview shows, or is hidden (its `visibilitychange`): the watcher looks only while it
/// shows. Coming back, it reads at once.
#[tauri::command]
pub fn dashboards_watch<R: Runtime>(app: tauri::AppHandle<R>, visible: bool) {
    window_shown(&app, visible);
}
