//! The dashboards store: every dashboard and widget instance in ONE versioned JSON file,
//! `dashboards.json` in the app's own data dir. It knows nothing of Tauri: the UI reaches it
//! through two commands (../mod.rs) and the agents' tools will call [`Dashboards::apply`] as an
//! agent [`Actor`].
//!
//! - **One gate.** Every change is an [`Op`]. It runs on a copy; the copy is checked (names, caps,
//!   the spec validator, the catalog's schemas) and written whole, atomically (a temp file in the
//!   same dir, synced, then renamed over the old one). A refused op writes nothing.
//! - **The user's confirm.** An agent can ask to delete a dashboard or a widget
//!   (`request_delete`); only the app's own `resolve_pending` does it. Deleting, discarding,
//!   timers' state and the migration are the person's alone ([`AGENT_OPS`]).
//! - **A file it can't read** is never written over: it is renamed to `dashboards.json.bad-<ms>`,
//!   the store starts empty, and the view's `notice` says so once.
//! - **Many processes.** The app and any number of agents' tool servers (`rlx mcp`) write the
//!   same file. Every write takes an advisory lock on `dashboards.json.lock` beside it, reads the
//!   file again under the lock, applies the op to what it read and writes it back, so no change
//!   is ever lost. The file counts its writes (`rev`), whoever made them. [`Dashboards::sync`]
//!   notices another process's write (the app's watcher calls it) and announces it.
//! - **Only the app makes the file.** It makes it when it opens, and puts it back at once when it
//!   finds it gone. A tool server that finds no file refuses ([`NOT_THERE`]) and makes nothing: a
//!   store it made would hold only its own change, and the app would then take that in.

use super::catalog;
use super::spec::{self, SpecError, error_line, is_control, js_trim};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::collections::BTreeMap;
use std::hash::{BuildHasher, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const STORE_VERSION: u32 = 1;
pub const FILE_NAME: &str = "dashboards.json";
/// The advisory lock every writer takes, beside the file. Never removed: removing a lock file
/// another process has open would let two writers in at once.
pub const LOCK_NAME: &str = "dashboards.json.lock";
/// How long a write waits for other processes' writes to finish.
const LOCK_WAIT: Duration = Duration::from_secs(10);
pub const MAX_DASHBOARDS: usize = 50;
pub const MAX_WIDGETS: usize = 200;
pub const MAX_PENDING: usize = 100;
/// A widget's spec, serialized. (The spec validator's own limit is lower: 16 KB.)
pub const MAX_SPEC_BYTES: usize = 64 * 1024;
/// The whole file, as written.
pub const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
/// A dashboard's name, in characters.
pub const MAX_NAME: usize = 60;
/// An agent's label, in characters.
pub const MAX_LABEL: usize = 64;
/// The data an agent pushes to a widget, as `JSON.stringify` writes it.
pub const MAX_DATA_BYTES: usize = 64 * 1024;
/// How deep pushed data may nest (an array or object in another counts one more). The file
/// holds it four levels down, and serde_json reads at most 128 levels: this keeps far clear.
pub const MAX_DATA_DEPTH: usize = 32;

/// The ops an agent may send. Everything else is the person's, in the app.
pub const AGENT_OPS: [&str; 11] = [
    "create_dashboard",
    "rename_dashboard",
    "clone_dashboard",
    "add_widget",
    "update_widget",
    "place_widget",
    "unplace_widget",
    "move_widget",
    "resize_widget",
    "request_delete",
    "push_data",
];

pub const AGENT_REFUSED: &str = "Only the person using the app can do that.";
pub const BAD_LABEL: &str =
    "An agent's label is 1 to 64 letters, digits, dots, dashes or underscores.";
/// The file is there but couldn't be opened: it is left as it is, and nothing is written.
pub const UNREADABLE: &str = "rlx couldn't open your dashboards file, so it left it as it is and won't change it. Check the file's permissions, then restart rlx.";
pub const READ_ONLY: &str =
    "rlx couldn't set the unreadable dashboards file aside, so it won't write over it.";
const NO_DASHBOARD: &str = "That dashboard isn't there any more.";
const NO_WIDGET: &str = "That widget isn't there any more.";
const NO_REQUEST: &str = "That request isn't there any more.";
const NOT_ON_IT: &str = "That widget isn't on this dashboard.";
pub const BUSY: &str =
    "Another rlx process is still saving your dashboards. Try again in a moment.";
/// Another process left a file this rlx can't read (a newer rlx's, or one edited by hand).
pub const CHANGED_UNREADABLE: &str = "Your dashboards file was changed in a way this rlx can't read, so it won't write over it. Restart rlx to set it aside.";
pub const NOT_PUSHED: &str = "Only a widget whose source is pushed takes pushed data.";
pub const NOT_CREATOR: &str = "Only the agent that made this widget can push its data.";
pub const DATA_TOO_LARGE: &str = "That data is over 64 KB, so it wasn't saved.";
pub const DATA_TOO_DEEP: &str = "That data nests deeper than 32 levels (arrays and objects inside each other), so it wasn't saved.";
/// The app found the file gone (another program moved or deleted it) and wrote what it had back.
pub const PUT_BACK: &str = "Your dashboards file was moved or deleted outside rlx, so rlx saved your dashboards to it again. To start fresh, quit rlx before you remove it.";
/// The app found the file gone and couldn't write it back yet: it keeps what it had, and tries
/// again at its next look and the next change (which waits until it can).
pub const VANISHED: &str = "Your dashboards file was moved or deleted outside rlx, and rlx couldn't put it back yet. It still shows your dashboards and will try again.";
/// A change the app refuses while it couldn't put the file back ([`VANISHED`]): its write would
/// go to the same place.
pub const VANISHED_CHANGE: &str = "Your dashboards file was moved or deleted outside rlx, and rlx couldn't put it back yet, so that change wasn't made. It will try again.";
/// The tool server found no file: only the app makes one, so it refuses and writes nothing.
pub const NOT_THERE: &str = "Your dashboards file isn't there. Open rlx and it will put it back.";
/// The last check before a write: what would be written must read back.
pub const WOULD_NOT_READ_BACK: &str =
    "That change would leave a dashboards file rlx can't read back, so it wasn't made.";

// ---- the file's shape ------------------------------------------------------------------------

/// Who made a change: the person in the app, or a fleet agent by its label.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Actor {
    User,
    Agent(String),
}

impl Actor {
    /// An agent by its label: 1 to 64 letters, digits, `.`, `_` or `-`.
    pub fn agent(label: &str) -> Result<Self, String> {
        let ok = (1..=MAX_LABEL).contains(&label.len())
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        if ok {
            Ok(Self::Agent(label.to_owned()))
        } else {
            Err(BAD_LABEL.into())
        }
    }

    /// "user" or "agent:<label>".
    pub fn parse(text: &str) -> Result<Self, String> {
        match text {
            "user" => Ok(Self::User),
            _ => match text.strip_prefix("agent:") {
                Some(label) => Self::agent(label),
                None => Err(BAD_LABEL.into()),
            },
        }
    }

    pub fn is_agent(&self) -> bool {
        matches!(self, Self::Agent(_))
    }
}

impl std::fmt::Display for Actor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::User => f.write_str("user"),
            Self::Agent(label) => write!(f, "agent:{label}"),
        }
    }
}

impl Serialize for Actor {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Actor {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::parse(&text).map_err(serde::de::Error::custom)
    }
}

/// A tile's size: one column, two, or the whole row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Size {
    S,
    M,
    L,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Placement {
    pub widget_id: String,
    pub order: u32,
    pub size: Size,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dashboard {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
    pub placements: Vec<Placement>,
}

/// A widget's body: a built-in by its catalog id, config and state, or a declarative spec.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Body {
    Builtin {
        #[serde(rename = "type")]
        widget_type: String,
        config: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<Value>,
    },
    Declarative {
        spec: Value,
        /// A pushed widget's data: `{ "data": …, "pushedAt": "…Z" }`, from its creator's
        /// `push_data`. Absent until the first push.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<Value>,
    },
}

/// Is this spec's source `pushed` (its data comes from its creator's `push_data`)?
pub fn is_pushed(spec: &Value) -> bool {
    spec.get("source")
        .and_then(|source| source.get("kind"))
        .and_then(Value::as_str)
        == Some("pushed")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Widget {
    pub id: String,
    #[serde(flatten)]
    pub body: Body,
    pub created_at: String,
    pub created_by: Actor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingAction {
    DeleteDashboard,
    DeleteWidget,
}

/// An action waiting on the user's confirm in the app.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pending {
    pub id: String,
    pub action: PendingAction,
    pub target: String,
    pub requested_by: Actor,
    pub requested_at: String,
}

/// The file, version 1.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoreFile {
    pub version: u32,
    /// Counts the file's writes, whoever made them (the app, or an agent's tool server): each
    /// write has its own. A file without one (written before it was kept) reads as 0.
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub migrated: bool,
    #[serde(default)]
    pub dashboards: Vec<Dashboard>,
    #[serde(default)]
    pub widgets: Vec<Widget>,
    #[serde(default)]
    pub pending: Vec<Pending>,
}

impl Default for StoreFile {
    fn default() -> Self {
        Self {
            version: STORE_VERSION,
            rev: 0,
            migrated: false,
            dashboards: vec![],
            widgets: vec![],
            pending: vec![],
        }
    }
}

/// What the UI reads: the file, its rev, the stored widgets that fail today's checks (never run;
/// their tiles say why) and the one-time notice.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct View {
    pub version: u32,
    /// Higher for every change this process sees, its own or another's: the file's write count,
    /// plus one, plus each change to the notice this launch (said, cleared or OK'd: none writes
    /// anything).
    pub rev: u64,
    pub migrated: bool,
    pub dashboards: Vec<Dashboard>,
    pub widgets: Vec<Widget>,
    pub pending: Vec<Pending>,
    pub problems: BTreeMap<String, String>,
    pub notice: Option<String>,
}

// ---- the ops ---------------------------------------------------------------------------------

/// A present key's value, null included (serde's default would read null as absent).
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

/// A new widget.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NewWidget {
    Builtin {
        #[serde(rename = "type")]
        widget_type: String,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        config: Option<Value>,
    },
    Declarative {
        spec: Value,
    },
}

/// One of the old Dashboard's widgets, for the one-time migration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LegacyWidget {
    #[serde(rename = "type")]
    pub widget_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<Value>,
}

/// Every change to the store (src/core/dashboards/types.ts's DashboardOp).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    CreateDashboard {
        name: String,
    },
    RenameDashboard {
        id: String,
        name: String,
    },
    /// Copies the placements. The widgets are shared, unless `duplicate_widgets`: then each placed
    /// widget is copied too (new ids, fresh state).
    CloneDashboard {
        id: String,
        name: String,
        duplicate_widgets: bool,
    },
    /// Its widgets stay in the store.
    DeleteDashboard {
        id: String,
    },
    /// Makes a widget, and places it at the end of `dashboard_id` when given.
    AddWidget {
        widget: NewWidget,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dashboard_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<Size>,
    },
    /// A built-in's new config (its state starts fresh) or a declarative widget's new spec.
    UpdateWidget {
        id: String,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        config: Option<Value>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        spec: Option<Value>,
    },
    /// A built-in's own state; null clears it.
    SetWidgetState {
        id: String,
        #[serde(default)]
        state: Value,
    },
    /// Removes the widget from the store and from every dashboard.
    DiscardWidget {
        id: String,
    },
    PlaceWidget {
        dashboard_id: String,
        widget_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<Size>,
    },
    /// Off this dashboard; the widget stays in the store.
    UnplaceWidget {
        dashboard_id: String,
        widget_id: String,
    },
    MoveWidget {
        dashboard_id: String,
        widget_id: String,
        to: i64,
    },
    ResizeWidget {
        dashboard_id: String,
        widget_id: String,
        size: Size,
    },
    /// Asks the person to confirm a delete in the app.
    RequestDelete {
        action: PendingAction,
        target: String,
    },
    /// A pushed widget's new data, from the agent that made it.
    PushData {
        id: String,
        #[serde(default)]
        data: Value,
    },
    /// The app's Delete (`confirm`) or Keep: the only way a requested delete happens.
    ResolvePending {
        id: String,
        confirm: bool,
    },
    /// Once: the old Dashboard's widgets, in order, into a dashboard named "Main".
    Migrate {
        widgets: Vec<LegacyWidget>,
    },
    /// The notice was shown.
    AckNotice,
}

impl Op {
    /// The op's wire name.
    pub fn name(&self) -> &'static str {
        match self {
            Self::CreateDashboard { .. } => "create_dashboard",
            Self::RenameDashboard { .. } => "rename_dashboard",
            Self::CloneDashboard { .. } => "clone_dashboard",
            Self::DeleteDashboard { .. } => "delete_dashboard",
            Self::AddWidget { .. } => "add_widget",
            Self::UpdateWidget { .. } => "update_widget",
            Self::SetWidgetState { .. } => "set_widget_state",
            Self::DiscardWidget { .. } => "discard_widget",
            Self::PlaceWidget { .. } => "place_widget",
            Self::UnplaceWidget { .. } => "unplace_widget",
            Self::MoveWidget { .. } => "move_widget",
            Self::ResizeWidget { .. } => "resize_widget",
            Self::RequestDelete { .. } => "request_delete",
            Self::PushData { .. } => "push_data",
            Self::ResolvePending { .. } => "resolve_pending",
            Self::Migrate { .. } => "migrate",
            Self::AckNotice => "ack_notice",
        }
    }
}

/// An applied op: the new view, and the id it made (a dashboard, a widget or a request).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Applied {
    pub view: View,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

// ---- time and ids ----------------------------------------------------------------------------

/// Milliseconds since the Unix epoch, now.
pub fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// RFC 3339 in UTC with milliseconds: 2026-12-08T09:30:00.000Z (what JavaScript's
/// `toISOString` gives).
pub fn timestamp(ms: u64) -> String {
    let days = (ms / 86_400_000) as i64;
    let rest = ms % 86_400_000;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

const ID_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A new id: the prefix and 10 random lowercase base32 characters, none the store has.
fn new_id(prefix: &str, taken: impl Fn(&str) -> bool) -> String {
    loop {
        let mut hasher = std::hash::RandomState::new().build_hasher();
        hasher.write_u64(ID_COUNTER.fetch_add(1, Ordering::Relaxed));
        hasher.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos()),
        );
        let mut bits = hasher.finish();
        let mut id = String::with_capacity(prefix.len() + 11);
        id.push_str(prefix);
        id.push('_');
        for _ in 0..10 {
            id.push(char::from(ID_ALPHABET[(bits & 31) as usize]));
            bits >>= 5;
        }
        if !taken(&id) {
            return id;
        }
    }
}

// ---- checks ----------------------------------------------------------------------------------

/// A dashboard's name, trimmed, or why it can't be one. `except` is the dashboard being renamed.
fn check_name(file: &StoreFile, raw: &str, except: Option<&str>) -> Result<String, String> {
    let name = js_trim(raw);
    if name.is_empty() {
        return Err("A dashboard needs a name.".into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!(
            "A dashboard's name can be at most {MAX_NAME} characters."
        ));
    }
    // The validator's controls, tab and newline, and for a name also the C1 controls and the
    // line and paragraph separators.
    if name.chars().any(|c| {
        is_control(c)
            || matches!(
                c,
                '\n' | '\t' | '\u{80}'..='\u{9f}' | '\u{2028}' | '\u{2029}'
            )
    }) {
        return Err("A dashboard's name can't contain control characters.".into());
    }
    let lower = name.to_lowercase();
    if file
        .dashboards
        .iter()
        .any(|d| Some(d.id.as_str()) != except && d.name.to_lowercase() == lower)
    {
        return Err(format!("There's already a dashboard called “{name}”."));
    }
    Ok(name.to_owned())
}

/// A spec the store keeps: under 64 KB, then through the validator.
fn check_spec(spec: &Value) -> Result<(), String> {
    // Measured as the app's JSON.stringify writes it, as the validator's 16 KB is.
    if spec::json_len(spec) > MAX_SPEC_BYTES {
        return Err("That widget's description is over 64 KB.".into());
    }
    spec::validate_spec(spec).map_err(|errors| {
        format!(
            "The widget description isn't valid: {}",
            error_line(&errors)
        )
    })
}

/// A built-in's config with its defaults, or why not.
fn check_builtin(widget_type: &str, config: Option<&Value>) -> Result<Value, String> {
    let Some(entry) = catalog::entry(widget_type) else {
        return Err(format!(
            "There's no built-in widget called “{widget_type}”."
        ));
    };
    catalog::check_config(widget_type, config).map_err(|errors| {
        format!(
            "The {} settings aren't valid: {}",
            entry.title,
            error_line(&errors)
        )
    })
}

/// Why a stored widget fails today's checks, if it does.
fn problem(widget: &Widget) -> Option<String> {
    let errors: Vec<SpecError> = match &widget.body {
        Body::Builtin {
            widget_type,
            config,
            state,
        } => match catalog::check_config(widget_type, Some(config)) {
            Err(errors) => errors,
            Ok(_) => catalog::check_state(widget_type, state.as_ref()),
        },
        Body::Declarative { spec, .. } => spec::validate_spec(spec).err().unwrap_or_default(),
    };
    (!errors.is_empty()).then(|| error_line(&errors))
}

fn default_size(body: &Body) -> Size {
    match body {
        Body::Builtin { widget_type, .. } => {
            match catalog::entry(widget_type).map(|e| e.size.as_str()) {
                Some("s") => Size::S,
                Some("l") => Size::L,
                _ => Size::M,
            }
        }
        Body::Declarative { .. } => Size::M,
    }
}

// ---- the store -------------------------------------------------------------------------------

type Clock = Box<dyn Fn() -> u64 + Send + Sync>;
type OnChange = Box<dyn Fn(&View) + Send + Sync>;

struct Inner {
    /// The file as last read or written, made consistent ([`tidy`]).
    file: StoreFile,
    /// Changes to the notice this launch (said, cleared or OK'd). Each changes the view but
    /// writes nothing, so each raises the view's rev ([`view_of`]): a listener that takes only a
    /// newer view (the page does) sees it at once.
    notice_changes: u64,
    problems: BTreeMap<String, String>,
    notice: Option<String>,
    /// Set when the file couldn't be opened, or couldn't be set aside: nothing is written then,
    /// and every change is refused with this sentence.
    read_only: Option<&'static str>,
    /// The file's size, time and identity when it was last read or written: the watcher's cheap
    /// test for another process's write ([`Dashboards::sync`]). None while there is no file: the
    /// app then tries to put it back at each look.
    seen: Option<Signature>,
}

/// What opening the store does with a file this rlx can't read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnUnreadable {
    /// The app, holding the lock: set it aside, start fresh, and say so.
    SetAside,
    /// The app, while another process holds the lock: leave it (setting it aside unlocked could
    /// rename a writer's fresh file) and say so ([`CHANGED_UNREADABLE`]).
    Say,
    /// The agents' tool server: leave it, say nothing (the notice is the app's).
    Leave,
}

/// The store. One per process; in the app, the UI's commands and the watcher share it, and each
/// agent's tool server has its own on the same file.
pub struct Dashboards {
    path: PathBuf,
    /// The app's store, which makes the file (when it opens, and again at once when it finds it
    /// gone) and sets a file it can't read aside when it opens (and only then); the tool server's
    /// does neither.
    set_aside: bool,
    /// How long a write waits for the lock ([`LOCK_WAIT`]).
    lock_wait: Duration,
    now: Clock,
    on_change: Option<OnChange>,
    inner: Mutex<Inner>,
}

/// What an op did to the copy.
enum Outcome {
    /// Write the copy; the op made this id, if any.
    Write(Option<String>),
    /// Nothing changed (a request already waiting, a migration already done).
    Same(Option<String>),
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A file's size, modification time and (on Unix) inode: each write renames a new file over
/// the old one, so a write by any process changes it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Signature {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    inode: u64,
}

fn signature(path: &Path) -> Option<Signature> {
    let meta = std::fs::metadata(path).ok()?;
    Some(Signature {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        inode: std::os::unix::fs::MetadataExt::ino(&meta),
    })
}

#[cfg(test)]
thread_local! {
    /// The tests' way in between open's read and its stat, where another process's write can
    /// land.
    pub(super) static AFTER_OPEN_READ: std::cell::Cell<Option<fn(&Path)>> =
        const { std::cell::Cell::new(None) };
    /// The tests' way in between the temp file's write and its link where there was no file,
    /// where another program can move a file in.
    pub(super) static BEFORE_LINK: std::cell::Cell<Option<fn(&Path)>> =
        const { std::cell::Cell::new(None) };
    /// The tests' stand-in for a filesystem without hard links.
    pub(super) static LINK: std::cell::Cell<Option<Link>> = const { std::cell::Cell::new(None) };
}

/// How a file is hard-linked ([`link`]).
#[cfg(test)]
type Link = fn(&Path, &Path) -> std::io::Result<()>;

/// The advisory lock on [`LOCK_NAME`], held until dropped (closing the file releases it).
struct FileLock(#[allow(dead_code)] std::fs::File);

/// Takes the lock beside `path`: exclusive for a write, shared for a read. Waits up to `wait`
/// for other processes' writes to finish (each holds it for one write: milliseconds). When the
/// dir is gone, the app (`make_dir`) makes it again; the tool server never does: [`NOT_THERE`].
fn lock_beside(
    path: &Path,
    exclusive: bool,
    wait: Duration,
    make_dir: bool,
) -> Result<FileLock, String> {
    let failed = |e: std::io::Error| {
        let what = if exclusive { "save" } else { "read" };
        format!("rlx couldn't {what} your dashboards: {e}")
    };
    let open = || {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_file_name(LOCK_NAME))
    };
    let file = match open() {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !make_dir => {
            return Err(NOT_THERE.into());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let dir = path.parent().unwrap_or(Path::new("."));
            std::fs::create_dir_all(dir).map_err(failed)?;
            open().map_err(failed)?
        }
        Err(e) => return Err(failed(e)),
    };
    let start = Instant::now();
    let mut pause = Duration::from_millis(1);
    loop {
        let tried = if exclusive {
            file.try_lock()
        } else {
            file.try_lock_shared()
        };
        match tried {
            Ok(()) => return Ok(FileLock(file)),
            Err(std::fs::TryLockError::WouldBlock) if start.elapsed() < wait => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(4));
            }
            Err(std::fs::TryLockError::WouldBlock) => return Err(BUSY.into()),
            Err(std::fs::TryLockError::Error(e)) => return Err(failed(e)),
        }
    }
}

/// The file as it is on disk now: None when there is none, an error when it can't be read or
/// isn't a store this rlx reads.
fn read_file(path: &Path) -> Result<Option<StoreFile>, &'static str> {
    match std::fs::read(path) {
        Ok(bytes) => parse(&bytes).map(Some).ok_or(CHANGED_UNREADABLE),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(UNREADABLE),
    }
}

/// Sets the notice. A change raises the view's rev ([`Inner::notice_changes`]); true when it
/// changed.
fn set_notice(inner: &mut Inner, notice: Option<String>) -> bool {
    if inner.notice == notice {
        return false;
    }
    inner.notice = notice;
    inner.notice_changes += 1;
    true
}

/// How deep `value` nests: 0 for a number, string, bool or null; one more for each array or
/// object around it.
pub fn depth(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(depth).max().unwrap_or(0),
        Value::Object(map) => 1 + map.values().map(depth).max().unwrap_or(0),
        _ => 0,
    }
}

/// The file as a write writes it. Whatever an op let through, it is refused when it wouldn't
/// read back (serde_json reads at most 128 levels deep, for one): the next process to open it
/// would set it aside, and the person would see nothing.
pub(super) fn encode(file: &StoreFile) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec_pretty(file)
        .map_err(|e| format!("rlx couldn't save your dashboards: {e}"))?;
    if parse(&bytes).is_none() {
        return Err(WOULD_NOT_READ_BACK.into());
    }
    Ok(bytes)
}

fn parse(bytes: &[u8]) -> Option<StoreFile> {
    serde_json::from_slice::<StoreFile>(bytes)
        .ok()
        .filter(|f| f.version == STORE_VERSION)
}

impl Dashboards {
    /// Opens (or starts) the store in `dir`, as the app: a file this rlx can't read is set
    /// aside, with a notice, and a file that isn't there is made (an empty store), so an agent's
    /// tool server always finds one. `now` gives milliseconds since the epoch; `on_change` hears
    /// every change, whoever made it, after it is written.
    pub fn open(dir: PathBuf, now: Clock, on_change: Option<OnChange>) -> Self {
        Self::open_as(dir, now, on_change, true)
    }

    /// Opens the store as the agents' tool server: a file this rlx can't read is never set
    /// aside or written over (setting it aside, and saying so, is the app's), so every read and
    /// write is refused until it reads again. It never makes the file, its dir or a temp file:
    /// while there is none, every read and write is refused ([`NOT_THERE`]) until the app puts
    /// it back.
    pub fn open_for_tools(dir: PathBuf, now: Clock) -> Self {
        Self::open_as(dir, now, None, false)
    }

    fn open_as(dir: PathBuf, now: Clock, on_change: Option<OnChange>, set_aside: bool) -> Self {
        if set_aside {
            let _ = std::fs::create_dir_all(&dir);
        }
        let path = dir.join(FILE_NAME);
        // Tried once, never waited for: the app's window waits on this. Under the lock no other
        // process is writing, so a temp file is a crashed write's; while another holds it, the
        // temp files and an unreadable file are left for the next open.
        let lock = lock_beside(&path, true, Duration::ZERO, set_aside);
        let busy = matches!(&lock, Err(why) if why == BUSY);
        if lock.is_ok() {
            remove_temps(&dir);
        }
        let on_unreadable = match (set_aside, busy) {
            (false, _) => OnUnreadable::Leave,
            (true, true) => OnUnreadable::Say,
            (true, false) => OnUnreadable::SetAside,
        };
        // While another process holds the lock, it can rename its write over the file between
        // the read and a stat: the stat comes first then, so that write reads as a change at the
        // next sync rather than as what this process already has. (With the lock it comes after:
        // the app may have set the file aside.)
        let seen_first = busy.then(|| signature(&path));
        let (mut file, notice, read_only) = load(&path, now(), on_unreadable);
        #[cfg(test)]
        if let Some(write) = AFTER_OPEN_READ.take() {
            write(&path);
        }
        let mut seen = seen_first.unwrap_or_else(|| signature(&path));
        tidy(&mut file);
        // The app, holding the lock, with no file (a first run, or one it just set aside): it
        // makes one now, before its window shows. While another process holds the lock, its first
        // look does ([`Dashboards::sync`]).
        if set_aside
            && lock.is_ok()
            && read_only.is_none()
            && seen.is_none()
            && make_file(&path, &file) == Ok(true)
        {
            seen = signature(&path);
        }
        drop(lock);
        let problems = problems(&file);
        Self {
            path,
            set_aside,
            lock_wait: LOCK_WAIT,
            now,
            on_change,
            inner: Mutex::new(Inner {
                file,
                notice_changes: 0,
                problems,
                notice,
                read_only,
                seen,
            }),
        }
    }

    /// Where the file is.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// This store, waiting `wait` for the lock instead (the tests' busy case).
    #[cfg(test)]
    pub fn with_lock_wait(mut self, wait: Duration) -> Self {
        self.lock_wait = wait;
        self
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn view(&self) -> View {
        view_of(&self.lock())
    }

    /// Reads the file again if another process wrote it since this one last read or wrote it
    /// (its size, time or inode changed: one stat), and announces the change. True when there
    /// was one. A file this rlx can't read now is left for the next write to refuse. In the app,
    /// a file that isn't there is put back ([`Self::read_fresh`]), and tried again at each call
    /// until it is.
    pub fn sync(&self) -> bool {
        let now = signature(&self.path);
        if self.lock().seen == now && !(self.set_aside && now.is_none()) {
            return false;
        }
        self.reload()
    }

    /// Reads the file again under the shared lock and announces a change. True when there was
    /// one.
    pub fn reload(&self) -> bool {
        self.read_fresh().unwrap_or(false)
    }

    /// [`Self::reload`], saying why when the file can't be read now (the lock held too long, a
    /// file this rlx can't read, or none at all in the tool server). The agents' tools read so
    /// before they answer, and refuse rather than answer from an old or empty copy. The tool
    /// server reads under the shared lock; the app under the exclusive one, since a read that
    /// finds the file gone writes it back.
    pub fn read_fresh(&self) -> Result<bool, String> {
        let (read, view) = {
            let mut inner = self.lock();
            if let Some(why) = inner.read_only {
                return Err(why.into());
            }
            let notices = inner.notice_changes;
            let read = self
                .lock_file(&mut inner, self.set_aside)
                .and_then(|_lock| self.reread(&mut inner).map_err(String::from));
            // A notice that changed is announced even when the read is refused.
            let changed = read == Ok(true) || inner.notice_changes != notices;
            (read, changed.then(|| view_of(&inner)))
        };
        if let (Some(view), Some(on_change)) = (&view, &self.on_change) {
            on_change(view);
        }
        read
    }

    /// Takes the lock beside the file (the exclusive one for a write, and for any in the app).
    /// When the app can't because its dir or the lock file can't be made again, with the file
    /// gone, it can't put the file back yet either: it says so ([`VANISHED`]), as when the
    /// write itself fails, and the next look tries again.
    fn lock_file(&self, inner: &mut Inner, exclusive: bool) -> Result<FileLock, String> {
        lock_beside(&self.path, exclusive, self.lock_wait, self.set_aside).inspect_err(|e| {
            if self.set_aside
                && e != BUSY
                && inner.file != StoreFile::default()
                && signature(&self.path).is_none()
            {
                set_notice(inner, Some(VANISHED.into()));
            }
        })
    }

    /// Takes in the file as it is on disk (under the lock; the exclusive one in the app). True
    /// when the view changed. Its rev never goes back: a file whose count is lower (edited by
    /// hand, or written by an rlx before the count) gets a higher one. A file that isn't there is
    /// never taken as an empty store: the tool server refuses ([`NOT_THERE`]), and the app puts
    /// back what it has ([`Self::put_back`]).
    fn reread(&self, inner: &mut Inner) -> Result<bool, &'static str> {
        self.read_or_put_back(inner, true)
    }

    /// [`Self::reread`]; `again` when a file that came back while it was being put back (see
    /// [`Self::put_back`]) may be put back once more if it's gone again.
    fn read_or_put_back(&self, inner: &mut Inner, again: bool) -> Result<bool, &'static str> {
        inner.seen = signature(&self.path);
        let read = read_file(&self.path);
        // The app said it couldn't put the file back and would try again, but a file this rlx
        // can't read is there now: it says that instead (it won't write over it).
        if read == Err(CHANGED_UNREADABLE) && inner.notice.as_deref() == Some(VANISHED) {
            set_notice(inner, Some(CHANGED_UNREADABLE.into()));
        }
        let read = read?;
        // It reads again, or it's gone: either way the notice that it couldn't be read goes.
        let unsaid = inner.notice.as_deref() == Some(CHANGED_UNREADABLE) && set_notice(inner, None);
        let Some(mut file) = read else {
            if !self.set_aside {
                return Err(NOT_THERE);
            }
            return Ok(self.put_back(inner, again)? || unsaid);
        };
        // A file is there again: the notice that rlx couldn't put it back no longer holds.
        let back = inner.notice.as_deref() == Some(VANISHED) && set_notice(inner, None);
        tidy(&mut file);
        Ok(self.take_in(inner, file)? || unsaid || back)
    }

    /// The app, under the exclusive lock, found no file: another program moved or deleted it
    /// (or this is a first run whose open couldn't take the lock). It writes what it has back at
    /// once, and says so once if that was anything (an empty store is made quietly). If it can't
    /// yet, what it has stays, it says that ([`VANISHED`]), and it tries again at the next look
    /// and the next change. A file another program moved there since the look found none (a
    /// restore, a sync tool) is never written over: it's read instead. True when the view
    /// changed.
    fn put_back(&self, inner: &mut Inner, again: bool) -> Result<bool, &'static str> {
        let made = make_file(&self.path, &inner.file);
        if made == Ok(false) && again {
            return self.read_or_put_back(inner, false);
        }
        // (A file that came back, went and came back again in those few milliseconds is left
        // for the next look, which reads it: until then the app says it couldn't put it back.)
        let saved = made == Ok(true);
        if saved {
            inner.seen = signature(&self.path);
        }
        let notice = if saved { PUT_BACK } else { VANISHED };
        Ok(inner.file != StoreFile::default() && set_notice(inner, Some(notice.into())))
    }

    fn take_in(&self, inner: &mut Inner, mut file: StoreFile) -> Result<bool, &'static str> {
        if file == inner.file {
            return Ok(false);
        }
        file.rev = file.rev.max(inner.file.rev + 1);
        inner.problems = problems(&file);
        inner.file = file;
        Ok(true)
    }

    /// Applies one op as `actor`: checked, written atomically, then announced. A refusal is one
    /// calm sentence, and nothing is written.
    pub fn apply(&self, op: Op, actor: &Actor) -> Result<Applied, String> {
        // `Actor::Agent` can be built directly: its label is checked here, before anything runs,
        // so a label the file couldn't read back is never written.
        if let Actor::Agent(label) = actor {
            Actor::agent(label)?;
        }
        if actor.is_agent() && !AGENT_OPS.contains(&op.name()) {
            return Err(AGENT_REFUSED.into());
        }
        if matches!(op, Op::AckNotice) {
            let view = {
                let mut inner = self.lock();
                if !set_notice(&mut inner, None) {
                    return Ok(Applied {
                        view: view_of(&inner),
                        id: None,
                    });
                }
                view_of(&inner)
            };
            if let Some(on_change) = &self.on_change {
                on_change(&view);
            }
            return Ok(Applied { view, id: None });
        }
        self.apply_with(actor, |_| Ok(vec![op]))
    }

    /// Applies the ops `build` makes from the file as it is now (read again under the lock, so
    /// an edit built on the current value, such as an agent's partial config, loses nothing),
    /// all or none, in one write. The id is the first one an op made.
    pub fn apply_with(
        &self,
        actor: &Actor,
        build: impl FnOnce(&StoreFile) -> Result<Vec<Op>, String>,
    ) -> Result<Applied, String> {
        if let Actor::Agent(label) = actor {
            Actor::agent(label)?;
        }
        let mut announce = None;
        let result = {
            let mut inner = self.lock();
            self.write_locked(&mut inner, actor, build, &mut announce)
        };
        if let (Some(view), Some(on_change)) = (announce, &self.on_change) {
            on_change(&view);
        }
        result
    }

    fn write_locked(
        &self,
        inner: &mut Inner,
        actor: &Actor,
        build: impl FnOnce(&StoreFile) -> Result<Vec<Op>, String>,
        announce: &mut Option<View>,
    ) -> Result<Applied, String> {
        if let Some(why) = inner.read_only {
            return Err(why.into());
        }
        // Another process's write since this one last looked is taken in (and announced, even
        // if the op is then refused), so the op applies to the file as it is. In the app, a file
        // that's gone is put back first, whatever the op then does.
        let notices = inner.notice_changes;
        let lock = self.lock_file(inner, true);
        let read = match &lock {
            Ok(_) => self.reread(inner).map_err(String::from),
            Err(e) => Err(e.clone()),
        };
        if read == Ok(true) || inner.notice_changes != notices {
            *announce = Some(view_of(inner));
        }
        // The app couldn't put the file back ([`VANISHED`]): the change would go to the same
        // place, so it waits too, and the person reads why.
        let vanished = self.set_aside && inner.notice.as_deref() == Some(VANISHED);
        match read {
            Err(e) if e == BUSY || !vanished => return Err(e),
            Err(_) => return Err(VANISHED_CHANGE.into()),
            Ok(_) if vanished => return Err(VANISHED_CHANGE.into()),
            Ok(_) => {}
        }
        let ops = build(&inner.file)?;
        if actor.is_agent() && ops.iter().any(|op| !AGENT_OPS.contains(&op.name())) {
            return Err(AGENT_REFUSED.into());
        }
        let mut file = inner.file.clone();
        let now = timestamp((self.now)());
        let mut made = None;
        let mut wrote = false;
        for op in ops {
            let (write, id) = match run(&mut file, op, actor, &now)? {
                Outcome::Write(id) => (true, id),
                Outcome::Same(id) => (false, id),
            };
            wrote |= write;
            made = made.or(id);
        }
        if !wrote {
            return Ok(Applied {
                view: view_of(inner),
                id: made,
            });
        }
        caps(&inner.file, &file)?;
        file.rev = inner.file.rev + 1;
        let bytes = encode(&file)?;
        // Over 2 MB only refuses a change that makes the file larger: one already over (edited
        // by hand) can still shrink.
        if bytes.len() > MAX_FILE_BYTES
            && serde_json::to_vec_pretty(&inner.file).map_or(0, |b| b.len()) < bytes.len()
        {
            return Err(
                "That change would make the dashboards file larger than 2 MB, so it wasn't made."
                    .into(),
            );
        }
        write_atomically(&self.path, &bytes)
            .map_err(|e| format!("rlx couldn't save your dashboards: {e}"))?;
        // Still under the lock: no other write can come between the rename and this stat.
        inner.seen = signature(&self.path);
        inner.problems = problems(&file);
        inner.file = file;
        let view = view_of(inner);
        *announce = Some(view.clone());
        Ok(Applied { view, id: made })
    }
}

fn view_of(inner: &Inner) -> View {
    View {
        version: inner.file.version,
        rev: inner.file.rev + 1 + inner.notice_changes,
        migrated: inner.file.migrated,
        dashboards: inner.file.dashboards.clone(),
        widgets: inner.file.widgets.clone(),
        pending: inner.file.pending.clone(),
        problems: inner.problems.clone(),
        notice: inner.notice.clone(),
    }
}

fn problems(file: &StoreFile) -> BTreeMap<String, String> {
    file.widgets
        .iter()
        .filter_map(|w| problem(w).map(|p| (w.id.clone(), p)))
        .collect()
}

/// A loaded file made consistent: placements of missing widgets dropped, one per widget,
/// in order, numbered 0, 1, 2…
fn tidy(file: &mut StoreFile) {
    let ids: std::collections::HashSet<String> =
        file.widgets.iter().map(|w| w.id.clone()).collect();
    for dashboard in &mut file.dashboards {
        dashboard.placements.sort_by_key(|p| p.order);
        let mut seen = std::collections::HashSet::new();
        dashboard
            .placements
            .retain(|p| ids.contains(&p.widget_id) && seen.insert(p.widget_id.clone()));
        renumber(&mut dashboard.placements);
    }
}

fn renumber(placements: &mut [Placement]) {
    for (i, placement) in placements.iter_mut().enumerate() {
        placement.order = i as u32;
    }
}

/// A built-in's state across a change to its config: a running timer or pomodoro runs on to the
/// end it had; a stopped one starts afresh from the new config (a pomodoro keeps its count); an
/// alarm keeps whether it is on, and when it last rang; anything else keeps its state.
fn carry_state(widget_type: &str, state: Option<Value>, config: &Value) -> Option<Value> {
    let state = state?;
    let running = state.get("endsAt").is_some_and(|v| !v.is_null());
    match widget_type {
        "timer" if !running => None,
        "pomodoro" if !running => {
            // A whole count however it is written (3, or 3.0 edited by hand), as the TS store's
            // Number(done) reads it.
            let done = state
                .get("done")
                .and_then(Value::as_f64)
                .filter(|d| d.is_finite() && *d > 0.0 && d.fract() == 0.0)
                .map_or(0, |d| d as u64);
            let work = config
                .get("workMinutes")
                .and_then(Value::as_u64)
                .unwrap_or(25);
            (done > 0).then(|| {
                serde_json::json!({ "phase": "focus", "endsAt": null, "remainingSec": work * 60, "done": done })
            })
        }
        _ => Some(state),
    }
}

/// The caps, for what a change makes grow: a file already over one (edited by hand, or a later,
/// lower cap) can still shrink.
fn caps(before: &StoreFile, file: &StoreFile) -> Result<(), String> {
    let grew = |after: usize, was: usize, max: usize| after > max && after > was;
    if grew(
        file.dashboards.len(),
        before.dashboards.len(),
        MAX_DASHBOARDS,
    ) {
        return Err(format!(
            "You have {MAX_DASHBOARDS} dashboards, the most rlx keeps. Delete one first."
        ));
    }
    if grew(file.widgets.len(), before.widgets.len(), MAX_WIDGETS) {
        return Err(format!(
            "rlx keeps at most {MAX_WIDGETS} widgets. Discard one first."
        ));
    }
    if grew(file.pending.len(), before.pending.len(), MAX_PENDING) {
        return Err("Too many requests are waiting for you. Answer some first.".into());
    }
    Ok(())
}

/// Reads the file. One that isn't a store this rlx reads (bad JSON, the wrong shape, a newer
/// version) is set aside (never written over) and the store starts empty, with a notice; if it
/// can't be set aside, the store won't write at all. While another process holds the lock, the
/// app leaves it as it is and says so ([`OnUnreadable::Say`]); the tool server leaves it and says
/// nothing. Either way the store starts empty, and each read and write finds it again and refuses
/// until it reads. One that can't be opened (permissions,
/// another program holding it) is left exactly as it is: the store starts empty and won't write.
fn load(
    path: &Path,
    now_ms: u64,
    on_unreadable: OnUnreadable,
) -> (StoreFile, Option<String>, Option<&'static str>) {
    let text = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return (StoreFile::default(), None, None);
        }
        Err(_) => {
            return (
                StoreFile::default(),
                Some(UNREADABLE.into()),
                Some(UNREADABLE),
            );
        }
    };
    if let Some(file) = parse(&text) {
        return (file, None, None);
    }
    match on_unreadable {
        OnUnreadable::SetAside => {}
        OnUnreadable::Say => return (StoreFile::default(), Some(CHANGED_UNREADABLE.into()), None),
        OnUnreadable::Leave => return (StoreFile::default(), None, None),
    }
    let mut aside = path.with_file_name(format!("{FILE_NAME}.bad-{now_ms}"));
    let mut n = 1;
    while aside.exists() {
        aside = path.with_file_name(format!("{FILE_NAME}.bad-{now_ms}-{n}"));
        n += 1;
    }
    match std::fs::rename(path, &aside) {
        Ok(()) => {
            let name = aside
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let notice = format!(
                "Your dashboards file couldn't be read, so rlx kept it as {name} and started fresh."
            );
            (StoreFile::default(), Some(notice), None)
        }
        Err(_) => (
            StoreFile::default(),
            Some(READ_ONLY.into()),
            Some(READ_ONLY),
        ),
    }
}

/// Temp files a write that never finished left behind.
fn remove_temps(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{FILE_NAME}.tmp-");
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Writes `file` as it is (its rev too) where there is none: the app making the file, or putting
/// it back. Never over a file another program moved there since the look that found none:
/// Ok(false) then, with nothing written.
fn make_file(path: &Path, file: &StoreFile) -> Result<bool, String> {
    let bytes = encode(file)?;
    put(path, &bytes, true).map_err(|e| format!("rlx couldn't save your dashboards: {e}"))
}

/// Writes `bytes` to `path` whole or not at all: a temp file in the same dir, synced, then
/// renamed over the old one.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    put(path, bytes, false).map(drop)
}

/// A hard link (the tests can stand in a filesystem without them).
fn link(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if let Some(link) = LINK.get() {
        return link(from, to);
    }
    std::fs::hard_link(from, to)
}

/// [`write_atomically`]; or, `only_new`, the temp file is linked where there is no file rather
/// than renamed, since a rename would replace one another program moved there in the meantime:
/// Ok(false) then, and the temp goes. A filesystem without hard links (FAT, some network shares)
/// gets the rename.
fn put(path: &Path, bytes: &[u8], only_new: bool) -> std::io::Result<bool> {
    let temp = path.with_file_name(format!(
        "{FILE_NAME}.tmp-{}-{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if !only_new {
            return std::fs::rename(&temp, path).map(|()| true);
        }
        #[cfg(test)]
        if let Some(arrive) = BEFORE_LINK.take() {
            arrive(path);
        }
        match link(&temp, path) {
            Ok(()) => {
                let _ = std::fs::remove_file(&temp);
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&temp);
                Ok(false)
            }
            Err(_) => std::fs::rename(&temp, path).map(|()| true),
        }
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    #[cfg(unix)]
    if result.as_ref().is_ok_and(|made| *made)
        && let Some(dir) = path.parent()
        && let Ok(dir) = std::fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
    result
}

// ---- running an op on a copy -----------------------------------------------------------------

fn dashboard_mut<'a>(file: &'a mut StoreFile, id: &str) -> Result<&'a mut Dashboard, String> {
    file.dashboards
        .iter_mut()
        .find(|d| d.id == id)
        .ok_or_else(|| NO_DASHBOARD.into())
}

fn widget_index(file: &StoreFile, id: &str) -> Result<usize, String> {
    file.widgets
        .iter()
        .position(|w| w.id == id)
        .ok_or_else(|| NO_WIDGET.into())
}

fn new_dashboard(file: &StoreFile, name: String, now: &str) -> Dashboard {
    Dashboard {
        id: new_id("d", |id| file.dashboards.iter().any(|d| d.id == id)),
        name,
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
        placements: vec![],
    }
}

fn new_widget_id(file: &StoreFile) -> String {
    new_id("w", |id| file.widgets.iter().any(|w| w.id == id))
}

fn place(
    file: &mut StoreFile,
    dashboard_id: &str,
    widget_id: &str,
    size: Option<Size>,
    now: &str,
) -> Result<(), String> {
    let index = widget_index(file, widget_id)?;
    let size = size.unwrap_or_else(|| default_size(&file.widgets[index].body));
    let dashboard = dashboard_mut(file, dashboard_id)?;
    if dashboard
        .placements
        .iter()
        .any(|p| p.widget_id == widget_id)
    {
        return Err("That widget is already on this dashboard.".into());
    }
    dashboard.placements.push(Placement {
        widget_id: widget_id.to_owned(),
        order: 0,
        size,
    });
    renumber(&mut dashboard.placements);
    dashboard.updated_at = now.to_owned();
    Ok(())
}

fn placement_index(dashboard: &Dashboard, widget_id: &str) -> Result<usize, String> {
    dashboard
        .placements
        .iter()
        .position(|p| p.widget_id == widget_id)
        .ok_or_else(|| NOT_ON_IT.into())
}

fn delete_dashboard(file: &mut StoreFile, id: &str) -> Result<(), String> {
    let index = file
        .dashboards
        .iter()
        .position(|d| d.id == id)
        .ok_or(NO_DASHBOARD)?;
    file.dashboards.remove(index);
    file.pending.retain(|p| p.target != id);
    Ok(())
}

fn discard_widget(file: &mut StoreFile, id: &str, now: &str) -> Result<(), String> {
    let index = widget_index(file, id)?;
    file.widgets.remove(index);
    for dashboard in &mut file.dashboards {
        let before = dashboard.placements.len();
        dashboard.placements.retain(|p| p.widget_id != id);
        if dashboard.placements.len() != before {
            renumber(&mut dashboard.placements);
            dashboard.updated_at = now.to_owned();
        }
    }
    file.pending.retain(|p| p.target != id);
    Ok(())
}

/// "Main", or "Main 2", "Main 3"… if that's taken.
fn free_name(file: &StoreFile, base: &str) -> String {
    let taken = |name: &str| {
        file.dashboards
            .iter()
            .any(|d| d.name.to_lowercase() == name.to_lowercase())
    };
    if !taken(base) {
        return base.to_owned();
    }
    (2..)
        .map(|n| format!("{base} {n}"))
        .find(|name| !taken(name))
        .unwrap_or_else(|| base.to_owned())
}

fn run(file: &mut StoreFile, op: Op, actor: &Actor, now: &str) -> Result<Outcome, String> {
    match op {
        Op::CreateDashboard { name } => {
            if file.dashboards.len() >= MAX_DASHBOARDS {
                caps_dashboards()?;
            }
            let name = check_name(file, &name, None)?;
            let dashboard = new_dashboard(file, name, now);
            let id = dashboard.id.clone();
            file.dashboards.push(dashboard);
            Ok(Outcome::Write(Some(id)))
        }
        Op::RenameDashboard { id, name } => {
            let name = check_name(file, &name, Some(&id))?;
            let dashboard = dashboard_mut(file, &id)?;
            dashboard.name = name;
            dashboard.updated_at = now.to_owned();
            Ok(Outcome::Write(None))
        }
        Op::CloneDashboard {
            id,
            name,
            duplicate_widgets,
        } => {
            let source = file
                .dashboards
                .iter()
                .find(|d| d.id == id)
                .cloned()
                .ok_or(NO_DASHBOARD)?;
            if file.dashboards.len() >= MAX_DASHBOARDS {
                caps_dashboards()?;
            }
            let name = check_name(file, &name, None)?;
            let mut dashboard = new_dashboard(file, name, now);
            dashboard.placements = source.placements.clone();
            if duplicate_widgets {
                if file.widgets.len() + source.placements.len() > MAX_WIDGETS {
                    caps_widgets()?;
                }
                for placement in &mut dashboard.placements {
                    let index = widget_index(file, &placement.widget_id)?;
                    // A copy starts fresh: a built-in's state, a pushed widget's data.
                    let mut body = file.widgets[index].body.clone();
                    match &mut body {
                        Body::Builtin { state, .. } | Body::Declarative { state, .. } => {
                            *state = None;
                        }
                    }
                    let copy = Widget {
                        id: new_widget_id(file),
                        body,
                        created_at: now.to_owned(),
                        created_by: actor.clone(),
                    };
                    placement.widget_id = copy.id.clone();
                    file.widgets.push(copy);
                }
            }
            let id = dashboard.id.clone();
            file.dashboards.push(dashboard);
            Ok(Outcome::Write(Some(id)))
        }
        Op::DeleteDashboard { id } => {
            delete_dashboard(file, &id)?;
            Ok(Outcome::Write(None))
        }
        Op::AddWidget {
            widget,
            dashboard_id,
            size,
        } => {
            if let Some(dashboard_id) = &dashboard_id {
                dashboard_mut(file, dashboard_id)?;
            }
            if file.widgets.len() >= MAX_WIDGETS {
                caps_widgets()?;
            }
            let body = match widget {
                NewWidget::Builtin {
                    widget_type,
                    config,
                } => Body::Builtin {
                    config: check_builtin(&widget_type, config.as_ref())?,
                    widget_type,
                    state: None,
                },
                NewWidget::Declarative { spec } => {
                    check_spec(&spec)?;
                    Body::Declarative { spec, state: None }
                }
            };
            let id = new_widget_id(file);
            file.widgets.push(Widget {
                id: id.clone(),
                body,
                created_at: now.to_owned(),
                created_by: actor.clone(),
            });
            if let Some(dashboard_id) = dashboard_id {
                place(file, &dashboard_id, &id, size, now)?;
            }
            Ok(Outcome::Write(Some(id)))
        }
        Op::UpdateWidget { id, config, spec } => {
            let index = widget_index(file, &id)?;
            match &mut file.widgets[index].body {
                Body::Builtin {
                    widget_type,
                    config: current,
                    state,
                } => {
                    if spec.is_some() {
                        return Err("A built-in widget changes by its config.".into());
                    }
                    if let Some(config) = config {
                        *current = check_builtin(widget_type, Some(&config))?;
                        *state = carry_state(widget_type, state.take(), current);
                    }
                }
                Body::Declarative {
                    spec: current,
                    state,
                } => {
                    if config.is_some() {
                        return Err("A declarative widget changes by its spec.".into());
                    }
                    if let Some(spec) = spec {
                        check_spec(&spec)?;
                        // Pushed data stays while the widget is still a pushed one.
                        if !is_pushed(&spec) {
                            *state = None;
                        }
                        *current = spec;
                    }
                }
            }
            Ok(Outcome::Write(None))
        }
        Op::SetWidgetState { id, state } => {
            let index = widget_index(file, &id)?;
            let Body::Builtin {
                widget_type,
                state: current,
                ..
            } = &mut file.widgets[index].body
            else {
                return Err("Only built-in widgets have state.".into());
            };
            let errors = catalog::check_state(widget_type, Some(&state));
            if !errors.is_empty() {
                return Err(format!(
                    "That widget's state isn't valid: {}",
                    error_line(&errors)
                ));
            }
            *current = (!state.is_null()).then(|| catalog::normalized(state));
            Ok(Outcome::Write(None))
        }
        Op::DiscardWidget { id } => {
            discard_widget(file, &id, now)?;
            Ok(Outcome::Write(None))
        }
        Op::PlaceWidget {
            dashboard_id,
            widget_id,
            size,
        } => {
            place(file, &dashboard_id, &widget_id, size, now)?;
            Ok(Outcome::Write(None))
        }
        Op::UnplaceWidget {
            dashboard_id,
            widget_id,
        } => {
            let dashboard = dashboard_mut(file, &dashboard_id)?;
            let index = placement_index(dashboard, &widget_id)?;
            dashboard.placements.remove(index);
            renumber(&mut dashboard.placements);
            dashboard.updated_at = now.to_owned();
            Ok(Outcome::Write(None))
        }
        Op::MoveWidget {
            dashboard_id,
            widget_id,
            to,
        } => {
            let dashboard = dashboard_mut(file, &dashboard_id)?;
            let from = placement_index(dashboard, &widget_id)?;
            let last = dashboard.placements.len() as i64 - 1;
            let to = to.clamp(0, last.max(0)) as usize;
            let moved = dashboard.placements.remove(from);
            dashboard.placements.insert(to, moved);
            renumber(&mut dashboard.placements);
            dashboard.updated_at = now.to_owned();
            Ok(Outcome::Write(None))
        }
        Op::ResizeWidget {
            dashboard_id,
            widget_id,
            size,
        } => {
            let dashboard = dashboard_mut(file, &dashboard_id)?;
            let index = placement_index(dashboard, &widget_id)?;
            dashboard.placements[index].size = size;
            dashboard.updated_at = now.to_owned();
            Ok(Outcome::Write(None))
        }
        Op::RequestDelete { action, target } => {
            let exists = match action {
                PendingAction::DeleteDashboard => file.dashboards.iter().any(|d| d.id == target),
                PendingAction::DeleteWidget => file.widgets.iter().any(|w| w.id == target),
            };
            if !exists {
                return Err(match action {
                    PendingAction::DeleteDashboard => NO_DASHBOARD.into(),
                    PendingAction::DeleteWidget => NO_WIDGET.into(),
                });
            }
            if let Some(waiting) = file
                .pending
                .iter()
                .find(|p| p.action == action && p.target == target)
            {
                return Ok(Outcome::Same(Some(waiting.id.clone())));
            }
            if file.pending.len() >= MAX_PENDING {
                return Err("Too many requests are waiting for you. Answer some first.".into());
            }
            let id = new_id("p", |id| file.pending.iter().any(|p| p.id == id));
            file.pending.push(Pending {
                id: id.clone(),
                action,
                target,
                requested_by: actor.clone(),
                requested_at: now.to_owned(),
            });
            Ok(Outcome::Write(Some(id)))
        }
        Op::PushData { id, data } => {
            let index = widget_index(file, &id)?;
            let widget = &mut file.widgets[index];
            let Body::Declarative { spec, state } = &mut widget.body else {
                return Err(NOT_PUSHED.into());
            };
            if !is_pushed(spec) {
                return Err(NOT_PUSHED.into());
            }
            if widget.created_by != *actor {
                return Err(NOT_CREATOR.into());
            }
            if spec::json_len(&data) > MAX_DATA_BYTES {
                return Err(DATA_TOO_LARGE.into());
            }
            if depth(&data) > MAX_DATA_DEPTH {
                return Err(DATA_TOO_DEEP.into());
            }
            *state = Some(serde_json::json!({ "data": data, "pushedAt": now }));
            Ok(Outcome::Write(None))
        }
        Op::ResolvePending { id, confirm } => {
            let index = file
                .pending
                .iter()
                .position(|p| p.id == id)
                .ok_or(NO_REQUEST)?;
            let request = file.pending.remove(index);
            if confirm {
                match request.action {
                    PendingAction::DeleteDashboard => {
                        if file.dashboards.iter().any(|d| d.id == request.target) {
                            delete_dashboard(file, &request.target)?;
                        }
                    }
                    PendingAction::DeleteWidget => {
                        if file.widgets.iter().any(|w| w.id == request.target) {
                            discard_widget(file, &request.target, now)?;
                        }
                    }
                }
            }
            Ok(Outcome::Write(None))
        }
        Op::Migrate { widgets } => {
            if file.migrated {
                return Ok(Outcome::Same(None));
            }
            if file.dashboards.len() >= MAX_DASHBOARDS {
                caps_dashboards()?;
            }
            let name = free_name(file, "Main");
            let mut dashboard = new_dashboard(file, name, now);
            for legacy in widgets {
                if file.widgets.len() >= MAX_WIDGETS {
                    break;
                }
                let body = match (legacy.widget_type.as_str(), legacy.spec) {
                    ("clock" | "timer" | "pomodoro", _) => Body::Builtin {
                        config: check_builtin(&legacy.widget_type, None)?,
                        widget_type: legacy.widget_type,
                        state: None,
                    },
                    ("declarative", Some(spec)) if check_spec(&spec).is_ok() => {
                        Body::Declarative { spec, state: None }
                    }
                    // "Ask an agent", an unknown kind, or a spec that fails: left in the old entry.
                    _ => continue,
                };
                let size = default_size(&body);
                let id = new_widget_id(file);
                file.widgets.push(Widget {
                    id: id.clone(),
                    body,
                    created_at: now.to_owned(),
                    created_by: Actor::User,
                });
                dashboard.placements.push(Placement {
                    widget_id: id,
                    order: 0,
                    size,
                });
            }
            renumber(&mut dashboard.placements);
            let id = dashboard.id.clone();
            file.dashboards.push(dashboard);
            file.migrated = true;
            Ok(Outcome::Write(Some(id)))
        }
        // Handled before a copy is made: it writes nothing.
        Op::AckNotice => Ok(Outcome::Same(None)),
    }
}

fn caps_dashboards() -> Result<(), String> {
    Err(format!(
        "You have {MAX_DASHBOARDS} dashboards, the most rlx keeps. Delete one first."
    ))
}

fn caps_widgets() -> Result<(), String> {
    Err(format!(
        "rlx keeps at most {MAX_WIDGETS} widgets. Discard one first."
    ))
}
