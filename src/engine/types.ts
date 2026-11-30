/**
 * The Engine interface: the UI's only boundary to agentic work.
 *
 * A TypeScript mirror of the `Engine` trait and its types in docs/architecture.md §2. The real
 * `RlxEngine` lives in the Rust core and talks to rlxd; the UI shell runs on `FakeEngine`
 * (./fake/), which implements the same shapes with scripted, mock data.
 */
import type { NewPendingItem, PendingAnswer, PendingCall, PendingItem } from "../core/pending.ts";

export type RunId = string;

export type RunKind =
  | "task"
  | "widget_refresh"
  | "watch"
  | "check"
  | "send_executor"
  | "widget_author"
  | "parse_instruction";

export type ConnectorStatus = "connected" | "needs-auth" | "pending" | "failed";

export interface Connector {
  id: string;
  status: ConnectorStatus;
  tools: { name: string; access: "read" | "write" | "unknown" }[];
}

/** Which tools a run mounts: none (`--tools "" --strict-mcp-config`), or named connectors. */
export type Mount = { kind: "no_tools" } | { kind: "connectors"; connectors: string[] };

/**
 * Which Claude account a run uses: Auto (an account where all the run's connectors are
 * connected, then the one with the most headroom: src/core/accounts.ts), or one the owner
 * pinned, by its account id (task #23). Requests carry the choice; the host routes Auto by the
 * same rule, with the same routing preferences (host settings).
 */
export type AccountChoice = { kind: "auto" } | { kind: "pinned"; account: string };

export const AUTO_ACCOUNT: AccountChoice = { kind: "auto" };

/** A connector's sign-in on one account: the unit is (account, connector, status). */
export type AccountConnectorStatus = "connected" | "needs-auth" | "failed";

/** One connector on one Claude account, as `rlx accounts connectors --json` lists it. */
export interface AccountConnector {
  /** The connector id ("claude.ai Slack"; a local MCP keeps its own name). */
  id: string;
  status: AccountConnectorStatus;
  /** A claude.ai connector, or a local MCP server (only that account's home has it). */
  kind: "claude.ai" | "local";
  /**
   * Who it signs in as, for connectors that can say (a Slack workspace), read once with a no-turn
   * call; for one that needs sign-in again, who it last signed in as. It tells two accounts'
   * Slacks apart; it never sends anything.
   */
  identity?: string;
}

/**
 * One Claude account rlx can run on: its connectors and its usage (connector-aware accounts,
 * brief §1 and §3). Labels only: never an email or a real workspace name.
 */
export interface ClaudeAccount {
  /** rlx's account id ("slot-1"). Pins and routing preferences store this. */
  id: string;
  /** What status lines call it: "slot 1". */
  name: string;
  /** Its label: "slot 1 (work)". */
  label: string;
  /** The share of its weekly limit left, 0 to 1 (`rlx --json accounts list --usage`). */
  headroom: number;
  /** Usage-limited until then (epoch ms); absent when it isn't. */
  limitedUntil?: number;
  /** Every connector this account lists, with its status there. */
  connectors: AccountConnector[];
  /** When its connectors were last checked (epoch ms). */
  checkedAt: number;
}

/** A connector sign-in's steps on one account (`connectors.login`: `claude mcp login` in that account's home). */
export type ConnectorSignInStep = { kind: "waiting" } | { kind: "connected" } | { kind: "error"; message: string };

/**
 * One read call with a fixed input (architecture §8.2's WatchJob, ask H): the run makes only
 * this call, and its raw result is the output. A declarative widget's connector refresh.
 */
export interface PinnedCall {
  /**
   * A read tool of the run's one mounted connector. The core checks it is one before every run;
   * the engine (rlxd) must refuse any tool that isn't read-only too (follow-up for rlxd).
   */
  tool: string;
  input: Record<string, unknown>;
}

export interface RunRequest {
  /** Chosen by the core; also Claude Code's `--session-id`. */
  id: RunId;
  kind: RunKind;
  prompt: string;
  mount: Mount;
  /** A pinned read call: no prompt is followed, and no model turn is taken once rlxd can (ask H). */
  call?: PinnedCall;
  /**
   * The run's connectors (the brief's run request `connectors: [...]`, rlxd's `needs_connectors`):
   * the connector ids ("claude.ai Slack") Auto routes on, which must be "connected" in system/init
   * before the first turn.
   */
  needsConnectors: string[];
  outputSchema?: unknown;
  /** false = `--no-session-persistence`; only Tasks persist. */
  persist: boolean;
  /**
   * The job that fired this run: an agent's schedule (rlxd's `job_id`, echoed on `job.fired`).
   * Absent for one-off runs: the owner's tasks, widget refreshes, and chat turns.
   */
  jobId?: string;
  /**
   * The app agent this run is for: its job's runs (with `jobId`) and its channel's chat turns
   * (without). Opaque to rlxd. Agent identity never rides on the prompt.
   */
  agentId?: string;
  /** The job's opaque `loud` flag, echoed on `run.done` / `run.needs_you` (hub decision B.5). */
  loud?: boolean;
  /** Which Claude account runs it; Auto when absent. */
  account?: AccountChoice;
}

export interface ToolCall {
  tool: string;
  input: unknown;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "draft"; draft: string };

/** Sees every tool call; an unreachable gate means deny. Fixed when the engine is built. */
export interface ToolGate {
  decide(run: RunId, call: ToolCall): Promise<Decision>;
}

export interface Seq<T> {
  seq: number;
  event: T;
}

export type RunStatus = "done" | "failed" | "cancelled";

export type RunEvent =
  | { type: "started"; connectors: [string, ConnectorStatus][] }
  | { type: "text"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "tool_result"; tool: string; raw: unknown }
  | { type: "rate_limited"; until?: string }
  | { type: "question"; text: string }
  | { type: "finished"; status: RunStatus; output?: unknown; reason?: string };

/** The UI's view of a run's lifecycle (architecture §6). */
export type RunState = "queued" | "running" | "needs-you" | "done" | "failed";

export interface RunSummary {
  id: RunId;
  kind: RunKind;
  state: RunState;
  /** A display title, the prompt's first line. Only for showing: never parsed for identity. */
  title: string;
  startedAt: number;
  lastSeq: number;
  failureReason?: string;
  /** Echoed from the RunRequest. */
  jobId?: string;
  agentId?: string;
  loud?: boolean;
  account?: AccountChoice;
}

/**
 * One run as `run.get` returns it (hub decision A.1): its summary plus how it ended, durably,
 * so an outcome survives an rlxd restart and a closed app can deliver it later.
 */
export interface RunResult extends RunSummary {
  /** The final status, once it has finished. */
  status?: RunStatus;
  /** Its structured output, once done. */
  output?: unknown;
  finishedAt?: number;
}

/** `run.list`'s filters (hub decision A.1): one job's runs, newest first, at most `limit`. */
export interface RunFilter {
  jobId?: string;
  limit?: number;
}

export type EngineStatus =
  | { kind: "not-installed" }
  | { kind: "installing"; pct: number }
  | { kind: "incompatible"; protocol: number }
  | { kind: "signed-out" }
  | { kind: "ready"; account: string; plan: string };

export type SignInStep =
  | { kind: "open-url"; url: string }
  | { kind: "waiting" }
  | { kind: "signed-in"; account: string }
  | { kind: "error"; message: string };

export interface EngineInfo {
  protocolVersion: number;
  engineVersion: string;
  capabilities: string[];
}

export type Unsubscribe = () => void;

/**
 * Settings that live with the host's rlx, not in the app (rlxd's settings API, handoff
 * addendum §4): every client of that host sees the same values and their changes.
 */
export interface HostSettings {
  /** The rlx service's own login registration (LaunchAgent / systemd user unit / logon task). */
  startAtLogin: boolean;
  /** The service's one menu-bar / tray icon: rlx's '\' in colour, or a monochrome template. */
  serviceTrayIcon: "color" | "template";
  /** "Pending on you" is on (the default); off hides it on every surface. */
  pendingOn: boolean;
  /** No unread dot anywhere (the app, the TUI, the tray); the list still shows. */
  pendingMuted: boolean;
  /**
   * "Custom HTML widgets (advanced)": whether agents may offer agent-written HTML widgets. Off
   * by default, everywhere. `acceptedResiduals` are the residuals whose warning the owner
   * confirmed (src/core/customHtml.ts); each device still needs the core's policy to allow it.
   */
  customHtml: { on: boolean; acceptedResiduals: string[] };
}

/**
 * "Pending on you": the host's one list of what waits on the owner, mirroring rlxd's planned
 * `pending.*` (owner brief, pending-on-you.md; the 0.10.3 handoff addendum). rlxd's sources add
 * to it on their own (board questions, blocked tasks, failed handovers, dialogs left open in
 * panes, runs' questions, writes it denied while the app was away); a client adds what only it
 * knows (the app's send gate: the drafts it holds).
 */
export interface PendingApi {
  /** `pending.list`: every item, whatever its status. */
  list(): Promise<PendingItem[]>;
  /** `pending.show`: one item; null if the list doesn't have it. */
  show(id: string): Promise<PendingItem | null>;
  /** `pending.add`: a client's own source. Idempotent by `key`: the same key returns the item it added. */
  add(item: NewPendingItem): Promise<PendingItem>;
  /**
   * `pending.answer`: records the answer and delivers it to the asker (a board answer, a pane
   * reply, a run resumed, the gate's decision). An assumed item takes a new answer (changed: the
   * manager redoes the dependent work) or the same one (confirmed). An approval is decided only
   * by an explicit choice; free text on one is a note and never sends. Resolves with the item
   * as it now is (unchanged if the answer didn't apply), or null for an unknown id.
   *
   * The host records who answered (`answeredDevice`): this app's connection is its paired gate
   * device. Only a paired app device decides an approval: the TUI, the CLI and Remote get
   * `not_gate` from rlxd, and the item stays open.
   */
  answer(id: string, answer: PendingAnswer): Promise<PendingItem | null>;
  /**
   * `pending.dismiss`: closes an open item without an answer. Without a `reason`, the person
   * dismissed it (an approval's Discard from any surface: it never sends); with one, its asker
   * withdrew it and says why (e.g. the gate sent the draft under Auto).
   */
  dismiss(id: string, reason?: string): Promise<PendingItem | null>;
  /**
   * `pending.carry` (rlx #691, 6.3): claims an approved item's send for this device, once across
   * every device and relaunch. The first claim wins; a later one gets `already_carried`, and an
   * item that wasn't approved by a paired app device gets `not_approved`. The app sends only
   * what it claimed.
   */
  carry(id: string): Promise<PendingCall>;
  /**
   * `pending.seen`: the per-user last-seen marker (the newest item seq seen, on any device).
   * With a seq it moves the marker forward to it (never back); resolves with the marker.
   */
  seen(seq?: number): Promise<number>;
  /** `pending.mute`: the host's `pendingMuted` setting (fires the host-settings event). */
  mute(muted: boolean): Promise<void>;
  /** `pending.changed`: an item or the marker changed, from any client or source. */
  onChanged(listener: () => void): Unsubscribe;
}

/**
 * How rlxd trusts a paired app device, as `rlxd gate devices` labels it. An unsigned build is
 * never called dev mode.
 * - `signed`: it checks the app's code signature.
 * - `unsigned (weaker)`: an unsigned build in a user-writable install (the macOS drag-install,
 *   the per-user NSIS install, the AppImage), pinned to its executable's hash (the cdhash on
 *   macOS, the file hash elsewhere) plus the per-device credential and the uid, so any update
 *   re-pairs.
 * - `unsigned (protected install)`: an unsigned build that root or an administrator installed
 *   (.deb/.rpm, the MSI in %ProgramFiles%). It pairs on its path, owner and mode, with no pin
 *   and no re-pair on update.
 * - `dev mode`: rlxd's developer mode, which pins nothing.
 */
export type PairTrust = "signed" | "unsigned (weaker)" | "unsigned (protected install)" | "dev mode"; // align to rlx #57

/**
 * How a waiting pairing can be confirmed, outside this app. rlxd generates `code` for each
 * attempt: the user types it at `rlxd gate pair` in an interactive terminal, so the app shows it
 * (showing it confirms nothing). `tray`: rlxd's own tray can confirm it too. That comes after
 * 0.10.3, so it is off unless rlxd says so.
 */
export interface PairConfirm { // align to rlx #57
  code: string;
  tray: boolean;
}

/**
 * This app device's pairing with its host's rlxd (`gate.status`). The app never confirms its
 * own pairing: a request waits for a confirm from outside the app (rlxd's own notification, the
 * user-run `rlxd gate pair`, or an already-paired device), and only that moves it to `paired`.
 */
export type PairStatus = // align to rlx #57
  /** The gate role: this device approves sends. */
  | { state: "paired"; device: string; trust: PairTrust }
  /** A first pairing waits for its outside confirm. */
  | { state: "confirm_pending"; device: string; trust: PairTrust; confirm: PairConfirm }
  /**
   * This app's binary changed (an update) since it was pinned. Its old credential alone never
   * moves the pin: rlxd asked for the same outside confirm, and the app is unconfirmed until then.
   */
  | { state: "pin_changed"; device: string; trust: PairTrust; confirm: PairConfirm }
  /**
   * Not paired. `why`: the confirm was denied, or the device was unpaired (`rlxd gate unpair`).
   * Without one, rlxd hasn't seen a request from it yet.
   */
  | { state: "unpaired"; device: string; why?: "denied" | "unpaired" }
  /** This rlxd is a signed build (its Team ID / Windows publisher constants are set): it refuses the hash pin. */
  | { state: "pin_refused_signed"; device: string };

/** What rlxd answers a pairing call that didn't apply. */
export type GateRefusal = // align to rlx #57
  /** The binary changed: the old credential doesn't move the pin; an outside confirm does. */
  | "pin_changed"
  /** A signed rlxd refuses unsigned-pin pairing (no hash path). */
  | "pin_refused_signed"
  /** Not this connection's to do: only a paired app device unpairs devices. */
  | "not_gate"
  | "not_found";

/** `gate.pair`'s answer: the request is pending its outside confirm (or already paired), or why not. */
export type PairResult = { ok: true; state: "paired" | "confirm_pending"; trust: PairTrust } | { ok: false; error: GateRefusal }; // align to rlx #57

/** One of the host's paired app devices (`gate.devices`), with how rlxd trusts it. */
export interface PairedDevice {
  name: string;
  trust: PairTrust;
  route?: "local" | "ssh";
  /** When its pairing was confirmed (epoch ms). */
  pairedAt?: number;
}

/**
 * rlxd's per-device gate (`gate.*`; rlx #57 adds the unsigned pin). Every name here is
 * provisional until #57 lands. Nothing on it confirms a pairing: the confirm comes from outside
 * the app being paired.
 */
export interface GateApi {
  /** `gate.status`: this device's pairing. */
  status(): Promise<PairStatus>; // align to rlx #57
  /**
   * `gate.pair`: this app asks rlxd to pair it. It only asks: rlxd raises the confirm in its own
   * notification and on the paired devices, and `rlxd gate pair` in a terminal confirms it too.
   */
  pair(): Promise<PairResult>; // align to rlx #57
  /** `gate.devices`: the host's paired app devices, with their trust. */
  devices(): Promise<PairedDevice[]>; // align to rlx #57
  /** `gate.unpair <device>`: revokes one device's credential; the others keep theirs. Only a paired app device may. */
  unpair(device: string): Promise<{ ok: true } | { ok: false; error: GateRefusal }>; // align to rlx #57
  /** `gate.changed`: this device's pairing or the device list changed. */
  onChanged(listener: () => void): Unsubscribe; // align to rlx #57
}

export interface Engine {
  /** The protocol-version handshake. */
  hello(): Promise<EngineInfo>;
  status(): Promise<EngineStatus>;
  /** Installs Claude Code (not-installed → signed-out), reporting progress from 0 to 100. */
  install(onProgress: (pct: number) => void): Promise<void>;
  /** Streams open-url, waiting, then signed-in or error. */
  signIn(onStep: (step: SignInStep) => void): Promise<void>;
  connectors(): Promise<Connector[]>;
  /**
   * Every Claude account's connectors and usage (`rlx accounts connectors [--refresh] --json`,
   * stored in the rlx home so every device shares it). `refresh` checks them again first.
   */
  accounts(options?: { refresh?: boolean }): Promise<ClaudeAccount[]>;
  /** Signs a connector in on one account, streaming its steps; resolves whether it's connected now. */
  connectConnector(account: string, connector: string, onStep: (step: ConnectorSignInStep) => void): Promise<boolean>;
  /** Fires when any account's connectors or usage change. */
  onAccountsChanged(listener: () => void): Unsubscribe;
  run(req: RunRequest): Promise<RunId>;
  /** Everything the engine knows, live or ended, newest first; or one job's runs. */
  runs(filter?: RunFilter): Promise<RunSummary[]>;
  /** One run and how it ended (`run.get`); null if the engine doesn't know it. */
  getRun(run: RunId): Promise<RunResult | null>;
  /** Replays a run's events from `fromSeq`, then follows live. */
  attach(run: RunId, fromSeq: number, onEvent: (event: Seq<RunEvent>) => void): Unsubscribe;
  /** Only for runs the engine reports dead or waiting on the owner. */
  resume(run: RunId, reply?: string): Promise<void>;
  cancel(run: RunId): Promise<void>;
  /** Fires when any run's summary changes, so lists can re-read `runs()`. */
  onRunsChanged(listener: () => void): Unsubscribe;
  /** This host's settings. */
  hostSettings(): Promise<HostSettings>;
  /** Changes some of this host's settings and resolves with all of them. */
  updateHostSettings(patch: Partial<HostSettings>): Promise<HostSettings>;
  /** Fires when this host's settings change, from any client. */
  onHostSettingsChanged(listener: (settings: HostSettings) => void): Unsubscribe;
  /** The host's "Pending on you" list and its unread marker. */
  readonly pending: PendingApi;
  /**
   * The host's paired app devices, by name (rlxd's `gate.devices`): the gate role. Only their
   * Approve sends; this app's own device is among them.
   */
  gateDevices(): Promise<string[]>;
  /** rlxd's per-device gate: this device's pairing, the paired devices and their trust. */
  readonly gate: GateApi;
  /**
   * Opens an https link in the owner's browser (the OS opener), after the core has checked it
   * against a widget's data and the owner clicked it. The main webview never opens windows.
   */
  openLink(url: string): Promise<void>;
}

/** Developer mode's reads (architecture §9): rlx's fleet, board and panes, through the engine. */
export type AgentState = "live" | "waiting" | "paused" | "exited" | "lost";

export interface FleetAgent {
  id: string;
  label: string;
  role: "manager" | "coder" | "tester" | "reviewer";
  project: string;
  state: AgentState;
  account: string;
  task?: string;
}

export interface BoardTask {
  id: string;
  title: string;
  status: "todo" | "doing" | "review" | "blocked" | "done";
  owner?: string;
}

export interface DeveloperEngine {
  fleet(): Promise<FleetAgent[]>;
  board(): Promise<BoardTask[]>;
  /** A read-only pane's text; `onFrame` fires with each new screen. */
  watchPane(agentId: string, onFrame: (text: string) => void): Unsubscribe;
  /** Hands off to `rlx ui` in the user's terminal. */
  openInTerminal(): Promise<void>;
}
