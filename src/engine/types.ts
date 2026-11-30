/**
 * The Engine interface: the UI's only boundary to agentic work.
 *
 * A TypeScript mirror of the `Engine` trait and its types in docs/architecture.md §2. The real
 * `RlxEngine` lives in the Rust core and talks to rlxd; the UI shell runs on `FakeEngine`
 * (./fake/), which implements the same shapes with scripted, mock data.
 */
import type { ConnectorPreference } from "../core/accounts.ts";
import type { CarryClaim, CarryFailure, NewPendingItem, PendingAnswer, PendingCall, PendingItem } from "../core/pending.ts";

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
   * withdrew it and says why. The gate never withdraws a send: it claims it (`carry`).
   */
  dismiss(id: string, reason?: string): Promise<PendingItem | null>;
  /**
   * `pending.carry` (rlx #691, 6.3): claims an approved item's send for this device, once across
   * every device and relaunch. The first claim wins; a later one gets `already_carried`, and an
   * item that wasn't approved by a paired app device gets `not_approved`. The app sends only
   * what it claimed. Only an app-role connection claims (`not_gate` otherwise).
   *
   * With `auto`, the gate claims a draft it sends under its rule (Auto after its hold, or a
   * standing approval): `pending.carry {id, auto: true, rule}`. Only an open draft item with no
   * answer; the host records the rule (`source_resolved {how: "gate_decided"}`), never an answer
   * or a dismissal by the person, and the item stays open for the person's confirm. A Discard
   * that landed first closed it: `not_open`, and nothing is sent.
   *
   * The 24 h rule (Decision 1 (c)): a claim more than 24 h after the approval gets
   * `stale_approval`. Only times the host recorded on its own clock count, failing closed on
   * skew: the person's `answeredAt`, or, under a rule, the item's `createdAt`, which the host
   * stamps when it first lists the draft (a source's own time is never taken). A person's stale
   * approval comes back open (`reopened`), so the person approves it again in the app; a stale
   * draft under a rule stays open as it was.
   *
   * Once claimed, an answer or a Discard from any surface gets `already_carried`: a send that
   * went can't be recalled, and is never recorded as "nothing was sent".
   *
   * The claim names the account the send goes out on (`account`, null when the app can't name
   * one), and the host records it. A person's approval is claimed only on the account its Approve
   * named: otherwise (`account_unknown`, `account_changed`) nothing is claimed, the item comes
   * back open (`reopened`), and the person confirms it again on the account its card names now.
   * // align to rlx #691 6.3
   */
  carry(id: string, claim?: CarryClaim): Promise<PendingCall>;
  /**
   * `pending.carry {id, failed}` (provisional; align to rlx #691 6.3's outcome report, where a
   * failed delivery reopens the item): this device claimed the send, and its sink refused before
   * anything went (an unpair or an update landed mid-claim). The host clears the claim, records
   * "Not sent: this device isn't confirmed", and reopens the item for a fresh confirm
   * (`reopened {reason: "not_sent"}`), so the next Send isn't lost to this device's own claim.
   * The same for a sink that found the account unknown, or not the one the decision named, by
   * then (`reopened {reason: "account_unknown" | "account_changed"}`).
   * Only the device that holds the claim may report it (`already_carried` otherwise).
   */
  carryFailed(id: string, failure: CarryFailure): Promise<PendingCall>;
  /**
   * `pending.confirm`: the person accepts what happened at the source, here a draft the gate sent
   * under its rule (`sourceResolved`). It closes as answered `elsewhere`, and nothing is sent.
   * Resolves with the item, unchanged if there was nothing to confirm; null for an unknown id.
   */
  confirm(id: string): Promise<PendingItem | null>;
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
 * rlxd's per-device gate, pairing included (rlx #57 part 3). Names follow the wire, camel-cased
 * like the rest of this file (`request_id` is `requestId`).
 *
 * How rlxd trusts an app device (`GateTrust`):
 * - `signed`: signed by rlx.app's publisher, as this rlxd was built to require;
 * - `unsigned_protected`: unsigned, installed where only root or an administrator can write
 *   (.deb/.rpm, the per-machine MSI). It is checked on its path, owner and mode, with no pin and
 *   no re-pair on update;
 * - `unsigned_user`: unsigned, installed where the user can write (the macOS drag-install, the
 *   per-user NSIS, the AppImage). Pinned to its executable's hash at a pairing confirmed outside
 *   the app: "unsigned (weaker)". Any update re-pairs;
 * - `dev`: rlxd's gate dev mode, which checks no identity. Never in a release build.
 */
export type GateTrust = "dev" | "unsigned_user" | "unsigned_protected" | "signed";

/** An `unsigned_user` app's pin: its executable's hash (the cdhash on macOS, SHA-256 elsewhere), shown by its first 12 hex digits. */
export interface GatePin {
  kind: "cdhash" | "sha256";
  short: string;
}

/** `gate.pair` / `gate.pair_wait`'s `paired` reply, and `hello`'s for a paired app. */
export interface GatePaired {
  status: "paired";
  /** `gate_credential`: this device's own credential (`rlxd gate unpair` revokes it alone). */
  credential: string;
  device: string;
  route: "local" | "ssh";
  trust: GateTrust;
  pin?: GatePin;
}

/** Where a pending request can be confirmed: a paired app device, or the host's CLI (`rlxd gate approve`). */
export type GateConfirmWay = "device" | "host";

/**
 * `gate.pair`'s `pending` reply: the request waits for a confirm from outside this app. The app
 * shows `code` (`XXXX-XXXX`, Crockford base32), which the user enters at
 * `rlxd gate approve <requestId>` in a terminal; showing it confirms nothing. Each attempt has its
 * own code: a new attempt voids the old one.
 */
export interface GatePending {
  status: "pending";
  requestId: string;
  code: string;
  /** `expires_at`, epoch ms. */
  expiresAt: number;
  device: string;
  trust: "unsigned_user";
  pin: GatePin;
  /** `re_pair`: this app was paired before, and its binary changed. */
  rePair: boolean;
  confirm: GateConfirmWay[];
}

/** `not_gate`'s `detail.reason` for pairing. */
export type GateReason =
  /** At `hello`, or while waiting: the app's binary changed since it was pinned. Re-pair. */
  | "app_changed"
  /** A signed rlxd (its signer set at build) and an unsigned app: no hash pin. */
  | "signature_required"
  /** A device answered its own request. */
  | "self_confirm"
  /** The code entered at `rlxd gate approve` was wrong (`triesLeft` more). */
  | "wrong_code"
  /** `gate.pair_wait` from a connection that didn't make the request. */
  | "not_the_requester"
  | "denied"
  | "expired"
  | "too_many_tries";

/** rlxd's refusal of a gate call. `not_gate` says why, where it can. */
export type GateRefusal =
  | { error: "not_gate"; detail: { reason: "app_changed"; device: string; pinned: GatePin | null; now: GatePin } }
  | { error: "not_gate"; detail: { reason: "wrong_code"; triesLeft: number } }
  | { error: "not_gate"; detail?: { reason: Exclude<GateReason, "app_changed" | "wrong_code"> } }
  | { error: "not_found" };

/** One of the host's paired app devices (`gate.devices`). */
export interface PairedDevice {
  device: string;
  trust: GateTrust;
  route: "local" | "ssh";
  pin?: GatePin;
}

/**
 * rlxd's per-device gate (`gate.*`). Nothing here confirms this app's own pairing: rlxd asks a
 * paired device (`gate.pair.requested`, answered with `gate.pair_answer`) or the user at the
 * host's CLI (`rlxd gate approve <id>`, with the code, in an interactive terminal).
 */
export interface GateApi {
  /**
   * `hello` as the app role, with this app's credential: `paired`, or `not_gate` (`app_changed`
   * after an update, which starts a re-pair; `signature_required`). Null while this app holds no
   * credential (never paired, or revoked): it hasn't paired, and asks with `pair`.
   */
  hello(): Promise<GatePaired | GateRefusal | null>;
  /** `gate.pair`, with the credential when it has one (a re-pair). `pending` for every unsigned_user approval. */
  pair(): Promise<GatePaired | GatePending | GateRefusal>;
  /** `gate.pair_wait {request_id}` on this connection: resolves once the request is decided. */
  pairWait(requestId: string): Promise<GatePaired | GateRefusal>;
  /** `gate.pair_answer`: this paired device answers another device's request (no code). */
  pairAnswer(requestId: string, approve: boolean): Promise<{ ok: true } | GateRefusal>;
  /** `gate.devices`: the host's paired app devices, with their trust and pin. */
  devices(): Promise<PairedDevice[]>;
  /** `gate.unpair <device>`: revokes one device's credential; the others keep theirs. Only a paired app device may. */
  unpair(device: string): Promise<{ ok: true } | GateRefusal>;
  /** `gate.paired`, `gate.pair.requested`, or the device list changed. */
  onChanged(listener: () => void): Unsubscribe;
}

/**
 * Who changed a setting, as rlxd's settings events say it (`settings.changed` / `settings.deleted`;
 * rlxd #716). The first of the three conditions for letting the CLI and the TUI write `routing.*`:
 * every change says who set it. `by_role` and `by_device` are VOUCHED by rlxd; `by_client` is
 * SELF-DECLARED at `hello`, so the app shows it only as a quoted label, never as a verified
 * identity. // align to rlxd settings events
 */
export interface SettingsActor {
  /** Vouched by rlxd: the connection's role. An "agent" connects as an agent, not a person's shell. */
  by_role: "app" | "cli" | "tui" | "remote" | "agent";
  /** Self-declared at `hello`: the client's own label ("rlx.app", "manager agent", "rlx TUI"). Not vouched. */
  by_client: string;
  /** Vouched by rlxd: the paired device, for an app connection. */
  by_device?: string;
}

/** The two routing keys (rlx #691 5.4). Each is one object. */
export type RoutingKey = "routing.connectors" | "routing.spaces";

/** One space's choice (`routing.spaces[<space>]`): its account, and per-connector choices that override `routing.connectors` there. */
export interface SpacePreference {
  account?: string;
  connectors?: Record<string, ConnectorPreference>;
}

/** A routing key's value: connector or space name to its entry. */
export type RoutingValue = Record<string, ConnectorPreference | SpacePreference>;

/** One change to a routing key (`settings.history`'s entry): which key, who, when, and the value before and after. */
export interface RoutingChange {
  key: RoutingKey;
  /** The home's version count after this change (one count for every key). */
  version: number;
  at: number;
  by: SettingsActor;
  value: RoutingValue;
  previous: RoutingValue;
}

export type RoutingSet = { ok: true; version: number } | { ok: false; error: "conflict"; version: number } | { ok: false; error: "role_not_allowed" };

/**
 * The host's routing preferences (rlx #691 5.4): what Auto's question answered, written by the
 * app, and by the CLI and the TUI (the manager agent's `rlx accounts prefer`). Every change says
 * who made it; the app shows one made elsewhere and can revert it. Routing never sends anything by
 * itself: every send stays the gate's. // align to rlxd settings events
 */
export interface RoutingApi {
  /** `settings.get {key}`: the value and the version of its last change (0: never set). */
  get(key: RoutingKey): Promise<{ value: RoutingValue; version: number }>;
  /** `settings.set {key, value, expected_version?}` from this app's connection: `conflict` if the key changed since `expectedVersion`. */
  set(key: RoutingKey, value: RoutingValue, expectedVersion?: number): Promise<RoutingSet>;
  /** `settings.history {prefix: "routing.", limit?}`: the latest changes to either key, newest first. */
  history(limit?: number): Promise<RoutingChange[]>;
  /** `settings.changed` for a routing key, from any client. */
  onChanged(listener: (change: RoutingChange) => void): Unsubscribe;
  /** This app's own connection, as rlxd names it on its changes (its `hello` and its paired device). */
  self(): SettingsActor;
}

/** The one PROTECTED settings key the app reads and writes: Claude Code's own memory, per space (rlxd #68). */
export type PolicyKey = "policy.claude_memory";

/**
 * `policy.claude_memory`'s value: the spaces where Claude Code may keep its own memory for the
 * runs rlxd starts for the app. An absent space is OFF, the default. rlxd turns Claude Code's
 * auto-memory off for a space that isn't listed here. // align to rlxd #68
 */
export interface ClaudeMemoryValue {
  spaces: Record<string, "on">;
}

/** One change to the policy key (`settings.history`'s entry): which key, who, when, and the value before and after. */
export interface PolicyChange {
  key: PolicyKey;
  /** The home's version count after this change (one count for every key). */
  version: number;
  at: number;
  by: SettingsActor;
  value: ClaudeMemoryValue;
  previous: ClaudeMemoryValue;
}

/**
 * A protected write's result: ok with the new version; a version conflict (reload and try again);
 * or `not_gate`, the only surface allowed being a paired app device (the gate). // align to rlxd #68
 */
export type PolicySet = { ok: true; version: number } | { ok: false; error: "conflict"; version: number } | { ok: false; error: "not_gate" };

/**
 * The host's PROTECTED policy keys (only `policy.claude_memory`): read by anyone, written only by
 * a paired app device. Every other surface — the CLI, the TUI, an agent, a remote, an unpaired or
 * app_changed app — gets `not_gate`, both to set and to delete. Changes carry who made them
 * (by_role, by_device vouched; by_client self-declared), like settings events. // align to rlxd #68/#716
 */
export interface PolicyApi {
  /** `settings.get {key}`: the value and the version of its last change (0: never set). */
  get(key: PolicyKey): Promise<{ value: ClaudeMemoryValue; version: number }>;
  /** `settings.set {key, value, expected_version?}` from this app's connection: `not_gate` unless this is a paired app device; `conflict` if the key changed since `expectedVersion`. */
  set(key: PolicyKey, value: ClaudeMemoryValue, expectedVersion?: number): Promise<PolicySet>;
  /** `settings.history {prefix: "policy.", limit?}`: the latest changes to the key, newest first. */
  history(limit?: number): Promise<PolicyChange[]>;
  /** `settings.changed` for the policy key, from any client. */
  onChanged(listener: (change: PolicyChange) => void): Unsubscribe;
  /** This app's own connection, as rlxd names it on its changes (its `hello` and its paired device). */
  self(): SettingsActor;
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
  /** The host's routing preferences (`routing.connectors`, `routing.spaces`), with who changed them. */
  readonly routing: RoutingApi;
  /** The host's protected policy keys (only `policy.claude_memory`): gate-only writes, with who changed each. */
  readonly policy: PolicyApi;
  /**
   * The current space's id: the rlx home / project this window shows, which keys the host's
   * per-space settings (`routing.spaces`, `policy.claude_memory`). rlxd reports it as the space
   * path (handoff §2.5 / the settings space key); `null` while it isn't known yet, so a per-space
   * switch stays disabled rather than writing under a phantom space that never matches. The real
   * `RlxEngine` reads it from rlxd; `FakeEngine` serves one host, so one fixed id stands for it.
   * // align to rlxd #68 / handoff 2.5
   */
  space(): Promise<string | null>;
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
