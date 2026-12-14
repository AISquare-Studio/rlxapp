# rlxapp architecture

Status: draft. The opening section sets the direction of 2026-12-05; the numbered sections below keep their numbers from the earlier draft (2026-11-25), and the ones that held only for the general-user app (§3, §4.1, most of §5, §6–§9, §17) are in [deprecated/docs/architecture-general-user.md](../deprecated/docs/architecture-general-user.md).

Conventions: **(E*n*)**, **(R*n*)** and **(T*n*)** cite the [evidence log](#18-evidence-log) (Claude Code 2.1.332, rlx 0.10.1, Tauri 2.12.7 with tauri-runtime-wry 2.12.5 and wry 0.57.4); rlx file:line links are permalinks to commit `c6b523c3`; **unconfirmed** marks anything not yet checked.

## rlx.app for developers (2026-12-05)

Owner decision, 2026-12-05: rlx.app becomes a developer app. It no longer targets people who don't use a terminal; it is rlx's terminal app as a GUI.

- **A GUI clone of rlx's TUI.** The window shows what `rlx ui` shows: the fleet (agents, their state and their account), the board, the panes, and the runs, in a two-pane window whose left pane is a TUI-style fleet sidebar. It opens on the fleet: the sidebar lists rlx's projects and their agents, then the dashboards, Newly created and Settings (§20).
- **Real terminals.** An agent's pane is a real terminal, not a read-only capture: tmux by default now (the app attaches to rlx's own tmux panes, and never starts or kills tmux: §19), and rlxd's PTY host (§15) once it ships.
- **Dashboards that agents build.** Any number of dashboards, in a store the Rust core owns, hold built-in widgets (clock, timer, stopwatch, pomodoro, alarm) and declarative widgets that agents make: an agent describes a widget as a spec, and rlx draws it with its own components, with no code and no frame (§5).
- **The rlx theme, with the picker.** rlx's own theme is the default, in dark and light, with Catppuccin and Solarized beside it and the mode, accent and density picker (§10). Settings keeps Appearance (with the terminal's font), Developer (the engine home, and where new agents start) and About.
- **Sessions and rlxd stay.** A window shows one host's rlx, local or over SSH (§12), and the engine is rlxd (§15).

**Kept, not deleted.** "Don't delete all: we will just use the bits we require, mark the rest as deprecated for now, and if in the future we feel the need we can start from there instead of scratch" (the owner). The general-user app (onboarding, the personal agent and its sign-off, agents and their channels, the send gate and approvals, Pending on you, pairing, accounts and routing, Claude Code's memory switch, Custom HTML widgets and their widgets webview, the Slack and Gmail widgets) is in [deprecated/](../deprecated/README.md) at the same paths, out of every build and check; its README says how to bring a piece back. The owner's stored settings keep their keys, so a theme chosen before the pivot is the theme after it, and the general-user app's stored data is written back untouched.

## 1. Goals and budgets

rlxapp is rlx's desktop app for developers (the opening section; until 2026-12-05 it was a desktop app for people who don't use a terminal: deprecated/docs/architecture-general-user.md).

**Name** (owner decision): users see **rlx** (rlx.app, window title, menus, installers); `rlxapp` is only the repo. The bundle ID `studio.aisquare.rlx` is fixed before any release, since it keys the app's data, preferences and OS permissions. The bundle's inner executable stays `rlxapp`, so a Linux `/usr/bin/rlx` never clashes with the CLI.

**Stack: Tauri 2, a Rust core and a web UI in the system webview** (owner decision, 2026-11-25, chosen over GPUI).
- **Discord, the visual reference.** Discord's CTO said on X (2026-11-04) that its desktop client is moving from Electron to Rust on GPUI, keeping a webview only for embedded content (YouTube, Activities). Discord itself has announced nothing; both sources report those posts ([InfoQ](https://infoq.com/news/2026/11/discord-rust-rewrite-gpui-zed), [Inven Global](https://www.invenglobal.com/articles/28182/discord-cto-confirms-the-desktop-and-mobile-apps-are-being-rebuilt-in-rust)).
- **Why a webview for us.** First chosen because agent-made HTML widgets were embedded content at the app's core (deprecated with Custom HTML); it stays the fit for xterm.js terminals and the dashboards' React components.

| Budget | Target | How it is measured |
|---|---|---|
| Installer | ≤ 25 MB | CI fails a `.dmg`, `.exe` or `.deb` over the limit and only reports the `.AppImage`, which bundles WebKitGTK and is likely far larger (unverified). |
| Idle RAM | ≤ 150 MB | Release build, default window on cached data, 30 s idle, no run in flight, median of 3: `phys_footprint` (macOS), private working set (Windows) or PSS (Linux), summed over the app and its webview helpers, with summed RSS as a secondary number. rlxd is outside this measure, reported separately. |
| Cold start | ≤ 1.5 s | Process spawn to first paint (`performance.mark`), median of 5 launches after a full quit, Apple silicon. |

Known risk: WebKitGTK on Linux, tested in CI from the first commit.

## 2. Process model

```mermaid
flowchart TB
  subgraph APP["Tauri 2 shell: the rlxapp process plus webview helpers"]
    UI["Web UI: React and TS in the system webview"]
    subgraph CORE["Rust core"]
      BUS["Event bus to the UI"]
      SUP["Process supervisor"]
      STO[("Storage: SQLite and files")]
      ENG["Engine interface"]
      FAKE["FakeEngine: scripted, replayed"]
    end
  end
  subgraph RLX["rlx 0.11.0"]
    RLXD["rlxd, Rust daemon: headless runs, PTY host, user scheduler, event push"]
    PY["rlx Python: orchestration, fleet, board, TUI"]
  end
  CC["Claude Code headless: claude -p, stream-json"]
  CCI["Claude Code interactive, in rlxd PTYs"]
  CLOUD["Anthropic and claude.ai: model, MCP connectors"]

  UI -->|"commands"| BUS
  BUS -->|"events"| UI
  BUS --- STO
  BUS --> ENG
  ENG -.->|"until rlx 0.11.0"| FAKE
  ENG -->|"client crate"| RLXD
  SUP -->|"start, watch, restart"| RLXD
  PY --- RLXD
  RLXD --> CC
  RLXD --> CCI
  CC --> CLOUD
  CCI --> CLOUD
```

- **Process supervisor.** Starts, watches and restarts rlxd, and stops the app's rlx processes around upgrades (§11). rlxd owns run process trees and outlives the app. (The general-user app was also the send gate, §8.1, with its own job scheduler, §6: both are in deprecated/docs/architecture-general-user.md, with the diagram's Scheduler and Send gate boxes and rlxd's tool-call edge to the gate.)
- **Engine interface.** The only boundary to agentic work, all of which goes through rlx (§15); the core never spawns `claude`. `RlxEngine` reaches rlxd over a local socket through rlxd's client crate, compiled in while rlxd upgrades with rlx. So `hello()` compares protocol versions first, and a mismatch reports `Incompatible` and offers an update.
- **The tool gate** (`ToolGate` below) is fixed when the engine is built and keyed by run ID, so runs re-attached or resumed after a restart stay gated. Its decisions were the general-user app's send gate (§8); the trait stays in the contract.

```rust
#[async_trait]
pub trait Engine: Send + Sync {
    async fn hello(&self) -> Result<EngineInfo>;                   // protocol version handshake
    async fn status(&self) -> Result<EngineStatus>;
    async fn sign_in(&self) -> Result<BoxStream<'static, SignInStep>>;
    async fn connectors(&self) -> Result<Vec<Connector>>;          // §4
    async fn run(&self, req: RunRequest) -> Result<RunId>;
    async fn runs(&self) -> Result<Vec<RunSummary>>;               // everything rlxd knows, live or ended
    async fn attach(&self, run: &RunId, from_seq: u64) -> Result<BoxStream<'static, Seq<RunEvent>>>;
    async fn resume(&self, run: &RunId, reply: Option<String>) -> Result<()>; // only runs rlxd reports dead
    async fn cancel(&self, run: &RunId) -> Result<()>;
}
// Built as RlxEngine::connect(socket, gate) or FakeEngine::new(scenario, gate).
pub struct RunRequest {
    pub id: RunId,                       // chosen by the core; also Claude Code's --session-id
    pub kind: RunKind,       // Task | WidgetRefresh | Watch | Check | SendExecutor | WidgetAuthor | ParseInstruction
    pub prompt: String,
    pub mount: Mount,                    // NoTools (--tools "" --strict-mcp-config) | Connectors(Vec<String>)
    pub needs_connectors: Vec<String>,   // the run's connectors: "connected" in system/init (§4)
    pub account: AccountChoice,          // Auto | Pinned(account id)
    pub output_schema: Option<serde_json::Value>,
    pub persist: bool,                   // false = --no-session-persistence (§14)
}
#[async_trait]
pub trait ToolGate: Send + Sync {        // sees every call (§8.1); unreachable = deny
    async fn decide(&self, run: &RunId, call: &ToolCall) -> Decision;
}
pub struct ToolCall { pub tool: String, pub input: serde_json::Value }
pub enum Decision { Allow, Deny { reason: String }, Draft { draft: DraftId } } // Draft also denies the call
pub struct Seq<T> { pub seq: u64, pub event: T }
pub enum RunEvent {
    Started { connectors: Vec<(String, ConnectorStatus)> },
    Text { delta: String },
    ToolCall(ToolCall),
    ToolResult { tool: String, raw: serde_json::Value },  // unconfirmed (§8.2)
    RateLimited { until: Option<Timestamp> },
    Question { text: String },
    Finished { status: RunStatus, output: Option<serde_json::Value> },
}
pub enum EngineStatus { NotInstalled, Installing { pct: u8 }, Incompatible { protocol: u32 },
                        SignedOut, Ready { account: String, plan: String } }
pub enum SignInStep { OpenUrl(Url), Waiting, SignedIn { account: String }, Error { message: String } }
```

`FakeEngine` (scripted scenarios, recorded stream-json replay) implements the same types, so the UI shell and tests build on them now. `RunEvent` maps stream-json (E6): `system/init` → `Started`, `assistant` → `Text`/`ToolCall`, `rate_limit_event` → `RateLimited`, `result` → `Finished`; the tool-result event is unconfirmed.

The TypeScript mirror (`src/engine/types.ts`) keeps these, plus `getRun`, `onRunsChanged` and `openLink`. The fleet, the board and the panes aren't the engine's: they come from rlx's JSON CLI through the fleet source (§20), and the native build's engine has no runs yet (Runs is hidden there). Accounts and connector sign-in, the host's "Pending on you" list, the per-device gate and pairing, the routing and policy keys, the space and the service settings went with the general-user app.

## 4. Connectors

Slack, Gmail and others are claude.ai MCP connectors on the user's account, mounted by Claude Code under a claude.ai login; the app never holds their credentials.

**Headless runs load them, with a race (E6, E9).** From an empty directory with `--setting-sources project`, `system/init` lists `claude.ai <Connector>` servers (`mcp_servers`), their `mcp__claude_ai_<Connector>__<tool>` tools and `apiKeySource: "none"`, but only what has connected by then:
- stdin left open: both connectors `connected`, 67 tools (E6); or one `connected`, one `pending`, 8 tools (E9);
- stdin closed (`</dev/null`): `mcp_servers: []`, no connector tools (E9).

Unconfirmed: whether a `pending` connector becomes usable mid-run, and headless tool calls (none made, by rule).

**Mounting.** `--tools ""` removes only built-in tools: E6 used it and still mounted 67 connector tools. Tool-less runs add `--strict-mcp-config` with no `--mcp-config`, which mounted nothing in one run (E11); the gate denies their calls anyway.

**So a run confirms its connectors.** If `system/init` lacks a `connected` entry for any of `needs_connectors`, the core cancels and retries with backoff (3 tries), then marks it `needs-auth` or `failed`. An unconfirmed run's output is discarded: a widget never shows an empty "nothing needs you", only its last good data, marked stale. Ask J moves this into rlxd.

**Path:** core → `Engine` → rlx → Claude Code → claude.ai. Today `rlx --json connectors list` is a hidden stub exiting 70 (R4, [app.py:249](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/app.py#L249), [connectors.py:8-25](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/services/connectors.py#L8-L25)). **Connect Slack** opens claude.ai's connector settings (URL unconfirmed); `claude mcp login <name>` (E5) is a re-auth candidate, non-TTY behaviour unconfirmed.

```ts
interface Connector {
  id: string;
  status: "connected" | "needs-auth" | "pending" | "failed";
  tools: { name: string; access: "read" | "write" | "unknown" }[];
}
type SendAdapter = {          // shipped data, one per send tool
  tool: string;               // e.g. Slack's post-message tool
  destination: string;        // JSON path in the tool input, e.g. "$.channel"
  recipients?: string[];      // e.g. Gmail "$.to", "$.cc", "$.bcc"
  body: string;               // "$.text"
  thread?: string;
  format: "slack-mrkdwn" | "html" | "text" | "markdown" | "multipart";
  deleteTool?: string;        // Undo after sending, where one exists
};
```

**Access and send adapters are data, not code** (send adapters served the general-user app's send gate, §8, now deprecated; access still decides which tools a declarative widget may read, §5). Access comes from MCP `readOnlyHint` (ask H), else a shipped table, else name heuristics (`get`, `list`, `search`, `read`); unmatched tools are `unknown`, treated as writes. Access never lets a call skip the gate (§8.1), and heuristics only label tools: a refresh may call a tool only if `readOnlyHint` or the table marks it read, since writes can look like reads (`mark-as-read`). A send adapter tells the core where a send tool keeps destination, recipients, body, thread and format, to append the sign-off, check `maxChars` and match destinations; the claude.ai tools' paths are unconfirmed. A write tool without one only produces a raw Draft for the owner: no standing approval, no Auto.

## 5. Dashboards

rlx.app holds any number of dashboards; each shows a grid of widgets. A widget is a built-in (clock, timer, stopwatch, pomodoro, alarm) or a declarative widget an agent describes. Every tile renders as escaped React in the main webview: no iframe and no widgets webview. The screens are `src/screens/Home.tsx` (one dashboard: "home" in code) and `src/screens/NewlyCreated.tsx`; the sidebar's foot lists the dashboards, then New dashboard and Newly created (`src/fleet/Sidebar.tsx`).

**The store** (`src-tauri/src/dashboards/`). The Rust core owns every dashboard and widget in one versioned JSON file, `dashboards.json` in the OS app-data dir (`app_data_dir()`, in the sandbox when the app is sandboxed):

```jsonc
{
  "version": 1,
  "rev": 42,                              // the write count: every write, whoever made it, adds one
  "migrated": true,                       // the old Dashboard's widgets moved in (once)
  "dashboards": [{ "id": "d_…", "name": "Main", "created_at": "…Z", "updated_at": "…Z",
                   "placements": [{ "widget_id": "w_…", "order": 0, "size": "s" }] }],   // s, m or l
  "widgets": [{ "id": "w_…", "kind": "builtin", "type": "timer", "config": { "minutes": 5 },
                "state": { "endsAt": null, "remainingSec": 300 },     // a built-in's own; optional
                "created_at": "…Z", "created_by": "user" },           // or "agent:<label>"
              { "id": "w_…", "kind": "declarative", "spec": { … }, "created_at": "…Z", "created_by": "agent:helper" },
              { "id": "w_…", "kind": "declarative", "spec": { …, "source": { "kind": "pushed" } },
                "state": { "data": { … }, "pushedAt": "…Z" },        // a pushed widget's last push
                "created_at": "…Z", "created_by": "agent:prj_….coder-1" }],
  "pending": [{ "id": "p_…", "action": "delete_dashboard", "target": "d_…",
                "requested_by": "agent:helper", "requested_at": "…Z" }]
}
```

- **Ids** are a prefix (`d_`, `w_`, `p_`) and ten base32 characters; times are RFC 3339 UTC with milliseconds.
- **Widgets live in the store, not on a dashboard.** A placement puts one on a dashboard. Removing a tile, or deleting a dashboard, leaves the widget in the store; only Discard (or a confirmed delete) removes it, from every dashboard.
- **Writes are whole.** Each change writes a temp file beside the store and renames it over; a temp file a crash left is removed on open (under the lock, so never another writer's). A refused op writes nothing and announces nothing. Whatever an op let through, a write whose bytes wouldn't read back (serde_json reads at most 128 levels deep, for one) is refused ("That change would leave a dashboards file rlx can't read back…"), so no write can make the next open set the person's dashboards aside.
- **Only the app makes the file.** It makes it when it opens (an empty store, before its window is built, so the command in Settings › Agents always has a file behind it; while another process holds the lock, at its first look instead), and makes a fresh one in place of a file it sets aside. A file that goes while the app runs (another program moved or deleted it, or its whole dir) is never taken as an empty store: the app writes what it had back at once, under the exclusive lock, wherever it notices (the watcher's look, the window showing or taking focus, or the person's next change, even one then refused), and says so once ("…so rlx saved your dashboards to it again…", until OK). It puts the file back with a hard link, never a rename over: a file another program moved there in the meantime (a restore, a sync tool) is read, never written over (a filesystem without hard links gets the rename). While the window is hidden it doesn't look, so the file stays gone until the window shows, or until rlx quits: quitting (Cmd-Q, the Dock's Quit, a logout or a restart: on macOS each ends in `RunEvent::Exit`) puts it back first. So does a plain `kill` (SIGTERM, as a service manager stops a process) or Ctrl-C in the terminal that launched rlx (SIGINT): rlx catches them and quits as Quit does (src-tauri/src/signals.rs; another one a second or more after the first, while that quit is under way, ends it at once, and one sooner is taken as the same request arriving twice, as Ctrl-C reaching a wrapper and rlx together can send it). On Windows a logout or a shutdown ends in the same event, and Ctrl-C or closing the console is caught in a build that has one (a release build has none). scripts/mac-native-check.sh's sigterm check removes the file from a hidden check build and ends it with SIGTERM. A crash or a force-kill (SIGKILL: `kill -9`, Force Quit, which no process can catch) while the file is gone and the window hidden loses what the app had, and so does a quit while rlx can't write the file. An agent's write the app hasn't taken in yet (within a look's 2 s while the window shows, or any while it's hidden) is lost if the file is then removed: the app puts back what it had. If it can't write it yet, or can't make its dir or the lock file again, it keeps what it had, says that ("…couldn't put it back yet…"), refuses a change ("…so that change wasn't made…": its write would go to the same place) and tries again at each look and change; that notice gives way to the first once the file is back, ends if another file comes back, and becomes the unreadable one if that file is one rlx can't read. A tool server never makes the file, its dir or a temp file: while there is none, it refuses every read and write ("Your dashboards file isn't there. Open rlx and it will put it back.") and writes nothing, so an agent's write never makes a store holding only its own change, which the app would then take in. Every tool server's write is made on the file as it is under the lock, so nothing it had from before comes back. To start fresh, quit rlx first, then move or delete the file: the app makes a new one when it opens.
- **Open never waits.** The app opens the store before its window is built, so it tries the lock once: while another process holds it, the temp files and an unreadable file are left for the next open, and the app says so ("…changed in a way this rlx can't read…", the tool server says nothing) until the file reads again or is gone. Without the lock, open takes the file's signature before it reads, so a write that lands in between shows at the next look.
- **More than one process writes.** The app and each agent's tool server (Agent tools, below) open the same file. A write takes an exclusive advisory lock on `dashboards.json.lock` beside it (the OS's file lock: `flock` on macOS and Linux, `LockFileEx` on Windows; released when the process ends, however it ends), reads the file again under it, applies the op to what it read and writes, so no writer's change is lost. A tool server's read takes the shared lock; the app's takes the exclusive one, since a read that finds the file gone writes it back. A writer that can't get the lock in 10 s refuses ("Another rlx process is still saving your dashboards. Try again in a moment."). The file's `rev` goes up by one with every write; the view's `rev` is the file's plus one plus each change to the notice (said, cleared or OK'd: none writes anything), so it only grows and a notice that comes or goes reaches the page at once, and a file whose count is lower (edited by hand, or written before the count) gets a higher one when read.
- **A file that isn't a store this rlx reads** (bad JSON, the wrong shape, a newer version) is renamed `dashboards.json.bad-<ms>` by the app when it opens and the store starts empty, in a fresh file, saying so once (`notice`, until OK). If it can't be renamed, the store refuses every write rather than write over it. The agents' tool server never sets a file aside (`Dashboards::open_for_tools`): it refuses every read and write until the file reads again, so only the app, which says so, ever does.
- **A file that can't be opened** (its permissions, another program holding it) is left exactly as it is: the store starts empty, says so, and refuses every write until rlx restarts.
- **Never the real data dir in tests.** The Rust tests use temp dirs; a debug or `terminal-drive` build takes the store's dir from `RLXAPP_DASHBOARDS_DIR` (the native e2e, `scripts/mac-terminal-check.sh`, `scripts/mac-fleet-idle.sh` and `scripts/mac-dashboard-idle.sh` set a temp dir), and a release build ignores it (`scripts/mac-native-check.sh`'s sigterm check, which runs either, gives the check build a temp HOME instead, so its store is in that HOME's data dir). Every `scripts/mac-*.sh` runs the **check build**, never rlx itself: the app built with the overlay `src-tauri/tauri.check.conf.json`, the same code as `rlx-check` (`studio.aisquare.rlx.check`). macOS keys an app's data by its identifier (Tauri's data dir, where the store lives, WebKit's storage and caches, preferences, saved windows, the single-instance lock), so a check never reads or writes the owner's. `scripts/lib/check-identity.sh` holds the identity and refuses any other app before a script launches it (tested on each script); before its first launch each script also refuses, with its pid and path, while any check build runs, bundled or bare, from any tree or session (`refuse_running_check`: a process whose executable is a check build, or whatever holds the identity's single-instance lock, found by reading only), since that build would take the launch; a script launches, finds, drives and signals the app only through the lib (`open_check_app`, `start_check_app`, `check_app_pids`, `is_check_app`, `await_check_app`, `stop_check_app`, `end_check_app`, `check_app_do`, `system_events`), which checks the exact path or pid it is given each time, passes on only the options and env arguments the scripts use, and ends the script on anything that could reach rlx or another app; `system_events` sends no input to whichever app is frontmost (no keystroke, click at or key code but Escape); its own tools go through the lib too (`run_test_tool` runs only a tmux or rlxd outside any app bundle, on a private server or home, `end_test_server` ends only an `rlxapp-test-*` server). The idle checks' measures (`scripts/lib/idle-measure.sh`, which the lib sources) read only the check app's own processes, found from its pid, the private server and WindowServer, and are held to the same allow-list. A test reads every script as the shell splits it and allows only bash builtins, the lib's functions, the script's own and a fixed set of tools, some only in the forms the scripts use (a `trap` runs only a function the script defines); `scripts/mac-native-check.sh` also lists `studio.aisquare.rlx`'s data file by file with SHA-256 before the launch and checks it is unchanged after the quit.
- **Caps apply to growth.** A change that would take a count, or the file, past its cap is refused; a file already over one (edited by hand, or a later, lower cap) can still shrink.
- **Caps.** 50 dashboards, 200 widgets, 100 waiting requests, 64 KB per spec, 2 MB per file; names are trimmed, at most 60 characters, without control characters (the validator's, and the C1 controls and line and paragraph separators), and unique ignoring case. The spec validator's own 16 KB limit is the stricter one in practice.
- **Validation on every write.** A declarative spec passes the strict validator (below); a built-in's `config` and `state` pass its catalog schema, with defaults filled in, except for a required key: an alarm's `time` has a default for the Add form, but an agent that adds an alarm must say when (`config.time is required`) rather than get one that rings at nine. A whole number written as a float (`10.0`) is kept as an integer in a config and in a state an op writes, as JS has it. A new `config` replaces the whole config: a key it leaves out goes back to its default, so the agents' tool server merges a partial edit onto the current config before sending it. A new `config` carries the built-in's state over: a running timer or pomodoro runs on to the end it had, a stopped one starts afresh from the new config (a pomodoro keeps its count), and an alarm keeps whether it is on (the app arms one given a new time like a new alarm: never for a time already past). A stored widget that fails today's checks stays in the file, is listed in the view's `problems`, and its tile says it isn't shown. Load also drops placements of missing widgets and repeats.

**Commands and event.** The UI reads with `dashboards_read() -> View` (which first takes in any other process's write) and changes with `dashboards_apply(op) -> { view, id? }`, always as the user (`src/engine/adapter/native.ts`, wrapped by `src/core/dashboards/native.ts`). After every change, whoever made it, the core emits `dashboards:changed` with the new view, so another window, or a change an agent makes, shows at once. `View` is the file plus `rev` (a counter), `problems` and `notice`. Every change has its own `rev`, but two writers' events can arrive out of order, so a listener orders views by `rev` and drops one older than what it shows (`FakeCore.onView`). An op is a tagged object (`{ "op": "move_widget", "dashboard_id": …, "widget_id": …, "to": 2 }`); the ops, their fields and their refusals are `DashboardOp` in `src/core/dashboards/types.ts`, and the same `Op` in `store.rs`.

**Noticing another process's writes.** One watcher thread (`dashboards::Watcher`) stats the file every 2 s while the window shows: size, modification time and inode, so a rename over it counts. Only a change reads it and emits `dashboards:changed`; a file that's gone is put back (above), at that look. While the window is hidden the thread waits on a condition variable and does nothing; showing or focusing the window reads at once, so a change made while hidden shows the moment it opens. The webview says when it shows (`dashboards_watch(visible)`, from `visibilitychange`, while someone listens to the store), and closing the window (which hides it: `hide_main`) parks it too. A write reaches a shown window within 2 s.

**Agents** call `Dashboards::apply(op, &Actor::agent(label)?)` (the tool server does: Agent tools, below): a label is 1 to 64 letters, digits, `.`, `_` or `-`, and `apply` refuses an `Actor::Agent` built with any other before anything runs, so the file always reads back. Call it off the main thread (`spawn_blocking`: it writes and syncs the file under a lock). An agent may make, rename and clone dashboards, add and update widgets, place, move, resize and unplace them, and push data to a pushed widget it made (`push_data`; `AGENT_OPS`, the same list in TS and Rust, checked by a test). It can't delete: `request_delete` records a request, and only the person's **Delete** on it in the app (`resolve_pending`, the user's alone) deletes; **Keep** drops the request. A request already waiting isn't asked twice. The built-ins an agent can add are the catalog's (`catalog::catalog()`, `entry`, `search`): a key a built-in's `config` schema lists as `required` (an alarm's `time`) must be given, and leaving it out is refused with that key named (`The Alarm settings aren't valid: config.time is required`); the defaults fill the rest. Requests show on the dashboard they concern ("helper asks to delete Ops"), or in Newly created for a widget no dashboard shows.

**Agent tools** (`src-tauri/src/mcp/`). Fleet agents (Claude Code under rlx) make and arrange dashboards through a local MCP server in the app's own executable: `<exe> mcp`, on stdin and stdout. `main.rs` sees the `mcp` argument before anything else and runs the server instead of the app: no window, no webview, no Tauri runtime, no network port. The protocol is the official Rust SDK's (`rmcp`, server and stdio transport only) on a one-thread tokio runtime; the tool calls run off the protocol's thread, since a write may wait on the lock, on one worker that takes them in the order they arrive, so calls an agent sends without waiting for each answer apply in the order it sent them. It opens the store the app uses: the same dir by the same rules (`dashboards::data_dir`: the OS data dir and the identifier from the app's own compiled config, `crate::context()`, which `run()` builds the app from too, so a build with another config, such as a check build's, keeps to its own dir; `RLXAPP_DASHBOARDS_DIR` in a debug or test build). The app needn't be running, but it must have run there: only the app makes the file (above). On Linux both take `$XDG_DATA_HOME` (else `~/.local/share`): an agent's shell that sets it differently from the desktop session opens a different store.

- **Tools** (each input a JSON Schema in tools/list; each result `structuredContent` plus the same JSON as text): reads `catalog_search {query?}`, `dashboards_list {}`, `dashboard_get {id}` (a pushed widget's data summarised as `pushed_at` and `data_bytes`), `spec_validate {spec}`; writes `dashboard_create {name}`, `dashboard_rename {id, name}`, `dashboard_clone {id, name, duplicate_widgets?}`, `widget_create {builtin: {type, config?} | spec, dashboard_id?, size?}`, `widget_update {id, config? | spec?}` (a partial config is merged onto the current one), `widget_place {widget_id, dashboard_id, size?, order?}`, `widget_move {widget_id, dashboard_id, to}` (`order` and `to` are 0 or more, 0 first; past the end is last), `widget_resize {widget_id, dashboard_id, size}`, `widget_unplace {widget_id, dashboard_id}`, `widget_push_data {widget_id, data}`; requests `request_delete_dashboard {id}`, `request_discard_widget {id}`. Every write answers with the new ids it made and the store's `rev`; a request answers `{request_id, status: "waiting"}`. Unknown keys are refused. There is no delete and no resolve: a request waits until the person picks Delete or Keep in the app. A refusal is a tool error (`isError`) whose text is the store's own sentence, with `{code, message}` structured.
- **Who is calling.** rlx sets `AISQUARE_FLEET_AGENT` (the fleet row id) on every agent it spawns; the server inherits it. The first write looks the row up in rlx's own read-only listing (`rlx --json fleet ls --all --every-project`, or, on an rlx without it, `project list` and `fleet ls --all --project <id>` per fleet project; rlx found on the server's PATH, through the app's one rlx runner as a read: one that runs past its 15 s is killed and reaped, where an action past its limit is let finish; `--every-project` without `--follow` is the one-shot form) and writes as `agent:<project id>.<label>`, kept for the process's life. A failed lookup stands for 60 s, and each refusal in that time says when rlx is asked again, so a row rlx doesn't list costs one listing a minute. Without the variable every write is refused; reads work. This is attribution, not security: the person's confirm in the app is the safety. The UI names an agent by its label and, when the fleet lists that project, its codename ("coder-1 (amber-otter) asks to delete Ops").
- **Pushed data.** A declarative widget with `source: { "kind": "pushed" }` shows what its maker last pushed (`push_data`; `state: { data, pushedAt }` on the widget): only the agent that made it may push, at most 64 KiB of JSON (as `JSON.stringify` measures it), nested at most 32 levels (the file holds it four levels down, well inside serde_json's 128), and at most once per widget every 5 s. The tile says who made it and, revealed, when the data came ("updated 2 min ago"; "nothing pushed yet" before the first). Its link, if any, opens only after a click, like any declarative widget's. Changing a pushed widget's spec keeps its data while it stays pushed; a copy starts empty.
- **Rate.** 60 changes a minute per server process (pushes included); past that a write is refused ("Slow down: at most 60 changes a minute. Nothing was changed; try again in N s.") and nothing is written. Reads aren't counted.
- **Registration.** Settings › Agents shows the one command, with the app's real executable (`AppInfo.exe`: `current_exe`, or, for an executable under an AppImage's mount `$APPDIR`, the AppImage's own file `$APPIMAGE`; an rlx started from a terminal inside some AppImage inherits both and is its own file), to copy: `claude mcp add --scope user rlx-dashboards -- '<exe>' mcp` (single quotes on macOS and Linux, so the shell expands nothing in the path; double quotes on Windows). The command wraps between its words, or in the path after a `/` (a `<wbr>`, so the text, and what Copy copies, is the command exactly); a piece wider than the box scrolls in it. While the app runs from a place that goes away when it quits, it shows no command (nor the line saying to run it), says in the platform's words what to do, and folds the why. The app decides (`AppInfo.exeTemporary`, src-tauri/src/lib.rs `temporary_exe`): on macOS a copy the system set aside (App Translocation) or a read-only volume under `/Volumes` (statvfs's read-only flag: a disk image), so an app on a writable external drive gets the command; on Linux an AppImage mount (`.mount_…`) that `$APPIMAGE` couldn't stand in for. The app never writes an agent's config. A Claude account with its own config dir needs the command again with that `CLAUDE_CONFIG_DIR`. Claude Code reads its MCP servers when a session starts, so agents started (or restarted, or resumed) after the command have the tools; one already running doesn't until it restarts.
- **Where the executable is**, for rlx to offer the registration itself (Tauri 2 names it after the crate, `rlxapp`): macOS `/Applications/rlx.app/Contents/MacOS/rlxapp` (or `~/Applications/…`); Windows `%LOCALAPPDATA%\rlx\rlxapp.exe` (the NSIS installer, per user) or `C:\Program Files\rlx\rlxapp.exe` (the MSI); Linux `/usr/bin/rlxapp` (deb, rpm). The version, without running it: `CFBundleShortVersionString` in `rlx.app/Contents/Info.plist`, the Windows file version, the deb's package version. The first version with `mcp` is 0.1.0, the first release (test builds from before it also say 0.1.0, but none was released).

**Newly created.** Widgets an agent made in the last 24 hours that no dashboard places. Each row has **Add to…** (a dashboard) and a ⋯ with **Discard…** (behind a confirm). Older unplaced widgets, and yours, wait under a folded **Unplaced (n)**: nothing is lost. The sidebar's Newly created shows the count.

**The catalog** (`src/core/dashboards/catalog.json`, one list both sides read: `catalog.ts` and `catalog.rs`). Each entry is `{ id, title, description, keywords, size, ticks, config: <JSON Schema>, state: <JSON Schema> }`: `config` and `state` are the schemas themselves, in a small JSON Schema subset (object, boolean, integer, string, array, null; min and max, lengths, `enum`, `format: time | time-zone`, `uniqueItems`, `maxItems`, `default`) that both sides interpret the same way:
- **Clock**: 12- or 24-hour, an optional second time zone and its label.
- **Timer**: minutes (1–180).
- **Stopwatch**: no settings.
- **Pomodoro**: focus and break minutes; after a break it waits for the next Start.
- **Alarm**: a time, an optional label, days (none means every day) and a sound. It rings while the app runs, hidden or not: "Alarms need the app open."

Add widget opens the catalog with a search (every word must match a title, description or keyword), then the built-in's settings, drawn from its schema.

**Parity.** `src/core/dashboards/fixtures/specs.json` (every example spec, every kind of rejection from the validator's tests, edge cases and seeded fuzz) and `configs.json` are generated from the TS rules (`UPDATE_FIXTURES=1 npx vitest run src/core/dashboards`); vitest checks they're current, and `cargo test` checks the Rust validator and schema checks give the same errors and filled-in configs on every case. Both validators take each object's allowed keys from one table (`SPEC_KEYS`, in `widgetSpec.ts` and `spec.rs`), and `fixtures/spec-keys.json` holds the two tables equal, so a key one side accepts fails the test even if no case uses it. Both measure a spec's 16 KB, and the store's 64 KB, as `JSON.stringify` writes it (`spec::json_len`): serde writes some numbers differently (`1e20`, `1.0`). serde_json reads with `float_roundtrip`, so a number reads back as the double the webview or an agent wrote (without it a 17-digit number can come back 1 ULP off, then be stored and measured shorter); the spec fixtures hold 17-digit cases too.

**Migration, once.** The old single Dashboard's list (`AppSettings.widgets`, the host's settings) moves into a dashboard "Main" ("Main 2" if that name is taken) the first time the core reads a store that isn't `migrated`: clocks, timers and pomodoros as built-ins, valid specs as declarative widgets, in order; the old Ask card and deprecated kinds are left. The old entry stays as it was. A store started fresh after a bad file migrates again.

**Time widgets and the CPU rule.** A timer's, stopwatch's and pomodoro's state is timestamps in the store (`endsAt`, `startedAt`, `elapsedMs`; `src/core/timers.ts`), so they read right after a dashboard switch, a hidden window or a restart, and a pomodoro catches up on the phases it missed. The core (`FakeCore`) keeps one one-shot timeout per running timer, pomodoro phase or alarm, looking again at least once a minute (a timeout's clock stops while the machine sleeps), and on the window showing again; it notifies when one ends. It notes what has rung or ended before writing it, so when another widget's write comes back first (the app's store takes writes one at a time) nothing rings or ends twice. An alarm rings once per occurrence (`lastFiredAt`), up to 10 minutes late (a sleeping machine), and not again when the clock is set back and the app restarts, never for a time already past when it was made or turned on, and its notice stays until dismissed. Notices take room at the top of a page that scrolls (sticky as it scrolls), so one that stays covers none of the page's buttons, such as a request's Keep and Delete; over a terminal, which fills its pane, they float (`Shell.tsx`). Either way they show newest first, at most half as tall as the page or window, with their own scroll, so however many alarms stay, the page's buttons and each notice's stay in reach. Tiles repaint on one shared ticker (`src/widgets/ticker.ts`): one pending timeout for every tile on screen, on the whole second while a countdown or stopwatch runs and on the whole minute for a clock, nothing for a paused tile or a dashboard not shown, and nothing while the window is hidden. `scripts/mac-dashboard-idle.sh` measures a dashboard's idle CPU and memory on macOS (`--tiles time|paused|none`; focused, background and hidden; WindowServer's CPU beside the app's; `--gpu-trace` follows WebKit's GPU process through each state, `--ab N` takes N paired rounds of the window shown and hidden, for what drawing it costs WindowServer when the rest of the screen is busy). Those measures live in `scripts/lib/idle-measure.sh`, which `scripts/mac-fleet-idle.sh` uses too.

**What a running seconds tile costs (macOS).** Each rendering update, however small, lifts WebKit's GPU process from about 13 MB to about 136 MB for about a second, so a readout that changes once a second keeps it there, and WebKit's drawing adds CPU. Memory falls back within about 10 s of the last running tile stopping or the window hiding. Paused tiles and a clock stay at the empty-dashboard baseline. Containing each readout on its own layer (`contain`, `will-change`) changed neither. Measured on the release test build, Apple M4 Pro, 120 s per state, a dashboard with a clock, a timer and a stopwatch (CPU in % of one core; memory is the app, WebKit and the clients):

| Tiles | Focused | Background | Hidden |
|---|---|---|---|
| timer and stopwatch running | 1.41 % · 236 MB | 1.62 % · 241 MB | 0.28 % · 105 MB |
| the same tiles, all paused | 0.40 % · 93 MB | 0.32 % · 98 MB | 0.14 % · 89 MB |
| no tiles | 0.40 % · 88 MB | 0.32 % · 94 MB | 0.18 % · 84 MB |

So the idle budgets (1 % shown, 0.3 % hidden, 150 MB) hold with no running seconds tile on screen; a running one costs about 140 MB and 1 % more while it shows. With the watcher for other processes' writes on (below: a stat every 2 s while shown, nothing while hidden), the no-tiles row is unchanged: 0.39 % · 87.6 MB focused, 0.15 % · 84.1 MB hidden (the same script and build, 2026-12-08).

Measured again with a running pomodoro as well (2026-12-08, the same machine, 4 tiles, `--gpu-trace`): running, 1.55 % · 264 MB focused, WebKit's GPU process at about 143 MB for 119 of 120 s; all paused, 0.48 % · 113 MB, the GPU process at about 16 MB but for a second or two after each rendering update (the clock's minute, the fleet poll every 30 s). Drawing once a second costs WindowServer nothing measurable: +0.02 ± 0.18 % of a core with the window shown against hidden (`--ab 6`, WindowServer at 4.8 % either way).

**Tried and rejected: the seconds on Core Animation** (2026-12-08). Each digit a strip of digits clipped to one and the pomodoro's ring two half-discs, moved by Web Animations on `transform` with linear keyframes that hold each value and then jump (WebKit runs `steps()` on the page, not on Core Animation), planned from the store's timestamps and planned again after a sleep or when the window shows. The page then never updates while the tiles run: app and WebKit 0.68 % · 116 MB focused, the GPU process at 16 MB. But while a transform animation runs in a shown window, Core Animation composites the window every display frame whether or not a value changed: WindowServer rose by 36.3 ± 0.3 % of a core shown against hidden, and still by about 40 % with only the digit strips animated, so the cost is the frame, not the animated area. The total rose about twenty-fold, so a running readout stays plain text repainted once a second. Also learned: on every rendering update WebKit evaluates each transform animation at each of its keyframes to find its extent (`KeyframeEffect::computeExtentOfTransformAnimation`), a walk quadratic in keyframes, so a ring of 1500 one-second steps cost 130–170 ms an update. Opacity animations, which Core Animation also runs, were not measured: measure WindowServer (`--ab`) before trying them.

**Declarative widgets** (owner decision, 2026-11-26). An agent doesn't write code for a widget: it describes one, and rlx draws it with its own calm components.
- **The spec** (`src/core/widgetSpec.ts`, `specVersion: 1`; `src-tauri/src/dashboards/spec.rs` checks the same rules): `id`, `title`, an optional `icon`; a `source`, one pinned connector read (`connector`, a read `tool`, a fixed `input`: a no-turn data job, ask H) or `{ "kind": "pushed" }` (an agent pushes the data: Agent tools, below); `refresh.everyMin` (optional for a pushed widget, which nothing refreshes); `mode` (silent, or loud: a refresh that finds new data notifies); an optional `account`; an optional https `link`; a `layout` (list, table, metric, chart, checklist, text, key–value or progress, each with field mappings from the data); and an `empty` state. A spec may still name an agent's output as its source, but the core refuses it: rlx.app has no agents of its own now.
- **Validation.** A strict validator checks a JSON snapshot of what it is given and returns only that. It rejects unknown keys, any key asking for HTML, scripts or styles, markup, script URLs, bidi overrides or zero-width characters, field paths that could reach a prototype, and any link that isn't https. The store runs it on every add and update. The core's gate adds the source: one of that connector's read tools (`Engine.connectors()`, §4); it runs on add, at load for every stored widget, and before every refresh. A stored spec that fails never runs, and its tile says why. rlxd must also refuse a pinned call to a tool that isn't read-only (follow-up).
- **Links.** The core opens a source link only after a click, and only one in that widget's current data (`Core.openLink`), by handing it to the engine (`Engine.openLink`: the system browser). The main window never opens a window itself.
- **Refresh.** A pinned read takes no model turn. A refresh that returns the same data shows "Nothing new, no Claude usage"; a loud widget notifies only when a later refresh finds new data. Data jobs run only for tiles on screen (`watchWidget`).
- **Ask an agent** ("Ask an agent to make a widget": a tool-less `WidgetAuthor` run returns `{spec}`, `Core.proposeWidget`; validate, dry-run one refresh, then Add, Edit or Discard) is kept in the browser preview only, behind Add widget. The app has no agent path of its own (`NativeEngine.run` refuses), and agent-made widgets arrive through the store from the agents' own tools, into Newly created.

The general-user widget runtime (the manifest and data contract for HTML widgets, the sandboxed widgets webview and its isolation probe, "Using account", the generic connector widget and the first widgets) is in deprecated/docs/architecture-general-user.md §5.

## 10. Brand and themes

Owner decision, 2026-11-25: rlx's own `r\x` mark, no new logo.
- **The mark.** rlx's [docs/assets/rlx-logo.svg](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/docs/assets/rlx-logo.svg): JetBrains Mono Medium glyphs as paths, fill #2F74F0, viewBox 1606×940, copied unchanged with its SIL OFL 1.1 attribution. Recolours change only the fill.
- **Where.** App icon (the mark on a #08090B tile; all icons from one 1024 px master via `tauri icon`), monochrome tray template, header, splash, about box, installers, favicon, README.
- **Themes.** Default "rlx" = the TUI's `RLX_THEME` ([theme.py:80](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/ui/theme.py#L80)): primary #2F74F0 on #08090B, ground-coloured labels on blue. Plus a light variant, more themes (Catppuccin, Solarized) and a user-picked accent, with the density, as CSS variables (`src/theme/tokens.css`) that every screen and widget tile reads.
- **Tests.** Every theme passes WCAG 4.5:1 for text and 3:1 for UI parts; icon, tray and header path data equal the SVG's; "rlx" tokens equal `RLX_THEME`.

## 11. Install and update

**The app.** Tauri's updater checks signed manifests on GitHub Releases and asks first: notarized `.dmg` (arm64 first), per-user NSIS `.exe` with the WebView2 bootstrapper, `.AppImage`/`.deb` (WebKitGTK 4.1). Local builds are `--bundles app` only (no DMG); DMGs and installers come from CI.

**The engine.** rlx (with rlxd) and Python are not bundled (the 25 MB budget); first run runs rlx's installer behind a progress view. Needs (ask B) against today:

| Need | Today |
|---|---|
| JSON-lines progress; no sudo prompt | Text output; `sudo` without `-n` ([install.sh:355-370](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L355-L370)) |
| A pinned version | An unstamped copy fetches the latest release's script ([install.sh:560-568](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L560-L568)) |
| `[serve]` by default | No extras ([install.sh:1494-1510](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L1494-L1510), [pyproject.toml:110-123](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/pyproject.toml#L110-L123)) |
| Native Windows (ask D) | `install.ps1` hands off to WSL2 ([install.ps1:13-21](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.ps1#L13-L21)) |

rlx's installer also installs Claude Code from `CLAUDE_INSTALLER_URL` ([install.sh:61](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L61)) when `wants_claude` holds ([:292-293](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L292-L293)); Claude Code also has `claude install` and `claude update` (E8).

**Updates.** Claude Code updates itself. For rlx (ask E, answered from rlx's code), `rlx --json upgrade --yes` (`--yes` off a terminal, R5) refuses while an rlx UI, a Windows launcher or another program's `rlx` is present ([lifecycle.py:442-446](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/services/lifecycle.py#L442-L446)). Other rlx processes don't block it on macOS and Linux but run mixed old and new code until restarted ([:425-431](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/services/lifecycle.py#L425-L431)); on Windows they would likely fail the reinstall (inferred, unconfirmed).

So the app checks `rlx --json upgrade --check` (fields at [install.py:96-105](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/install.py#L96-L105)), then stops, upgrades and restarts its rlx processes, rlxd included (ask K). Restarting rlxd ends the PTYs it hosts (the app's terminals, once rlxd hosts them), so it waits until none is live, or asks.

**Branches.** Feature PRs target the release train `rc/0.1.0`, which reaches `main` only on the owner's go; `main` otherwise holds only what GitHub reads there (guarded CI, CODEOWNERS, templates).

## 12. Platform matrix for v0

| | macOS | Windows | Linux |
|---|---|---|---|
| v0 bar | Polished; budgets enforced | Built, smoke-tested in CI | Same |
| Arch | arm64 | x64 | x64 |
| Webview | WKWebView | WebView2 | WebKitGTK 4.1 (**risk**) |
| Widgets | Built-in and declarative, as React in main (§5) | Same | Same |
| Tray | Menu bar (template icon) | System tray | AppIndicator (GNOME needs an extension) |
| Engine | `FakeEngine`, then `RlxEngine` | Same; rlx's installer needs ask D | Same |
| Window chrome | Native traffic lights on the left, over the app's bar (`titleBarStyle` Overlay, hidden title) | No system bar (`decorations: false`); the app draws minimize, maximize and close on the right | As Windows, plus a 1 px frame (a compositor may give an undecorated window no shadow) |

**Window chrome** (owner brief, remote and multi-device §2). `tauri.conf.json` declares the main window with `create: false`; the setup hook builds it with its OS's chrome (`src-tauri/src/chrome.rs`), so no window paints the system bar first and the e2e overlay (which replaces the windows array) keeps it. The bar is a drag region: dragging moves the window, a double-click maximizes it, and dragging to a screen edge snaps it where the OS does. The edges resize through Tauri's own undecorated-window resizing (tauri-runtime-wry, Windows and Linux), so the app draws no resize handles. The bar stays above a dialog's scrim, so the window's buttons and drag region work while a dialog is open; its app controls are inert until it closes. The main webview alone holds the window permissions its bar needs (minimize, toggle maximize, close, start dragging). Windows 11's snap-layout flyout on hovering maximize needs the system's own button, so it isn't there.

**Sessions** (same brief, §3-4). A window shows one host's rlx: Local, or a host over SSH. Each host is its own engine and a core over that host's store, so the host's app settings (the theme) follow the session; this device's settings, its SSH profiles (never a password) and recent sessions stay in the window's `DeviceStore`. `SessionController` (`src/core/sessions.ts`) holds the session state and its Promise mutators; connecting checks the host key (TOFU confirm for a new or changed key), tries ssh-agent, keys and `~/.ssh/config` before asking for a password (every time; never stored), then maps rlx on the host to one of four outcomes: supported, unsupported (with "Upgrade on host" behind a confirm), installed but stopped (started, with progress, no error), or not found. The transport (`src-tauri/src/session.rs`) is shaped for russh: `SshTransport::connect(target, HostKeyPolicy)` runs the handshake and returns a `Connection` (`authenticate` with a zeroized `Secret` password, `exec`, `open_streamlocal`, `close`); `RemoteRlx` is rlx on the host over it (detect, start, upgrade, and the direct-streamlocal channel to rlxd's socket). known_hosts trust is keyed by host and port. Until then the UI runs on the fake (`src/core/fake/FakeSsh.ts`); nothing touches the network. The supported rlxd protocol range is in About and in `session.rs`.

## 13. Testing

- **UI:** a ui-tester agent drives the web UI on Vite with `FakeEngine`.
- **macOS native:** window, tray and menu checks capture only the app's window with `screencapture -l <windowid>` and drive menus with osascript; never full-screen captures.
- **Windows and Linux:** tauri-driver in CI, with screenshots as artifacts; Linux is a CI smoke test. Every CI run launches, renders and quits. (The widget isolation probe and the send gate's corpus went with the general-user app.)
- **Kept out:** deprecated/ is outside tsc, vitest, oxlint, the calm lint, cargo and the bundle, and `src/repo.test.ts` fails if anything in src/ or src-tauri/ imports from it.
- **Every UI PR** carries a screenshot gallery.

## 14. Local storage and privacy

**Where data lives:** the OS app-data directory holds `dashboards.json` (every dashboard and widget, §5), `rlxapp.db` (SQLite, WAL: runs, settings), `transcripts/` (30 days by default) and rotated `logs/`. (Until rlxd ships, the host's settings live in the webview's storage, `rlx.fake-host.v1`, and this device's in `rlx.device.v1`; the browser preview keeps its dashboards store in `rlx.fake-dashboards.v1`.)

**Privacy.** The app stores no credentials of its own. No telemetry or crash reporting by default; its only own traffic is the update check, which can be turned off.

**What leaves the app's folder.** Claude Code saves each session as `projects/<encoded working dir>/<session-id>.jsonl` under its config directory (E12) unless run with `--no-session-persistence`. Only Tasks persist, to resume; other runs pass the flag. Runs start in the app's own home, so those sessions share one folder. **Erase local data** deletes the app's data, that folder and rlxd's records of the app's runs, and says what stays:
- other Claude Code state outside that folder (unconfirmed);
- whatever claude.ai and the connected services keep server-side.

## 15. rlx dependency

**The split, rejected.** The survey's direct-`claude -p` simple mode was rejected on 2026-11-25: all agent work, in both modes, goes through rlx.

**The engine is rlxd** (owner decision, 2026-11-25): a long-running Rust daemon in rlx's Cargo workspace, shipped with rlx, with a client crate rlxapp depends on. It replaces tmux as process host (portable-pty, ConPTY on Windows), runs headless Claude Code emitting stream-json, takes hooks over a local socket, runs the user scheduler and pushes events to the TUI, rlxapp and Remote; Python stays the orchestration brain and TUI. rlx 0.11.0 carries rlxd, native Windows, the connector surface, a non-project home and asks A–D; rlx's `docs/plans/0.11.0-handoff.md` drafts the app contract.

**What rlxd wraps** (E2, E6, E7, E10, E11; connectors in §4):
- **Streaming.** `-p --output-format stream-json --verbose`. **`--verbose` is required**: without it, `claude` exits 1 with "When using --print, --output-format=stream-json requires --verbose" (E10). `--include-partial-messages` adds partial chunks; `--input-format stream-json` takes streaming input.
- **Tools and permissions.** `--tools` covers built-in tools only (E2, E6), `--strict-mcp-config` drops the connectors (E11), `--allowedTools` is never passed, and the permission mode and `--setting-sources` are pinned (§8.1).
- **Hooks and trust.** User hooks run headless when user settings load (E7); `-p` skips the trust dialog, so runs start in the app's own home directory.

**Gaps,** re-checked at `c6b523c3`; `FakeEngine` stands in until each closes:
1. No native Windows ([install.ps1:13-21](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.ps1#L13-L21)).
2. tmux-only fleet, no headless runner (R2, [install.sh:1631](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/install.sh#L1631)).
3. No connector surface (R4, [app.py:249](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/app.py#L249)).
4. No user scheduler ([watcher.py:48-108](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/watcher.py#L48-L108), R8).
5. No app-facing push: `serve` is MCP (R6); Remote is built for phones, with a password, devices and auto-off (R7).
6. Installer not built for unattended GUI use (§11).
7. Sign-in needs a TTY (§3).
8. No versioned contract: errors drop `message` ([common.py:1261-1269](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/common.py#L1261-L1269)); `doctor --fix` prints to stdout ([root.py:160-162](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/root.py#L160-L162)).
9. Output is screen capture ([tmux.py:10](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/tmux.py#L10)).
10. Bound to a project folder ([workspace.py:29](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/workspace.py#L29)).
11. Upgrade blocked while the UI runs ([install.py:100-101](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/install.py#L100-L101), §11).

**Asks** from the survey: **A** a versioned JSON envelope (`schema_version`, `ok`, `data`, `error`) with published schemas; **B** a silent installer mode (§11); **C** a localhost event stream with token auth (rlxd's push); **D** native Windows for install, accounts, upgrade and doctor; **E** upgrade-while-running and the Keychain prompt, answered from code (§3, §11).

This doc adds:
- **F.** rlxd runs a PreToolUse hook (matcher `*`) that asks the app about every tool call, under `--permission-mode dontAsk`, and fails closed. **Send safety depends on this.**
- **G.** A non-TTY sign-in with JSON-lines steps (§3).
- **H.** Listing connectors with read/write annotations, and calling one read tool with a fixed input, both without a model turn (§4, §8.2).
- **I.** The run lifecycle: session IDs, cancel, run listing, attach from a sequence number, a `SendExecutor`'s outcome, and a protocol-version handshake (§2, §6).
- **J.** Runs name their connectors; rlxd holds stdin open and starts the first turn only once they are `connected`, else fails naming the rest (§4).
- **K.** Long-lived non-UI rlx processes, rlxd included, register so `upgrade` counts them (§11).

## 16. Open questions

**For the owner:**
1. Who holds the Apple and Windows signing certificates?

(The general-user app's questions, on modes, Auto, standing approvals and Gmail, are in deprecated/docs/architecture-general-user.md §16; §9's Mode A or B is settled by the developer pivot.)

**For the hub:**
1. Asks F–K (F blocks send safety).
2. rlxd's event transport, auth and `schema_version` (ask C).
3. Where is the non-developer home? (User hooks stay out: `--setting-sources project`.)

**Follow-ups:** the TUI-style fleet sidebar; real terminals over rlxd (tmux's are in §19); dashboards that agents build through rlxd.

## 18. Evidence log

All read-only: no sign-in or sign-out, no connector tool call, nothing sent.

| ID | Command or source | Showed |
|---|---|---|
| E1, E8 | `claude --version`; `claude install --help`, `claude update --help` | `2.1.332`; native install, self-update |
| E2 | `claude --help` | The flags cited above. `--tools`: "Built-in tools"; `--strict-mcp-config`: "Only use MCP servers from --mcp-config"; `--no-session-persistence`: "can't be resumed"; `--permission-mode` includes `manual`, `dontAsk`; `-p` skips the trust dialog; `--bare`: "OAuth and keychain are never read" |
| E3 | `claude auth login --help`, `claude auth status --help` | `--claudeai` default; `--json` |
| E4 | `claude auth status --json` (values redacted) | `loggedIn`, `authMethod: "claude.ai"`, `subscriptionType` |
| E5 | `claude mcp login --help` | "HTTP, SSE, or claude.ai connector"; `--no-browser` |
| E6 | `claude -p "Reply with the single word OK. Do not call any tools." --output-format stream-json --verbose --tools "" --no-session-persistence --permission-mode dontAsk --permission-prompts none --setting-sources project`, empty directory, stdin open | Both connectors `connected`, 67 tools, `apiKeySource: "none"` |
| E7 | E6 without `--setting-sources project` | First event `system/hook_started` |
| E9 | E6 with `</dev/null`; then with `(sleep 6) \|` | No servers, 0 tools; then one `connected`, one `pending`, 8 tools |
| E10 | E6 without `--verbose` | Exit 1: "When using --print, --output-format=stream-json requires --verbose" |
| E11 | E6 with `(sleep 6) \|` and `--strict-mcp-config` | No servers, 0 tools at all (one run) |
| E12 | Listing Claude Code's config directory (structure only) | `projects/<encoded working dir>/<session-id>.jsonl` |
| R1 | `rlx --version` | `rlx 0.10.1`; source read at `c6b523c3` |
| R2 | `rlx --help` | `login` (AISquare), `ui`, `fleet` ("each a tmux pane") |
| R3 | `rlx --json accounts list --help` | `--usage`, `--refresh` |
| R4 | `rlx --json connectors list` | `{"error":"not_implemented",…}`, exit 70 |
| R5 | `rlx upgrade --help` | `--yes` "required off a terminal" |
| R6 | `rlx serve --help` | MCP server, `--stdio`, `--port`, bearer token |
| R7 | `rlx remote --help`; `rlx remote serve --help` | Phone access, password, `regenerate-password`, devices; `--auto-off MINUTES`, ngrok |
| R8 | `rlx watch --help` | `--detach` "in a window of the fleet's tmux server" |
| T1 | wry 0.57.4, tauri-runtime-wry 2.12.5, tauri 2.12.7 sources (crates.io) | wry `src/lib.rs` :1029, :2642-2643 Windows injects init scripts into subframes; :1174 Linux iframe IPC reports the main frame's URL. `custom_protocol_workaround.rs:21-27` swaps `{scheme}://` for `http(s)://{scheme}.` (any host), only on the start URL (`webview2/mod.rs:628-633`); `webview2/mod.rs:1058-1060` serves only `http(s)://{scheme}.*`. `wkwebview/class/wry_web_view_delegate.rs:49-60`, `:98` and `webkitgtk/mod.rs:740-757` pass script messages from any frame to the IPC handler; `wkwebview/mod.rs:692-697` only `window.ipc` is main-frame-only. `wkwebview/navigation.rs:64-102`, `webkitgtk/mod.rs:563-590` handle every navigation; `webview2/mod.rs:790` only `NavigationStarting`; `:525-526`, `:1006` IPC on the top-level `WebMessageReceived`. `webkitgtk/mod.rs:342-344` no X11 data; `:698-702` GtkBox `pack_start` fills; `:978-997` `set_bounds` moves only X11 or GtkFixed children. tauri-runtime-wry `src/lib.rs` :379 `add_child` is a `WindowChild`; :5179-5182 built into the window's vbox; :5109 every webview gets an IPC handler. tauri `src/error.rs:166-167` bad invoke key rejected; `manager/webview.rs:164` main-frame-only flag; `scripts/ipc-protocol.js:61-66`, `:84` `postMessage` fallback; `webview/mod.rs:1978-1989` registered schemes are local; `:2080-2083` app commands ACL-checked only with a manifest or non-local origin; `:2082` channel-fetch exemption; `ipc/channel.rs:44-45`, `:496` per-webview queue; `ipc/authority.rs:477-478` webview or window label; `window/mod.rs:1224-1226` `add_child` needs `unstable`; `app.rs:2648` scheme handler sees the webview label |

## 19. Terminals

An agent's view (§20) shows the agent's real terminal and drives it: its tmux pane or its rlxd PTY, with the current screen in its colours, its live output, and every key typed. The web side is src/terminal/ (xterm.js 6 with WebGL and Unicode 11 widths); the core side is src-tauri/src/terminal/.

**One interface, two hosts.** The UI talks to a `TerminalBackend`, with these operations:
- list panes;
- open (the current screen, then the live stream);
- write (text, raw bytes, a named key, or a paste);
- resize;
- ack;
- close.

There are two: `TmuxBackend` (below) and `RlxdBackend` (**rlxd**, further below). The backend is chosen per agent, by rlx 0.11.0's `fleet ls` `host` (`tmux` | `rlxd`). A row without one, as every row from rlx 0.10.2 is, is tmux's. A view's target carries its host (`{host: "tmux", socket, paneId}` or `{host: "rlxd", ptyId}`), and the core sends it to that host's backend. The agent list marks each agent with its host, small and muted beside its name.

**Transport: tmux control mode, one client per session.** The client runs:

```
tmux -u -N -S <path> -C attach-session -E -t <$id> -f ignore-size,no-output,pause-after=5
```

The server is named as `Socket::flags` names the agent's socket: `-S <path>` for a path (`socket_at`, `agent.socket_path`), `-L <name>` for a name (`agent.tmux_socket`). The target is the session's `$id` from `list-sessions`.

It reads `%output` (the pane's own bytes, exactly as the program wrote them) and writes xterm.js from them. The first screen comes from one chained command:
1. `list-panes` with the pane's facts: size, cursor, alternate screen, scroll region, and the wrap, insert, keypad and mouse modes. The mouse modes are 1000 (`#{mouse_standard_flag}`), 1002 (`#{mouse_button_flag}`), 1003 (`#{mouse_all_flag}`), SGR and UTF-8. 1003 is never read from `#{mouse_any_flag}`, which is on when any of 1000, 1002 or 1003 is: a pane that asked for clicks only would get every move reported. A flag an older tmux doesn't know expands to nothing and counts as off;
2. `capture-pane -e -N -S -2000`: the history and the screen, with their colours;
3. `capture-pane -a`: the saved main screen, when a program is on the alternate screen.

These are turned into one escape sequence that rebuilds the screen, the scroll region, the modes and the cursor. Weighed:

| Option | Fidelity | Latency | Idle CPU, ~15 panes | Effect on other clients |
|---|---|---|---|---|
| **Control mode (chosen)** | The pane's exact bytes, plus a capture for the first screen | Pushed as written | None while idle: a blocked read; panes no view shows are paused | None: `ignore-size` keeps it out of window sizing; it selects nothing |
| Polling `capture-pane` | Snapshots only: fast output between polls is lost, the cursor and modes are guessed | The poll interval | Constant: a tmux call per pane per tick | None |
| `pipe-pane` | Raw bytes but no first screen | Pushed | Low | Takes the pane's only pipe, which rlx or the user may hold |
| A normal client in a PTY | tmux's own rendering, status bar included | Pushed | Low | Sizes windows to the app's view and changes the session's current window |
| A grouped session (`new-session -t`) | As a normal client | Pushed | Low | Creates a session, which rlx.app never does |

**Idle CPU and flow control.** Nothing polls.
- Panes no view shows are paused for this client (`refresh-client -A '%N:pause'`), so tmux sends nothing for them. They are never set to `off`, which can stop a pane's output when every attached client is a control client.
- The first view turns `no-output` off.
- `pause-after=5` pauses a pane this client falls 5 s behind on; the app then catches up by redrawing it.
- xterm.js acknowledges what it has written, counted in UTF-16 code units. A view that would go over 4 Mi units unacknowledged is sent nothing more. Only what was sent is counted, so once the view has acknowledged all of it, it is redrawn from a fresh screen. If nothing was outstanding, the redraw happens at once.
- The reader thread never waits on the webview.
- WebGL draws only the shown view. Hidden views keep their stream and buffer but draw nothing (WebKit caps live WebGL contexts).

**Stability rules, and what holds each.**
1. *rlx.app never starts a tmux server, and never ends a process.*
   - Every tmux call carries `-N`, which never starts a server.
   - Every command passes the allowlist in allowlist.rs, the one place tmux commands are named. Allowed: `attach-session`, `list-sessions`, `list-panes`, `capture-pane`, `send-keys`, `set-buffer`, `paste-buffer`, `delete-buffer`, `refresh-client` and `resize-window`, with per-command flag checks (for example, `refresh-client -A` takes only `pause` and `continue`, and buffers must be the app's own `rlxapp-paste-*`).
   - Tests fail in any of these cases:
     - the list changes without review;
     - a destructive or disruptive command joins it (`kill-*`, `respawn-*`, `run-shell`, `detach-client`, layout and current-window commands, and the rest);
     - a product source outside the allowlist names one;
     - a process is started anywhere but `ToolEnv` (env.rs);
     - tmux is spawned outside tmux/mod.rs and tmux/control.rs.
   - With no server, the screen says "No rlx fleet is running" and does nothing else. Agent lifecycle is `rlx fleet …`'s (§20).
2. *Quitting, crashing or force-quitting the app leaves every server and pane as it was.* The app's only presence on a server is its control clients. They are its child processes, reading its pipe: however the app ends, the pipe closes and tmux drops that client. `-E` keeps the client from touching the session's environment.
   - Tests on a private server check that the server, every pane and every pane's process survive a closed view, a clean exit and SIGKILL of a process holding views, and that no client is left.
   - scripts/mac-terminal-check.sh checks the same on the real app.
3. *An agent's window is never sized for the app's view.* `ignore-size` clients don't count in window sizing. The view instead fits its font (from 7 px up to the size set in Settings › Appearance, 13 by default) to the pane's columns and rows.
   - A pane too big for the box even at 7 px scrolls inside the box. It is never cut, and the page never overflows.
   - The only resize is the user's: the view's ⋯ menu → **Fit the agent's window to this view** sends `resize-window -x -y`. That sets the window's `window-size` to `manual`, as rlx's TUI does when it forwards its own size.
   - The size then holds until the next `resize-window`. rlx's TUI sends one when it forwards its own size, so it sizes the window again. A plain tmux client, such as `rlx fleet attach` or `tmux attach`, doesn't, because the window stays `manual`. `tmux -L asq set-window-option -u -t <window> window-size` hands sizing back to the window's clients.
4. *One allowlist, tested*, as in rule 1.
5. *Tests never touch the fleet.* They use `tmux -L rlxapp-test-<random> -f /dev/null` with dummy programs, and kill only that server. No test reads `~/.rlx`. CI installs tmux on macOS and Linux and makes these tests required there (`RLXAPP_REQUIRE_TMUX=1`).

**rlxd.** `RlxdBackend` (src-tauri/src/terminal/rlxd/) shows rlxd's PTYs, rlx 0.11.0's agent host. It speaks rlxd's protocol v1: newline-delimited JSON frames, `hello` first. It maps:
- list → `pty.list`;
- open → `pty.subscribe {pty_id, read_only: false, keep_trailing_spaces: true, include_modes: true}`. Its `pty.snapshot` comes first; then `pty.screen {pty_id, scrollback: 2000, keep_trailing_spaces: true, include_modes: true}` gives the same screen with its history, as tmux's capture does. That screen is the view's Screen, and the stream's `pty.output` (`bytes_b64`) is its Output. An output event no later (`seq`) than the screen is already in it and is dropped. Both requests ask for the screen whole (rlx 0.11.0 #92 and #95), and both are built in one place (`screen_params` and `subscribe_params` in rlxd/mod.rs, with rlxd-proto's builders), so every snapshot of the stream is whole too:
  - `keep_trailing_spaces` makes the text `capture-pane -e -p -N`'s, as the tmux backend captures it: a row's trailing spaces are kept, so a cell an SGR coloured at a row's end (a background bar that runs to the edge) is kept.
  - `include_modes` adds `modes` and `main_screen`. rlxd's seed is tmux's (`seed` in rlxd/screen.rs builds tmux's `Facts` from the screen), and each mode goes into the fact of the tmux format rlxd-proto names for it: `scroll_region`, `wrap`, `insert`, `origin`, `cursor_keys_app` (`#{keypad_cursor_flag}`), `keypad_app` (`#{keypad_flag}`) and the five mouse modes, `mouse.any` being 1003 (`#{mouse_all_flag}`, never `#{mouse_any_flag}`). `main_screen.text` goes under the alternate screen as tmux's `capture-pane -a` does, and `main_screen.cursor` is where the cursor goes back to when the program leaves it (null after `?47h` or `?1047h`, which save none). tmux's seed doesn't read `#{alternate_saved_x}` and `#{alternate_saved_y}` yet, so a tmux view opened under a full-screen program puts the cursor back at the end of the main screen's last row instead.
  - Three modes have no fact, as tmux's seed reads no format for them: `bracketed_paste`, `focus_events` and `extended_keys` (`#{pane_key_mode}`). None changes what the view does: a paste goes to rlxd as a paste and named keys by their names, and rlxd brackets and encodes them for the program's modes (as tmux does); the view drops the focus reports xterm.js would send.
  - So a view opened (or redrawn) after its program set its modes takes them on: it sends mouse events while the program tracks the mouse, output inside a scroll region draws where the program means it to, and the main screen comes back when the program leaves the alternate one. An rlxd from before #92 and #95 ignores both params: its text drops trailing spaces, and the view starts with a fresh terminal's modes;
- write → `pty.write {pty_id, text | keys | paste}`;
- resize → `pty.resize {pty_id, cols, rows}` (Fit, rule 4 below), then a fresh screen with its history;
- a size change, anyone's (rlx's TUI, `rlxd attach`, Fit) → rlxd (rlx 6a989231b) sends every `pty.subscribe` stream of the PTY a fresh `pty.snapshot` at the new size, in order with the output: at most one per 100 ms while a window's edge is dragged, and none for the same size. (rlxd's additive `pty.resized` event is for the `pty` topic's readers; a stream gets the snapshot instead, and the view ignores `pty.resized`, as it ignores any event or key it doesn't know.) A snapshot has no history, since `pty.subscribe` takes no `scrollback`, so the view keeps its scrollback by this rule (`ViewState::snapshot` and `refetch` in rlxd/mod.rs):
  - The snapshot is drawn at once, so the view follows the size live.
  - Once the snapshots have stopped for 250 ms, or 2 s after the first of a steady run, the view is redrawn once from `pty.screen` with its history: open's params, never `limit` (which keeps only the first rows, the oldest history). It is never a request per snapshot: while snapshots keep coming, it costs one `pty.screen` of up to 2,000 lines and one redraw every 2 s, then one more 250 ms after they stop. At most one `pty.screen` is in flight per view, and it holds the view's state across the request, as a resync does, so output after its `seq` is drawn once.
  - A snapshot the view already has (its `seq` not past the last screen's, at the same size) is dropped. So after Fit's own resync, a snapshot of the new size that rlxd took before the resync's screen is dropped, and one it took after is drawn, then redrawn with history. A screen with history drawn meanwhile (Fit's resync, a lag's resync) is the redraw, and no refetch follows.
  - A refetch that fails leaves the snapshot on screen, and the view goes on. A snapshot with `exited: true` shows its last screen and ends the view with its reason, with no refetch after it. A view that fell behind gets its history from the resync it gets once it has acknowledged what it was sent. Closing the view, or its end, drops a pending refetch: its thread ends with it, and it holds no connection of its own;
- ack → the same 4 Mi-unit high-water mark as tmux's, and the same recovery: a view that fell behind is redrawn from `pty.screen` once it has acknowledged what it was sent;
- close → the view's connection is shut. The PTY goes on.

*Transport.* rlxd-client (rlx's own crate, pinned to rlx rc/0.11.0 at 6a989231b until 0.11.0 is tagged) gives the home's paths, the ownership checks and the wire types. The connection itself is the app's (rlxd/conn.rs): rlxd-client's `Connection` keeps its socket private, so a view's blocked read couldn't be woken when the view closes.
- Where: macOS and Linux connect to `<home>/run/rlxd.sock`, or `/tmp/rlxd-<uid>/<hash>.sock` when the home is nested too deep for a socket path. Windows opens `\\.\pipe\rlxd-<hash>`.
- Before the token goes out, the socket must be this user's: a private short-socket folder, a socket this user owns, and a peer whose uid is this user's. On Windows the pipe's server must run as this user (its SID). Anything else is refused and nothing is sent.
- `hello {token, protocol_version: 1, client: "rlx.app", client_version, role: "tui"}`, the token read from `<home>/rlxd/token`. rlxd answers any hello it can't read with `unauthorized`, a wrong token included, so the app says "rlxd refused the connection (token or hello)" and blames neither. `incompatible_protocol` (and `invalid_params`, `invalid_request`) still says "needs rlx 0.11.0".
- rlxd allows one stream per connection. So each open view has its own connection, which carries only its `pty.subscribe`. The requests (`status`, `pty.list`, `pty.screen`, `pty.write`, `pty.resize`) share one more. Windows' synchronous pipes serialize a handle's reads and writes, so a write never goes on a connection a reader is blocked on.
- Closing a view shuts its socket down, which ends the blocked read at once. On Windows a synchronous pipe read can't be cancelled without `unsafe` (which the crate forbids): the view stops delivering at once, and its reader ends with the next frame.
- On macOS and Linux a request waits at most 10 s for its reply, `hello`'s included (the limit is set as the socket connects), and a view's stream at most 10 s for its first frame (then as long as its PTY is quiet). Windows has no read timeout on a pipe, so there is no reply limit there: a hung rlxd holds a write, a list or an open until it answers or stops.

*Why role `tui`.* It is what the view is: a terminal on a PTY, typed into by a person, and rlx's own TUI's role. Of the four roles, `tui` and `cli` may write and resize PTYs; `app` may only read them (and is the signed app's gate role, with a credential to hold); `remote` reads none. `cli` is rlx's command line. And `status` counts `tui` connections apart, so the lazy rule below is visible from outside. `tui` may also call `pty.spawn` and `pty.kill`; the allowlist below is what keeps the app from them.

*Lazy connection.* Only an open view of a live PTY holds anything: its stream's connection, and the request connection (opened by the first call that needs it). A list, a status or a write with no such view connects, asks and lets go. So with the agent list shown and no rlxd view open, `status` shows no `tui` client. rlxd is asked for its PTYs only when the list has a running rlxd agent (one with a PTY); an ended agent's row (`fleet ls --all` keeps them) asks nothing. When a view's PTY ends, its stream is shut at once, though the view stays open until the app closes it. With the last such view closed or ended, nothing is held, so rlx's cleanup can wind rlxd down.

*Stability rules, and what holds each* (rlxd's own, in the spirit of tmux's above):
1. *rlx.app never starts or stops rlxd, and never makes or ends a PTY.*
   - Every method passes `RLXD_METHODS` in allowlist.rs, the one place rlxd methods are named: `hello`, `status`, `pty.list`, `pty.screen`, `pty.subscribe`, `pty.write` and `pty.resize`. `hello` only ever says role `tui`, with no gate credential.
   - Tests fail if that list changes without review, or if `pty.spawn`, `pty.kill`, `stop` or any other lifecycle method (runs, jobs, settings, gate, connectors) joins it. A source scan fails if product code outside allowlist.rs names one.
   - The tripwire: no product code looks for an rlxd binary, names `serve`, `--start`, `--detach` or `here`, or starts a process from terminal/rlxd/.
2. *Connect lazily*, as above. Tested, by rlxd's own `tui` count: 0 after a list (with or without a running rlxd agent) and after a list whose only rlxd agent has ended; 2 with a view open; 0 once it is closed; and 0 when a still-open view's PTY ends, with no list after. scripts/mac-terminal-check.sh `--rlxd` checks the real app: 0 with the agent list shown and no view, 2 with the rlxd view.
3. *rlxd not running*: the screen says "rlxd isn't running", and nothing is started. An older rlxd, or another protocol version: "needs rlx 0.11.0".
4. *`pty.resize` only from ⋯ → Fit the agent's window to this view.* Opening a view never sizes the PTY (tested).
   - Fit is a person's click, and always works: a plain `pty.resize` (`resize_params`, exactly `{pty_id, cols, rows}`, tested), never `unless_owned`, which leaves a size another client owns alone. The app never claims a size: `pty.claim_size` is off the allowlist.
   - So Fit doesn't own the size. rlx's TUI shows live rlxd panes and claims their size, and it takes the size back only when its person acts there: opens the pane (unless another client owns the size), resizes their terminal, types into it, or clicks where the program receives it. It does so once, and only if the size differs. Seeing the size change never makes it take the size back, so a Fit holds until someone acts in a client that sizes the PTY.
5. *The listed-target gate covers rlxd.* A pty id from the webview is checked as it is read, and a view opens only a PTY the last list showed (tested with a second, unlisted PTY of the same rlxd).
6. *Input is a person's typing only.* Text, named keys (tmux's names, the same as the tmux backend's) and pastes; rlxd brackets a paste for a program that asked. A write over 128 KiB (rlxd-client's `MAX_PTY_WRITE`, counted in UTF-8 bytes) is refused whole, with a message, and never split: a split bracketed paste would break the paste. rlxd's own `write_too_large` and `frame_too_large` say the same. Tested at exactly 131,072 bytes (sent) and 131,073 (refused).
7. *Streams.* A fresh `pty.snapshot` mid-stream (a size change, anyone's, or rlxd's own recovery when a stream lags) redraws the view at once, then once more with its history (the snapshot rule above). A `daemon.gap` with topic `pty` redraws it from `pty.screen`. `pty.exited` ends the view with what ended it (exit status, signal, or rlxd's error), as does the stream's closing reply. A stream that ends with its PTY says so first (`pty.exited`, or a snapshot with `exited: true`), except when rlxd itself stops.
   - Tested with a stand-in `pty.screen`: a snapshot is drawn, then redrawn with history once the snapshots stop; ten in a second make one refetch; a run that never stops still refetches at the cap; a view closed or ended meanwhile makes none; one the view already has is dropped; a failed `pty.screen` leaves the snapshot and the view goes on; `exited: true` ends the view; `pty.resized`, an unknown event and unknown keys change nothing.
   - Tested against rlxd at the pin, each with output running: another client's resize, a drag of ten sizes in under 1 s (as rlx's TUI claims them) and Fit. Each view ends at the last size with its history, and a fresh terminal written what the view was sent holds every line once, in order, and shows what the agent's terminal shows. A PTY killed right at the start, and one killed while its view is far behind, both end the view, and nothing is held after.
8. *Tests use a private rlxd only.* rlxd/testkit.rs starts one on a temp home (`RLX_HOME=<temp>`, with rlx and Claude Code named as paths that don't exist) and stops it. The dummy PTYs come from the test's own `cli` connection, never from the app's code. CI builds rlxd from rlx at the pinned rev (`cargo install --git … --rev "$RLXD_REV"`, cached by it) and makes these tests required on macOS and Linux (`RLXAPP_REQUIRE_RLXD=1`). `RLXD_REV` is ci.yml's one statement of the rev, and a step fails unless src-tauri/Cargo.lock's rlxd-client is at it, so a re-pin can't leave CI testing an older rlxd.
   - Quitting, crashing or force-quitting the app leaves rlxd and every PTY running, with the same ids and pids, and no `tui` connection left: the connections are the app's sockets, and the OS closes them however it ends. Tested with a clean exit and SIGKILL of a process holding views, and in scripts/mac-terminal-check.sh `--rlxd` on the real app.

*When rlx's `agent.send_keys` lands (0.11.0 handoff 1.8).* Sends that aren't a person typing in a view, such as an app action that answers an agent, are not in this backend: they will go through that verb, by agent id, with rlxd's guards (the write gate, the audit line, the caps, the action lock), never through `pty.write`. Then:
- `agent.send_keys` joins the allowlist with its own reason and params check, after review;
- the agent's host stops mattering for such sends, since rlx routes the verb;
- a view's typing stays on `pty.write`, and nothing else here changes.

**One home.** home.rs resolves rlx's home once, as rlx 0.10.2 does: `RLX_HOME`, then `AISQUARE_HOME` (the first set and not empty; a leading `~` is the user's home). An explicit value wins, unless it names `~/.aisquare` itself, by any spelling, which counts as the default. Otherwise it is `~/.rlx` if it exists, else `~/.aisquare` if it exists, else `~/.rlx`. The variables are the login shell's; the user's home directory is the one rlx inherits. `home::of` is the one call: rlxd is reached at its answer, and `fleet::run`, the one runner every rlx call goes through (the agent list's and the fleet shell's alike), sets `RLX_HOME` to it. So the app, rlx and rlxd never disagree on the home. The engine home's guard (engine_home.rs, which keeps the engine adapter off the owner's real home) refuses every place this resolver can find it: `~/.rlx`, `~/.aisquare`, a link into either, and the home `RLX_HOME` or `AISQUARE_HOME` names, unless that is the app's own sandbox (`~/.rlx-sandbox`, however it is spelled): a shell that points rlx at the sandbox leaves it the sandbox, where refusing it would refuse the default. A sandbox that is a link counts by its target: linked to `~/.rlx` or `~/.aisquare`, it is refused as they are. The engine adapter's rlxd is told the engine home as `RLX_HOME`, which rlxd reads first, and as `AISQUARE_HOME` too (`engine_env`), so an inherited value of either never reaches it. Every branch is unit-tested on temp folders; no test reads `~/.rlx`. And home.rs is held to rlx's own table of where the home is (src-tauri/src/terminal/fixtures/home-rule.json, which rlx's rule and rlxd-client's are held to too): every case must resolve to the table's home, and reach rlxd where rlxd-client's answer does. CI fails unless that copy is rlx's at `RLXD_REV`.

**Finding agents.**
- The fleet shell finds them (§20): projects from `rlx --json project list` (the ones with a fleet codename), then `rlx --json fleet ls --all --project=<project.id>` for each, in parallel, capped at 15 s. Every rlx call carries `RLX_HOME=<the home>`, set in `fleet::run` (**One home**, above).
- A row whose `host` is `rlxd` is opened by its `agent.pty_id` (32 lowercase hex digits), while `pty.list` still has that PTY. Its `pane_id`, `socket_path`, `tmux_socket` and `tmux_session` are null, as a tmux row's `pty_id` is.
- Every fleet read sets the listed-target gate (`Terminals::set_listed`): the panes and PTYs it showed, every project's, rlxd's included. A project rlx didn't answer for keeps what it showed last. A view may open only those, and a view whose target the last read no longer shows takes no keys and no size until it is closed.
- That is the only writer of the gate in the app. The older agent list by codename (`Terminals::agents`, which also fell back to the server's `asq-<codename>` session names) is only the terminal tests' now; its `terminal_agents` command and capability are gone.
- Each agent's pane is opened on the socket rlx recorded for it: `socket_at`, then `agent.socket_path`, then `-L agent.tmux_socket`. The pane is `agent.pane_id`. The `-L asq` path is never computed.
- Ended and held rows have no pane to open (`held` is read as a bool, a null as false, so one null never loses a project's listing). Panes no agent claims are listed by their window name.
- `RLXAPP_TMUX_SOCKET=<name or path>` shows that server instead and doesn't ask rlx. It is for screenshots and checks on a private server. Set to anything that isn't a socket, it makes the screen say so and show nothing. It never falls back to the fleet.
- A view can open only a pane (or PTY) the last list showed. The app keeps those targets and refuses any other, and a socket or pty id sent from the webview is checked as it is read. Keys and sizes go only to views opened that way. The webview can't reach another server, or a pane or PTY no agent list showed.

**Environment.** A Finder-launched app inherits launchd's environment, not the shell's.
- On first use the app asks the login shell once, non-interactively, with a 5 s cap: `$SHELL -l -c '/usr/bin/env -0'`, with `RLXAPP_RESOLVING_ENVIRONMENT=1` set.
- It keeps `PATH`, `RLX_HOME`, `AISQUARE_HOME`, `TMUX_TMPDIR`, `LANG` and `LC_*`. With `SHELL` empty it asks no shell and uses its own environment (the checks use that).
- The shell is non-interactive because `~/.zshrc` often starts or attaches tmux, prints, or prompts. The trade-off: a variable exported only in `~/.zshrc` (`RLX_HOME`, say) isn't seen. Set it in `~/.zprofile` or `~/.zshenv`.
- Missing tools are then looked for in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/usr/bin` and `/bin`. If tmux or rlx is still missing, the screen says so ("tmux not found", "rlx not found") and does nothing else.
- `TMUX` and `TMUX_PANE` are removed from every child, so an app started from inside tmux behaves the same.

**Keys and input.** While a terminal has focus, every key goes to the agent except F12, which hands focus back to the app (Enter or a click returns it).
- Named keys go by their tmux names (`send-keys -t %3 C-c`), so tmux encodes them for the pane's modes.
- Text and raw bytes go as hex (`send-keys -H`), in 256-byte chunks.
- A paste goes through the app's own buffer (`set-buffer -b rlxapp-paste-…`, then `paste-buffer -p -d`), so a program that asked for bracketed paste gets it.
- ⌘ shortcuts stay the app's, as in any macOS terminal.
- Queries a program sends to its terminal (device attributes, cursor reports, colours) are answered by tmux. xterm.js's own answers are dropped, or the agent would read them as typing.

**Look.** Colours come from the theme tokens (xtermTheme.ts): background, foreground, cursor, selection, and the 16 ANSI colours from the status and accent tokens. The main window's CSP (`style-src 'self'`) blocks the `<style>` elements xterm.js adds and the `style` attributes its DOM renderer sets (24-bit colours), so cspStyles.ts applies both through CSSOM: `<style>`s become constructed stylesheets, and a blocked attribute becomes the element's `style.cssText`. CSSOM isn't governed by CSP, so the CSP stays as it is. WebGL draws the shown view; xterm.js's DOM renderer draws when WebGL is unavailable or lost, and scripts/mac-terminal-check.sh shoots both.

**Windows.** The tmux backend reports "Terminals need tmux, which is unavailable on Windows."; its tests are skipped there, and it compiles. On Windows, agents' terminals are rlxd's (ConPTY), reached over its named pipe: `RlxdBackend` compiles there and its unit tests run. Its integration tests run on macOS and Linux only: their dummy PTYs are POSIX `sh` scripts.

**Measured.** scripts/mac-terminal-check.sh runs the real app on a private server with ten stand-in agents. It reports:
- idle CPU and memory with 0, 1 and 10 views;
- keystroke latency;
- window-only screenshots in both themes;
- the quit check.

With `--rlxd <binary>` (CI passes the rlxd it builds), it then runs the app again in fleet mode over a private rlxd on a temp home, a private `asq` server under a temp `TMUX_TMPDIR` and a stand-in rlx, and reports idle CPU and memory with one tmux view against one rlxd view, window-only shots of the rlxd view, the lazy connection (rlxd's `tui` count: 0 with the list shown and no view, 2 with the rlxd view), and that rlxd and its PTY outlive the app.

The test build has the cargo feature `terminal-drive` (src-tauri/src/terminal/drive.rs). It lets the script drive the UI; releases never enable it.

**A focused terminal at idle (macOS).** Measured 2026-12-08 on the release test build, Apple M4 Pro, macOS 27.2.1. `scripts/mac-fleet-idle.sh --view terminal` opens agent-1's view on a private server with ten stand-in agents and gives its terminal focus, as a click does. It then samples four states for 120 s each: focused; focus out (F12: the window still key, focus on the view's frame); hidden; background. `--ab-focus N` pairs the terminal focused with focus out, 10 s each, the window key all through. Total is the app, WebKit, the tmux clients and the server, in % of one core:

| | Focused | Focus out (F12) | Background | Hidden |
|---|---|---|---|---|
| agent-1's view open | 1.37 | 0.18 | 0.19 | 0.15 |
| No view (the Fleet screen) | 0.25 | — | 0.14 | 0.10 |

The page itself does nothing at idle: it asks for no frames, makes no WebGL draws, and changes its DOM only at the fleet's 30 s read. WebKit's GPU process stays at its floor (about 23 MB) in every state but for a second after each read, so this is not what a running seconds tile costs (§5).

The cost is WebKit's own caret in xterm.js's helper textarea. That textarea is invisible (`opacity: 0`); the cursor on screen is xterm.js's own, which doesn't blink. On macOS WebKit fades its caret in and out (`OpacityCaretAnimator`): about 10 rendering updates a second (11 keyframes in each 1 s cycle, the first and last the same), each with a layer commit to the app, for as long as a caret sits in a focused text field of the key window. In paired rounds the focused terminal costs app + WebKit +1.18 ± 0.07 % over focus out (+1.1 to +2.9 % across runs, more while the machine is busier), and WindowServer about +3 to +4 % in the rounds the rest of the screen left quiet.

Tried at run time, with no change to the product: `caret-color: transparent`, a `clip-path` on the textarea, the textarea on its own compositing layer (`will-change`), and the last two together. None changed it: the animator schedules its updates whatever the caret paints. WebKit doesn't support `caret-animation`. The animator stops only when:
- the window isn't key;
- no caret sits in a focused editable element;
- the person has turned on "Prefer non-blinking cursor" (Accessibility › Display).

So what a person can do today is turn on System Settings › Accessibility › Display › "Prefer non-blinking cursor": WebKit's caret then stops fading. The setting is system-wide: every app's text caret stops blinking, not only rlx's. WebKit reads it in the app's process from Accessibility.framework. An app can't turn it on for itself: the only per-app override WebKit reads, the `ForceDefaultAccessibilitySettings` default, forces it off. With a range selected in the textarea instead of a caret, the focused terminal costs what the background does (+0.12 ± 0.09 % over focus out). That changes what the text field holds while the person types: input methods, dictation, VoiceOver and the Edit menu's Copy and Cut would all see the selection. So it is left open until it can be tried on a real Mac with real input methods.

## 20. Fleet shell

rlx.app is the GUI of rlx's TUI: the window opens on the fleet, and everything in it comes from rlx's JSON CLI. The web side is src/fleet/; the core side is src-tauri/src/rlx/, and every rlx call goes through the one runner in src-tauri/src/terminal/fleet.rs, which sets `RLX_HOME` from the one home resolver (src-tauri/src/terminal/home.rs).

**Screens.**
- *Sidebar* (FleetTree): "Fleet" with the live count, a refresh button and a + menu (Spawn agent…, Refresh now, Show every project / Only projects with agents). Below it, each project with its agents. A project row shows its live count, how many need you and how many are limited, and a ⋯ menu (Manager, Board, Settings). An agent row shows its role icon, label, state chip and account slot, and an agent on rlxd carries an "rlxd" mark ("Runs in rlxd"; tmux, the default, is unmarked). Projects without agents fold into one line. The foot lists the dashboards, then New dashboard, Newly created (with its count) and Settings, plus Runs only in the browser preview.
- *Project*: tabs Manager · Board · Settings, with Spawn agent.
  - Manager: the team strip and the manager's line, with "Start the manager" when there is none.
  - Board: Doing, Review, Blocked, To do and Other; Done and "Recent updates" fold.
  - Settings: the project's facts and a link to where new agents start.
- *Agent*: a header with the state chip, role, slot, where it runs (tmux or rlxd) and model, plus Details (what it is doing, its task, branch, folder and the rest: ids and paths behind the reveal). Below it the agent's real terminal (§19), in one deck for the window. The deck keeps up to 10 views (least recently used closes first), and closes all of them while the window is hidden.
- *Spawn* (dialog): Project, Role, Label (optional), Task (the board's open tasks), Account and First message.
- *No fleet*: "No rlx fleet is running" with `rlx fleet spawn manager` and a copy button.
- *Narrow windows* (under 720 px): one side at a time. The sidebar collapses into a "Fleet" crumb, and nothing overflows at 480 px (e2e/web/fleet.spec.ts checks every screen at 480 and 960, dark and light).

**No demo data in the native app.** src/compose/native.ts builds the native services. It builds no fake: no FakeEngine, and no preview fleet. The browser preview (src/compose/preview.ts) and the tests use the fakes. src/compose/native.test.ts checks both. It counts constructions, and it walks the static import graph from native.ts and main.tsx and finds no fake. Runs isn't real yet, so the native app hides it.

**One fleet source.** The UI reads the fleet through `FleetSource` (src/fleet/source.ts). Both its sources answer in the lines `rlx --json fleet ls --all --every-project [--follow]` prints (rlx 0.11.0, rlx fdd9fbcee):
- a snapshot per project, keyed on `project.id` (never the codename);
- `removed`;
- `synced`.

`applyLines` merges them. The app's source is `FollowFleetSource`: the follow stream below, with `PolledFleetSource` as its fallback. The browser preview has no stream, so it reads as before.

**The follow stream.** ONE long-lived `rlx --json fleet ls --all --every-project --follow` child, owned by the core (src-tauri/src/rlx/follow.rs).
- *What it prints* (bare `--json`, NDJSON): a snapshot per sidebar project, exactly what `rlx --json fleet ls --all <id>` prints, then `{"synced": true, "projects": N}` once. After that a line comes only when a project's app-visible facts change, or it is added (a snapshot) or gone (`{"project": {"id"}, "codename", "removed": true}`), at most one per project every 0.5 s. A line that isn't one of the three (not JSON, an error object) is skipped and counted. A line over 4 MiB ends the child, and the UI falls back.
- *How it starts*: with the same rlx path, environment and `RLX_HOME` as every rlx call (`fleet::command`), stdin `/dev/null`, stdout piped, stderr read with the first 8 KiB kept. At most one at a time: a start ends the follower there is (kill, then reap) under the same lock. A child that ends by itself is reaped with the lock taken only for each look, so a stop or a start never waits on it. The start batch has a read's limit: no `synced` within 15 s (a wedged tmux server, a locked store) and the core ends the child as a death (`stalled`); it may hold at most 64 MiB until then.
- *What the UI gets*: the reader frames the lines (a line may come in pieces, `\r\n` or `\n`), holds the start batch until `synced` and sends it whole, then each later batch as it comes. Each batch goes through a read's builder (`Shell::build_follow`): one tmux pane listing for the batch, rlxd's `pty.list` only when a snapshot has a running rlxd agent, then `listing::project`. A snapshot names its group by id only, so one `rlx --json project list` (a read: killed and reaped past its 15 s) names the groups: once for the start batch, and once for a later batch that brings a project the app hasn't seen; never per line. The listed-target gate, each agent's host, the sessions and the activity marks are kept as a read keeps them, so the sidebar shows the same thing either way (src-tauri/src/rlx/tests.rs compares the two, a named group included). A project without a codename is left out, as a read leaves it out; one that loses its codename mid-stream is removed. One gap: rlx prints a project again only when its agents change (rlx fdd9fbcee), so a project moved to another group, a group renamed, a pin or a nickname, with no agent change, shows at the stream's next start (the window shown again, Refresh), where the polled source showed it at its next full read. A spawn-host change after a set starts the stream again (`reread`, no retry).
- *Lifetime*: it runs only while the window shows. Hidden or minimised, the UI ends it (`fleet_unfollow`). The core also ends it, and tells the UI, when the window is closed to hidden or minimised (a minimised window loses focus or resizes on every OS, whether or not the webview sees itself hidden), and at exit (`RunEvent::Exit`). Ending it kills the app's own `Child`, then waits for it; nothing is found by name. Showing again starts it again: the new start batch ends in `synced`, and a project it didn't name is dropped. rlx's follower ends by itself when its parent goes, on SIGTERM or SIGINT, or when its stdout closes; on Windows a quiet closed pipe can't be seen, so the app always ends its child itself.
- *While it follows*: no slow timer, no watcher and no notice-driven read. The app's own actions show up through the stream. Refresh starts the stream again: its start batch is a fresh full read.
- *Fallback*: exit 2 before any line (rlx 0.10.x has no `--follow` and no `--every-project`: a usage error) makes the polled source the source per run (rlx is resolved once per run), under the rules below. Follow is tried again only when the user asks (Refresh); a stream that then syncs clears it, so hiding and showing follows again. Any other end is a death, whether after lines or before the first one (another exit code, a signal, a cap, no `synced` within 15 s, a spawn or a core call that failed: a start that failed for now): the polled source reads at once, and follow starts again after 2 s, 5 s, 15 s, then every 60 s (the core's backoff, where a start before then answers `wait`; the UI's own for follow calls that failed in a row). A stream that lived 60 s past `synced` starts the backoff over; so does Refresh. While a new stream starts, the polled reads pause (timer, watcher and actions); they resume if it ends before its start batch, and stop once a whole batch comes. A stream's end can reach the UI before the core's `following` answer (the two take separate paths): the reads it started then go on.
- *Read-only*: it starts no tmux, rlxd or rlx service and writes nothing (rlx fdd9fbcee: read-only, as `fleet ls` is), so a dead agent's row reads `exited` before rlx records its `ended_at` and `exit_status`. The core treats `exited` as ended wherever it looked at `ended_at` alone: the sidebar's rule (an exited agent shows only while its dead pane is up), the terminal join (no target) and whether rlxd is asked.
- *Clock-only changes print nothing*: a limited agent's "limit resets in 2h 10m (12:30)" is counted down in the UI from `limitResetsAt` (rlx's distance rules), on the shared minute ticker, only while such a detail shows.

**When it reads** (the polled source: the fallback, and the browser preview). One `rlx --json fleet ls --all` costs about 0.34 s of CPU, so there is no short fixed poll. A read happens only for one of these:
- *A notice from the watcher*: a window added, closed or renamed, or a session changed. A burst settles for 1.5 s, with at least 5 s between reads.
- *Focus, or showing again*, when the last read is over 10 s old. It is a full read if the last full one is over 5 min old.
- *The app's own actions*: that project, right after.
- *A slow timer while the window shows*: every 30 s focused, every 60 s in the background, none while hidden. It asks only the projects with a live agent, and none at all when no agent is live.
- *The user asking*: Refresh.

A full read is `project list` plus one `fleet ls` per project. Any other read asks only some projects.

**Activity gate.** A timed read is `ifActive`. Before asking rlx, the core checks tmux's `window_activity`, which moves whenever a pane prints. It skips a project whose panes printed nothing since its last read: no output means nothing changed that `fleet ls` would show. Three exceptions:
- a project read over 5 min ago is read anyway;
- a project whose windows changed is added back;
- a project whose last read listed a running rlxd agent is always read: its PTY prints nothing tmux sees.

A 10 s grace covers output racing the read. So a quiet tmux fleet costs a `tmux list-panes` or two per timer tick, and no rlx call until a project's last read is 5 min old.

**The watcher** (the polled source's; none while following). One listen-only tmux control client on the fleet's server:

`tmux -u -N -L asq -C attach-session -E -t <$id> -f ignore-size,no-output`

- The server is named as `Socket::flags` names it: `-L <name>` for a socket name (rlx's fleet is `asq`), `-S <path>` for a path.
- `-t` is the session's `$id` from `list-sessions`, never its name. It attaches to the first `asq-…` session, else the first session.
- rlx names each project's fleet session `asq-<codename>`. The app relies on it: a session so named is a fleet project's (a new one makes the next read a full read), the watcher picks one, and without rlx (a private server) each such session is a project.
- `-N` means it never starts a server.
- It sends no command after its attach, and it is sent no pane output.
- It reports `%window-add`, `%window-close` and `%window-renamed` (and their `%unlinked-` forms), `%sessions-changed`, `%session-renamed` and `%exit`.
- It runs only while the window shows. Hiding the window detaches it.

**rlx calls** (all `--json` but pause's help, every one with an explicit project except `project list`, `config` and that help: `--project=<id>`, or `-P <id>` for pause):

| What | argv | Read from the answer |
|---|---|---|
| The follow stream | `fleet ls --all --every-project --follow` | NDJSON. A snapshot: the Agents row's object, its `project` rlx's ProjectInfo (`id` string, required; `root`, `codename`, `nickname`, `onboarded_at`, `pinned_at` string or null; the group by id only, so its name comes from a `project list`: one per start batch, and one for a batch bringing a project not seen yet). `{"project": {"id"}, "codename", "removed": true}`. `{"synced": true, "projects": N}` |
| Projects | `project list` | an array; each: `id` string (required); `codename`, `name`, `nickname`, `root`, `group`, `onboarded_at` string or null; `pinned` bool or null |
| Agents | `fleet ls --all --project=<id>` | `project.id` string; `name`, `codename`, `tmux_session`, `spawn_host` (0.11.0) string or null; `agents` array. Per row: `state`, `detail`, `tmux_session`, `socket_at`, `host` (0.11.0; missing or null means tmux) string or null; `held` bool or null (null is false); `agent.id` and `agent.label` string (required); `agent.{role, pane_id, pty_id (0.11.0), tmux_socket, socket_path, task_id, branch, cwd, persona, created_at, ended_at, paused_at}` string or null; `agent.account_slot` and `agent.exit_status` integer or null; `agent.worktree` bool or null; `session` object or null, with `{model, effort, limit_resets_at, persona}` string or null |
| Board | `board --project=<id>` | `tasks[]`: `id` string (required); `number` integer or null; `title`, `status` string (missing is empty; null fails); `role`, `claimed_by`, `updated_at`, `detail` string or null. `events[]`: `kind` string (missing is empty); `ts` string or null; `payload.text` string, read if present |
| Stop | `fleet stop --project=<id> [--force] -- <label>` | the outcome |
| Restart, and Resume of a paused agent | `fleet restart --project=<id> -- <label>` | the outcome |
| Whether rlx pauses one agent | `fleet pause --help` (no `--json`; at most once per run) | exit 0, and its `Usage:` line naming a `label` positional after `pause` (any case) |
| Pause one agent | `fleet pause <label> -P <id>` (rlx cdf875981; only where the help said so) | the outcome: `fleet stop <label>`'s receipt, the row paused |
| Tell | `fleet tell --project=<id> -- <label> <text>` | the outcome |
| Spawn | `fleet spawn --project=<id> [--label=…] [--task=…] [--account=…] [--prompt=…] <role>` | the outcome; `agent.label` or `label` to open the new agent |
| Where new agents start | `config get fleet.host`, `config set fleet.host tmux\|rlxd` | `fleet.host` |
| Who owns the tmux server rlx just started (macOS, the relaxed tmux rule only) | `doctor --only fleet-hosts` (rlx 6a7c329e8; no project; once after such a start, on its own after the start's outcome, killed past 15 s or when the window hides or the app quits; never on a read; never the whole `doctor`) | a list of rows (`[]` when no host runs), exit 0 or 1 (1: a row failed); exit 2 from an rlx without `--only`; the row whose `name` is `fleet host tmux`: `status` and `detail` strings |

Any other key is ignored, so rlx may add keys. A key of the wrong type fails that answer: one project's `fleet ls` with a wrong type loses that project's read (it keeps its earlier agents), so the types above are part of the contract.

An outcome is the command's JSON with exit 0, or rlx's error object (`error`, `ref`, `hint`, `detail`, all strings, exit 1). The codes read:
- `unknown_key` from `config get fleet.host`: rlx before 0.11.0, so tmux, unchangeable.
- Exit 2 from a pause: rlx read the label as a usage error (an rlx before 0.11.0). The app's own `pause_unsupported` says "This rlx can't pause one agent; it needs rlx 0.11.0." and Pause is hidden for the run. A pause's other errors (`no_such_agent`; `fleet_error` for anything else pause refuses, a hand-over say; `fleet_unavailable` with no tmux) show as rlx wrote them: code, detail, then hint.
- Every other code is shown as rlx wrote it: its `hint`, else its `detail`, else the code. `host_unavailable` (a spawn whose host can't be used; from rlx 0.11.0 #88 also a restart or resume, with the agent's label as `ref`) shows its hint verbatim: Spawn's at the top of its dialog, scrolled into view, and Restart's or Resume's in a toast, both whole on screen at 960x640 and 480x640. An error's toast stays until it is dismissed; any other goes after 4.5 s.
- `invalid_value` from `config set` shows its detail when it has one: rlx 6a7c329e8 gives one in its own words (`invalid value for 'fleet.host': 'screen' (it is 'tmux' or 'rlxd')`, a fixture in src-tauri/src/rlx/fixtures/). rlx caee40c4b gives none (`{"error": "invalid_value", "ref": "fleet.host"}`, for a host it doesn't know and for tmux on native Windows alike), so the core words it from `ref`: "fleet.host takes tmux or rlxd.", and on native Windows "fleet.host takes tmux or rlxd; native Windows has no tmux." (`invalid_value_text`, src-tauri/src/rlx/actions.rs).
- A capacity refusal (`capacity_busy`: auto admission held a Spawn or Restart while the machine is busy) has only `retry_at <ISO time>` as its hint; its sentence is the detail. A hint of that form is never shown bare: the detail is, with "Try again after <the time, local>." when the time parses (`outcomeText`, src/fleet/context.ts). With no detail (rlx caee40c4b always gives one), a sentence stands in, never the bare code: "rlx is holding new agents while the machine is busy." for `capacity_busy`.

**tmux calls** (every one with `-N` and the server's `-L <name>` or `-S <path>`, through the allowlist):
- `list-panes -a -F '#{pane_id}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{session_name}\t#{window_name}\t#{pane_current_command}'`
- `list-panes -a -F '#{session_name}\t#{window_activity}'` (the activity gate)
- `list-sessions -F '#{session_id}\t#{session_name}'` (the watcher's session)
- the watcher's `attach-session`
- `tmux -V` (no server named, so it reaches none and starts none): the tmux's version, at most once per run, on macOS only, and only once a listing carried `spawn_host` (the relaxed tmux rule below)

**rlxd calls** (through `RlxdBackend`, role `tui`, over the lazy connection: connect, ask, let go unless a view holds it):
- `pty.list`, once per read, and only when a listing has a running rlxd agent (an rlxd row with a `pty_id`, not ended, not held). A PTY rlxd no longer lists is no target; the sizes come from it. If rlxd doesn't answer, the rows keep their targets and opening one says why.
- An open view's `pty.subscribe`, `pty.screen`, `pty.write` and `pty.resize` (§19).

**Which terminals open.** Every fleet read sets the core's listed-target gate (`Terminals::set_listed`) from what it listed: every project's panes and PTYs, rlxd's included. A project rlx didn't answer for keeps its earlier ones, and the sidebar keeps its agents (`applyLines`), since they are unknown, not gone. An agent view may open only those, so the webview can't open a pane or PTY the sidebar never showed. `write` and `resize` check the view's target against the current set too, so a view whose agent left the listing takes no keys and no size, even before the UI closes it. `ack` (flow control only) and `close` don't. src-tauri/src/rlx/tests.rs checks it through this path, on a private tmux server and a private rlxd.

**Actions, and what gates them.** The TUI's agent menu, through `rlx fleet …`:
- Tell on an agent with a process.
- Pause on an agent with a process, only where rlx pauses one agent (below).
- Stop on a live, paused or exited agent.
- Restart on every agent but a paused one.
- Resume on a paused agent: rlx resumes an agent with `fleet restart`.

Stop, Pause and Restart confirm (Stop offers Force); Resume and Tell don't.

**One start at a time per agent.** From the click until rlx answers (or the call fails), an agent's Restart and Resume are held: disabled wherever they are offered (the agent's header, its ⋯ menu, the project's manager line), saying "rlx hasn't answered this agent's last start yet.", and a second one that gets through sends nothing (`startAgain`, src/fleet/FleetProvider.tsx, kept per agent for the window, so a view opened meanwhile shows it too). They are always released, after a refusal or a failed call as after an answer. Other agents, and this agent's Stop, Pause and Tell, aren't held.

**Pause is one agent's, never a fleet's.** `rlx --json fleet pause <label> -P <id>` (rlx cdf875981, in 0.11.0) pauses ONE running agent as the TUI's Pause does: its process exits, and its label, task, worktree and session are kept. It sets no fleet-paused signal and leaves no auto-park mark, so a tell won't wake it; Resume (`fleet restart <label>`) starts it again. The app never sends `--all`, `--group`, `--managers`, `--force` or `--as`, and has no fleet-wide pause or resume.
- *Why the label is mandatory.* On every rlx 0.10.x a bare `fleet pause` pauses the WHOLE fleet, the agents building this app included, and on 0.11.0 one without a label still does. So the one argv builder (`Action::Pause`, src-tauri/src/rlx/actions.rs) always puts the label, as its own word, before `-P <id>`, and refuses before rlx starts when the label is empty or isn't a label (a leading `-`, whitespace, a NUL), or the project id is missing. On 0.10.x that argv is click's "unexpected extra argument", exit 2, raised while parsing before anything runs.
- *Detection, with no side effect.* rc builds of 0.11.0 still report `rlx --version` 0.10.4, so the version says nothing. The core asks `rlx fleet pause --help` instead (the same rlx and environment as the listings, killed past their 15 s), at most once per run: the first time a live agent's actions show, or a pause would go. It keeps the answer (`Shell::can_pause`, holding its lock while rlx answers, so concurrent askers share one call). Yes only when the help exits 0 and its `Usage:` line names a label positional after `pause`: typer 0.29, which rlx pins, prints `[label]`; click and older typer `[LABEL]`. Both versions' description says "label" too, so only the usage line counts. A help that fails, times out or names none is no: no Pause anywhere, and no pause is ever sent. Fixtures of both versions' help, rendered by typer, are in src-tauri/src/rlx/fixtures/.
- *Belt and braces.* A pause that still exits 2 turns the answer to no for the run and hides Pause; nothing is retried.
- *Gate.* Pause starts nothing, so like Stop it waits for no host; rlx's own refusal is shown as it wrote it. After a pause the row reads paused, by the follow stream or the polled source's read after the action, and Resume applies.

Spawn, Restart and Resume start a process, so both the UI and the core refuse them unless the host they would start it on already runs. Otherwise the app would make rlx start the tmux server from inside the app.
- Restart and Resume start the agent again on its OWN host, whatever `fleet.host` says (rlx 0.11.0's rule). A tmux agent needs the fleet's tmux server up. An rlxd agent goes: an rlx with rlxd agents starts rlxd detached from its caller (rlx #869). The core takes each agent's host from the last listing, and refuses an agent it didn't show (`not_listed`).
- Spawn starts on `fleet.host`: tmux needs the server up; rlxd goes. When the server is down and only the cached setting says rlxd, the core asks `config get fleet.host` again first (one call per spawn), since it may have been changed in a terminal.

The refusal says "Start the fleet from a terminal first (rlx fleet spawn …)". After every action the app reads that project again.

**The tmux rule, relaxed on macOS.** rlx caee40c4b (its #88) starts the fleet's tmux server disclaimed from its caller: `core/tmux.py` `start_disclaimed` runs `tmux -D` through posix_spawn with `responsibility_spawnattrs_setdisclaim` and `POSIX_SPAWN_SETSID` (`core/responsible.py`), so the server is its own responsible process and quitting the app that asked can't take it down. So on macOS a tmux start (Spawn on tmux, a tmux agent's Restart or Resume) goes while the server is down, and rlx starts it, when ALL hold (`relaxed`, src-tauri/src/rlx/mod.rs); otherwise the rule above, unchanged:
- the app runs on macOS (`cfg!(target_os = "macos")`);
- that project's own last answered listing (a read's or the follow stream's) carried a top-level `spawn_host`, which came in the same rlx change (0.10.x prints none). Another project's listing doesn't count, and a later listing without it takes it back;
- the tmux the app resolved is 3.2 or newer (`tmux -V`, asked once per run, only on macOS and only once a listing carried `spawn_host`; one it can't read counts as older): rlx needs `-D`, and on an older tmux it starts the server as before;
- the run isn't strict.

rlx's disclaimed start is best-effort: it falls back to the old start (the caller's, one log line) when macOS lacks the private functions, tmux has no `-D`, or posix_spawn fails. So after each such start the core checks who owns the server, if it now runs (src-tauri/src/rlx/check.rs): ONE `rlx --json doctor --only fleet-hosts` (rlx 6a7c329e8; a read, killed past 15 s), and its `fleet host tmux` row (rlx's `services/diagnostics.py` `_host_row`: `the tmux server asq runs (pid N); responsible: own`, or the owner's name, `warn` when an app owns it).
- *Only the narrow doctor.* `--only fleet-hosts` prints the whole doctor's `fleet host tmux` and `fleet host rlxd` rows, word for word, from the same function, and runs no other check: no Keychain, no network, no agent, nothing written (rlx's `doctor_only`). The whole doctor reads one Keychain item per Claude account (up to 5 s each when the Keychain is locked or asks), so it could pass the 15 s limit, and the app could be why macOS asks for the Keychain. The app never runs it, not even as a fallback: one argv builder (`doctor_argv`, src-tauri/src/rlx/actions.rs), and a test that no other code of the app names `doctor`. An rlx without `--only` exits 2 (a usage error, as for any option it doesn't know), which is a failed check like any other below.
- `ok` with `responsible: own`: nothing to say.
- Anything else (the row warns, names another responsible process, can't say who; no such row, as when no host runs and doctor prints `[]`; doctor fails, exits 2, says nothing readable, or times out; the check was ended because the window hid or the app quit): the run is strict, kept in the core (`Checks`), never cleared, so the rule above is back for the rest of the run, and the check's verdict is a notice, a whole sentence: "rlx doctor: <the row's detail>", or why there is none. The app says, in an error toast that stays until dismissed: "The fleet's tmux server may stop when rlx.app quits: restart the fleet from a terminal (rlx fleet spawn …). <notice>". The UI reads every project again then, so each project's gate comes back.

If the server is still down after the action:
- rlx answered: nothing was started, so there is nothing to own. Doctor isn't asked and the run stays as it was.
- rlx didn't answer (let go past the action's limit, 180 s, still running): it may start the server later, through its fallback as the app's, and every later start would see the server up and check nothing. So the run turns strict, with the notice "rlx didn't answer, so who owns the fleet's tmux server can't be told." Doctor isn't asked: there is no server to ask about.

*Two events: the outcome, then the check.* The action's outcome goes to the UI as soon as rlx answers it: its toast ("Resuming …") and the read of its project come at once, so the row leaves Paused. Until rlx answers, that agent's Resume and Restart are held (below), so a second click sends no second `fleet restart`, even once rlx has started the server mid-action and a start would otherwise go as ever. The check then runs on its own thread; the outcome carries its id (`check`), and the UI asks for its verdict (`fleet_checked`, which waits while the check runs) only once the outcome is shown, so the notice always comes after it, as its own toast with its own full read.
- *One check at a time, gating the next.* A check is pending from the moment its start is let go, before rlx runs it, until its verdict. Meanwhile another tmux start with the server down (a second click, another agent's Resume) is refused, rlx not asked: "rlx.app is still checking who owns the fleet's tmux server after an earlier start. Try again in a moment." (`check_pending`). It can't go before the verdict, which may turn the run strict. A start with the server up goes as ever.
- *No child left.* The window closing to hidden or minimising (`pause_fleet`, src-tauri/src/lib.rs, beside the follow stream's end) and the app quitting (`RunEvent::Exit`) end a pending check: its doctor, if one runs, is killed and reaped before that returns (the read holds its child, `fleet::Stop`), and one not started yet never starts. Nothing then says the server is its own, so its verdict is the notice "The window was hidden before rlx doctor answered, so who owns the fleet's tmux server can't be told." and the run is strict.

The UI gates on the core's answer: every project the core builds (a read's or the follow stream's) carries `startsTmux`, the relaxed rule as the core's gate would decide it then. A tmux agent's Restart and Resume, and Spawn on tmux, wait for the server only where it is false. The core stays the authority and refuses as before where the rule doesn't apply. Ordinary reads ask rlx nothing more for it. Restart and Resume of an rlxd agent, and every Stop, Tell and Pause, are as before.

Linux keeps the rule: it has no responsible process to disclaim, tmux daemonizes into its own session and rlx adds nothing, so a cgroup or scope kill of the app (a systemd user scope, say) could still reach a server rlx started from it. Native Windows has no tmux; there Settings offers rlxd only (rlx refuses `config set fleet.host tmux` with `invalid_value`).

**Where new agents start** (Settings › Developer): "New agents start in: tmux / rlxd".
- It is read from `fleet ls`'s `spawn_host`, else `config get fleet.host`, and written only by `config set`.
- Native Windows has no tmux, so only rlxd is offered there (`app_info`'s `os` is `windows`): rlx caee40c4b refuses `config set fleet.host tmux` there with `invalid_value`. No host is offered until the app knows its OS, so tmux never shows there, even for a moment. If rlx says `fleet.host` is tmux on native Windows (set before, or by hand), the note says "rlx's fleet.host is tmux, which native Windows doesn't have: choose rlxd.", and rlxd is offered, unchecked.
- rlx before 0.11.0 answers `unknown_key`. The choice is then disabled with "needs rlx 0.11.0".
- An answer rlx couldn't give disables the choice only until it is asked again: after a failed `config set`, and when the window gets focus while Settings shows, once the last answer is 10 s old (the fleet's own focus staleness: each ask is an rlx process).

**Settings › Appearance** has the terminal's font family and size (9 to 20 px, 13 by default). The size is a view's largest: a view still shrinks its font, down to 7 px, to fit the pane (§19). Both apply live to every open view.

**Measured** (2026-12-07, Apple M4 Pro, macOS 27.2.1, rebased onto PR 31). scripts/mac-fleet-idle.sh runs the release test build on a private tmux server with ten stand-in agents. The app is on the Fleet screen with no terminal view open. Each state is sampled for 120 s. CPU is a % of one core, summed over the app, its WebKit processes, the watcher's tmux client and the tmux server. Memory is the phys_footprint of the app, WebKit and the client.

| State | CPU % | Memory MB | Reads in 120 s | Watcher |
|---|---|---|---|---|
| Focused | 0.42 | 88.1 | 4 (every 30 s) | attached |
| Background (shown, another app active) | 0.33 | 94.0 | 2 (every 60 s) | attached |
| Hidden (⌘H) | 0.19 | 84.5 | 0 | detached |

All three are within the targets: ≤1% visible and ≤0.3% hidden. What is left while hidden is the app's floor (0.19% for the app process, 0.00% for WebKit, the watcher and the tmux server). An earlier run (0.33 / 0.18 / 0.24) caught a second read when the window showed again; that is fixed, and source.test.ts covers it with a slow fake rlx. The spread between the two runs is noise in WebKit and the app: both made only the reads in the table.

With the real fleet, rlx's CPU comes on top of the app's, about 0.34 s per `fleet ls`:
- *Quiet fleet* (no pane printed since its last read): no rlx call, except that each live project is read once every 5 min. That is about 0.11% of a core per live project while the window shows.
- *Busy project* (a pane printed since its last read): one `fleet ls` per tick. That is about 1.1% of a core per busy project while focused and 0.6% in the background.
- *Hidden*: nothing.

Notices and actions add a read per real change. The follow stream removes this per-read cost where rlx has it.

**Following** (2026-12-13, Apple M4 Pro, macOS 27.2). Measured with `following_a_quiet_stream_costs_the_app_no_more_than_idle_polled_reads` in src-tauri/src/rlx/tests.rs (ignored; run by hand, alone). A stand-in rlx prints the real cadence on a private tmux server: a start batch for 3 projects and 15 agents, then nothing for 60 s, then one change. The CPU is the app core's own (a debug test build, every thread, to the nanosecond: `proc_pid_rusage`), over the same 60 s as today's idle polled source in a focused window (a full read, then a timed read every 30 s).

| Source, 60 s quiet (three runs) | App core CPU | % of a core | rlx starts |
|---|---|---|---|
| Following (and the one change) | 2.4 ms, 2.9 ms, 8.1 ms | 0.004, 0.005, 0.014 | 0 |
| Polled, focused (two timed reads) | 5.3 ms, 5.4 ms, 14.2 ms | 0.009, 0.009, 0.024 | 4 |

The third run is after the start limit and the group names (one `project list` per start batch, before the measured minute), on a busier machine: both sides higher. Following is below polled in every run (0.45-0.57 of it).

While it follows, the webview runs no fleet timer at all; the polled source runs its 30 s or 60 s timer. rlx's side of the stream (about 0.24 to 0.3 s of CPU per quiet minute for 15 agents in 3 projects) is rlx's to measure. The release build on the full app (scripts/mac-fleet-idle.sh, above) wasn't rerun for this.

With `--view terminal` the script opens agent-1's view and gives its terminal focus; §19 has what a focused terminal costs. `--gpu-trace`, `--ab N` and `--ab-focus N` are the dashboard check's measures (`scripts/lib/idle-measure.sh`), and the report counts the page's frames, WebGL draws and DOM updates per second in each state.
