/**
 * The Core interface: the app core the screens talk to (architecture §2: scheduler, send gate,
 * storage). It owns the product state: settings, agents and their runs' outcomes, conversations,
 * drafts, standing approvals, activity, notifications, widget data and Pending. The engine
 * (rlxd) does the agentic work underneath; the React tree keeps only navigation and toasts.
 *
 * Every mutator returns a Promise: the real core (Rust, and rlxd behind it) decides, mints ids
 * and may ask the owner in a native dialog before it resolves. The snapshot follows its
 * changes; screens never assume a change landed synchronously. `snapshot`, `subscribe`, `view`,
 * `watchWidget` and `dispose` are local registrations and stay synchronous.
 *
 * Storage: the host's app settings and agent definitions go to the host (rlxd's settings API,
 * handoff addendum §4), so every device on that host sees them; device-local settings stay in
 * this device's `DeviceStore`. `FakeCore` (./fake/) implements this over any `Engine`.
 */
import type { AccountChoice, ClaudeAccount, HostSettings, PairedDevice, PolicyChange, RoutingChange, RoutingKey, SettingsActor, SpacePreference, Unsubscribe } from "../engine/types.ts";
import type { WidgetPolicy } from "../platform/widgetHost.ts";
import type { Agent } from "../state/agents.ts";
import type { ActivityItem, Card, Draft, Message, Notice, Proposal, SendMode, Settings, StandingApproval, WidgetInstance } from "../state/model.ts";
import type { ConnectorId } from "./connectors.ts";
import type { Pairing } from "./pairing.ts";
import type { SendResult } from "./gate.ts";
import type { PendingAnswer, PendingItem, PendingMarker } from "./pending.ts";
import type { PomodoroAction, PomodoroState, TimerAction, TimerState } from "./timers.ts";
import type { WidgetSpec } from "./widgetSpec.ts";

/** What a window has on screen, so what it shows isn't counted unread. */
export type Surface = { kind: "channel"; id: string } | { kind: "pending" };

export type PriorityCard = Extract<Card, { type: "priority" }>;

/** A widget's data, from its data job: the last good output, kept through a failed refresh. */
export interface WidgetData {
  /** null until the first good refresh. */
  data: unknown;
  /** `held`: its account route isn't ready (src/core/accounts.ts), so the refresh waits; nothing moves silently. */
  status: "refreshing" | "ok" | "error" | "held";
  fetchedAt: number | null;
  /**
   * A declarative widget's last good refresh: it found new data, or the same as before. Its
   * refreshes are pinned reads, so neither used Claude.
   */
  lastRefresh?: "new" | "same";
}

/**
 * What "Ask <Agent> to make a widget" returns: the agent's spec, validated by the core, and one
 * dry-run refresh's data for the preview. `html` is a Custom HTML alternative, offered only
 * while Custom HTML widgets are on and available on this device.
 */
export interface WidgetProposal {
  spec: WidgetSpec;
  sample: unknown;
  html?: string;
}

/** A connector the Edit form can read from, with its read tools. */
export interface WidgetSource {
  connector: ConnectorId;
  tools: string[];
}

/** The Claude accounts rlx can run on, with their connectors and usage (task #23). */
export interface AccountsView {
  /** null until the engine's first answer. */
  list: ClaudeAccount[] | null;
  /** A Refresh is checking them again. */
  refreshing: boolean;
  /** A connector sign-in in progress. */
  connecting: { account: string; connector: ConnectorId } | null;
  /** Limited accounts the owner chose to wait for: their held work waits quietly until they reset. */
  waitingFor: string[];
}

/** Everything the core knows, as one immutable value; a new object after every change. */
export interface CoreSnapshot {
  /** The host's app settings and this device's settings, as one view. */
  settings: Settings;
  /** The owner's agents (host data). */
  agents: Agent[];
  /** Ids of agents whose job has a live run (queued or running). */
  runningAgents: string[];
  drafts: Draft[];
  approvals: StandingApproval[];
  activity: ActivityItem[];
  messages: Message[];
  /** Unread agent messages, by channel. */
  unread: Record<string, number>;
  /** Home's "Start of day" section: the latest briefing. */
  briefing: { at: number; card: PriorityCard } | null;
  /** Notifications a loud run fired (mock system notifications in the window). */
  notices: Notice[];
  /** Each watched widget's data, by widget id; dropped when no one watches it. */
  widgetData: Record<string, WidgetData>;
  /**
   * Pending on you: the host's one list (`engine.pending`, rlxd's `pending.*`), open, answered,
   * assumed and dismissed, with the drafts this core's gate holds among them.
   */
  pending: PendingItem[];
  /** The unread dot: the shared last-seen marker, and the host's mute and off switch. */
  pendingMarker: PendingMarker;
  /** The host's paired app devices (`engine.gateDevices`), read with the list: only their Approve sends. Empty until read. */
  gateDevices: string[];
  /**
   * This device's pairing with the host's rlx (src/core/pairing.ts), from `hello`, `gate.pair`
   * and `gate.pair_wait`; null until first read. Until it is `paired`, the core is read-only: it
   * sends nothing, decides nothing and answers nothing.
   */
  pairing: Pairing | null;
  /** The host's paired app devices with their trust and pin (`gate.devices`), for Settings › Devices. Empty until read. */
  devices: PairedDevice[];
  /**
   * Pairing requests (by request id) whose answer from this device rlxd refused with
   * `self_confirm` (rlx #713): on one host, a device pinned to the same code as the asker can't
   * confirm it. Their cards say the host's CLI decides them (`rlxd gate approve <id>`, with the code).
   */
  selfConfirmRefused: string[];
  /**
   * The host's routing preferences beyond `settings.connectorAccounts` (which is
   * `routing.connectors`' value): each key's version as this device last read it, the spaces'
   * choices, and the recent changes to either key, newest first, each with who made it. `self` is
   * this app's own connection, so a change made elsewhere can be told apart. Empty until read.
   */
  routing: { versions: Record<RoutingKey, number>; spaces: Record<string, SpacePreference>; changes: RoutingChange[]; self: SettingsActor | null };
  /**
   * The host's protected `policy.claude_memory` (rlxd #68): the spaces where Claude Code may keep
   * its own memory, the key's version as this device last read it, the recent changes with who made
   * each, this app's own connection (so a change made elsewhere can be told apart), and the engine's
   * current-space id (`Engine.space()`) this window shows — the key the switch reads and writes.
   * Empty until read; an absent space means off (the default). `space` is null until the engine
   * names it: the switch then stays disabled rather than writing under a phantom space.
   */
  claudeMemory: { version: number; spaces: Record<string, "on">; changes: PolicyChange[]; self: SettingsActor | null; space: string | null };
  /** The rlx service's settings (start at login, its tray icon, Custom HTML widgets), from the engine; null until read. */
  service: HostSettings | null;
  /** This device's widget policy from the core (where widgets render, Custom HTML eligibility); null until read. */
  widgetPolicy: WidgetPolicy | null;
  /**
   * Widgets whose spec fails the core's gate (the validator, or a tool that isn't read-only), by
   * widget id, with why. The core never runs them; their tiles say so.
   */
  widgetProblems: Record<string, string>;
  /** The timer and pomodoro widgets, by widget id; absent until first used. */
  timers: Record<string, TimerState>;
  pomodoros: Record<string, PomodoroState>;
  /** Every Claude account's connectors and usage, for the "Using account" pickers. */
  accounts: AccountsView;
}

/** A draft as an agent or widget proposes it; the core gives it an id, a time and its status. */
export type NewDraft = Omit<Draft, "id" | "createdAt" | "status">;

/** Settings any screen may change directly. Send modes go through `setSendMode` (the gate decides). */
export type SettingsPatch = Partial<Omit<Settings, "sendModes">>;

export interface Core {
  snapshot(): CoreSnapshot;
  /** Fires after every change; read `snapshot()` then. */
  subscribe(listener: () => void): Unsubscribe;
  /** What this window shows now (null: neither a channel nor Pending). */
  view(surface: Surface | null): void;
  /**
   * A widget is on screen: the core runs its data job (now, then on its interval) while anyone
   * watches it, and stops it, cancelling a refresh in flight, when the last watcher leaves.
   */
  watchWidget(widget: WidgetInstance): Unsubscribe;
  /** Stops following the engine and clears timers. */
  dispose(): void;

  // ---- settings ----------------------------------------------------------------------------
  /** Each key goes to its store: device keys to this device, the rest to the host. */
  updateSettings(patch: SettingsPatch): Promise<void>;
  /**
   * The only way to change a connector's send mode. Turning on Auto is the core's to confirm
   * (a native dialog in the real core); resolves whether the mode is now set.
   */
  setSendMode(connector: ConnectorId, mode: SendMode): Promise<boolean>;
  /** The rlx service's settings, written through the engine. Custom HTML widgets go through `setCustomHtml` only. */
  updateServiceSettings(patch: Partial<Omit<HostSettings, "customHtml">>): Promise<void>;

  // ---- Home's widgets -----------------------------------------------------------------------
  /**
   * Adds a widget. Rejects a declarative widget whose spec fails the validator or reads with a
   * tool that isn't a read tool, and a Custom HTML widget unless Custom HTML is on and available
   * on this device.
   */
  addWidget(widget: WidgetInstance): Promise<void>;
  removeWidget(id: string): Promise<void>;
  moveWidget(id: string, to: number): Promise<void>;
  /** Refreshes a watched widget now. */
  refreshWidget(id: string): Promise<void>;
  /**
   * "Ask <Agent> to make a widget": a tool-less WidgetAuthor run on `account` (the Ask widget's
   * "Using account") describes one; the core validates the spec (rejecting an invalid one) and
   * dry-runs one refresh for the preview. A held account rejects with the reason, like every run.
   */
  proposeWidget(request: string, account: AccountChoice): Promise<WidgetProposal>;
  /**
   * One dry-run refresh of a spec for a preview (after an edit), on the account the widget will
   * use; adds nothing. Rejects an invalid spec. Where that account's route is held it runs
   * nothing and resolves null: the preview says why (the "Using account" notice).
   */
  previewWidget(spec: WidgetSpec): Promise<unknown>;
  /** The connectors and read tools a declarative widget may read from. */
  widgetSources(): Promise<WidgetSource[]>;
  /**
   * Opens a link a widget shows, after the owner clicked it: https only, and only a link in that
   * widget's current data or its spec. The engine hands it to the system browser; the main
   * window never opens one itself. Resolves whether it opened.
   */
  openLink(widgetId: string, url: string): Promise<boolean>;
  /**
   * "Custom HTML widgets (advanced)", a host setting through the engine. Turning it on is refused
   * where this device's policy says no, and, where it has a residual, unless `confirmResidual`
   * names it (the owner confirmed its warning). Resolves whether it is now on.
   */
  setCustomHtml(on: boolean, confirmResidual?: string): Promise<boolean>;
  updateTimer(widgetId: string, action: TimerAction): Promise<void>;
  updatePomodoro(widgetId: string, action: PomodoroAction): Promise<void>;

  // ---- agents and their schedule -------------------------------------------------------------
  /**
   * Starts one run of the agent's job now, unless one is live, or its account route isn't ready:
   * then nothing runs, and its channel says why (nothing moves silently).
   */
  wake(agentId: string): Promise<void>;
  setPaused(agentId: string, paused: boolean): Promise<void>;
  /** Saves an edited definition (name, connectors, account, schedule, mode, outputs). */
  editAgent(agentId: string, next: Proposal): Promise<void>;

  // ---- conversations -------------------------------------------------------------------------
  /** The owner says something in a channel (or the manager's DM); resolves when the reply is in. */
  sendMessage(channel: string, text: string): Promise<void>;
  /** Answers a needs-context card: the answer becomes a draft reply. */
  answerNeedsContext(messageId: string, answer: string): Promise<void>;
  /** Confirms a manager's proposal card: the agent is created and scheduled. */
  confirmProposal(messageId: string, proposal: Proposal): Promise<Agent>;
  cancelProposal(messageId: string): Promise<void>;

  // ---- drafts and the send gate --------------------------------------------------------------
  /** Resolves with the id the core gave it. */
  createDraft(draft: NewDraft): Promise<string>;
  editDraft(id: string, body: string): Promise<void>;
  discardDraft(id: string): Promise<void>;
  /** The owner approves it; it sends when they press Send. */
  approveDraft(id: string): Promise<void>;
  /** The owner approves it and it sends now. */
  approveAndSend(id: string): Promise<void>;
  /** Sends if the gate allows it now (approved, Pre-approved and covered), or holds it on Auto. */
  send(id: string): Promise<SendResult>;
  /** Stops Auto's hold; the draft waits again. */
  undoSend(id: string): Promise<void>;
  revokeApproval(id: string): Promise<void>;

  // ---- accounts and their connectors (task #23) ------------------------------------------------
  /** Checks every account's connectors again. */
  refreshAccounts(): Promise<void>;
  /** Signs `connector` in on `account`; resolves whether it's connected now. Held work retries. */
  connectConnector(account: string, connector: ConnectorId): Promise<boolean>;
  /** Which account a widget's refreshes use. An agent's goes with its definition (`editAgent`). */
  setWidgetAccount(widgetId: string, choice: AccountChoice): Promise<void>;
  /** Answers Auto's one question: for `connector`, use `account` (and its workspace). A host setting. */
  preferAccount(connector: ConnectorId, account: string): Promise<void>;
  /** Forgets that answer: Auto asks again. */
  forgetPreference(connector: ConnectorId): Promise<void>;
  /**
   * Puts back what a routing change changed (the picker's Undo, or a history entry's Revert),
   * through `settings.set` with the version this device last read: if the key changed again since,
   * nothing is overwritten (`changed_again`) and the latest is read. `gone`: that change isn't in
   * the history any more. It never sends anything.
   */
  revertRoutingChange(version: number): Promise<RevertResult>;
  /**
   * Turns "Let Claude Code keep its own memory" on or off for a space, the protected
   * `policy.claude_memory`. It writes through the settings API with the version this device read:
   * a conflict reloads and the change is made again, once. Only a paired app device (the gate) may;
   * it never writes any other `policy.*` key, and never sends anything.
   */
  setClaudeMemory(space: string, on: boolean): Promise<void>;
  /** The owner chose to wait for a limited account: its held work runs when the limit resets. */
  waitFor(account: string): Promise<void>;

  // ---- notifications ---------------------------------------------------------------------------
  dismissNotice(id: string): Promise<void>;

  // ---- Pending on you --------------------------------------------------------------------------
  /**
   * Answers an item: a suggested answer (`choice`) or free text. The list delivers it to the
   * asker. An approval is decided only by an explicit choice (the gate sends or discards it);
   * free text on one is a note and never sends. Answering an assumed item changes its answer
   * (the manager redoes the dependent work).
   */
  answerPending(id: string, answer: PendingAnswer): Promise<void>;
  /** Keeps the manager's assumed answer. */
  confirmAssumed(id: string): Promise<void>;

  // ---- pairing this device (src/core/pairing.ts) ---------------------------------------------
  /**
   * Asks rlxd to pair this device (`gate.pair`), then waits on the request (`gate.pair_wait`).
   * The core does this itself at first connect and after an update; the person, after a request
   * ended without pairing. It only asks: the confirm comes from outside the app (a paired device,
   * or `rlxd gate approve` with the code). No core call confirms this device's own pairing.
   */
  askToPair(): Promise<void>;
  /** `rlxd gate unpair <device>`: only while this device is paired. Resolves whether it was unpaired. */
  unpairDevice(name: string): Promise<boolean>;
  /**
   * The person saw a draft the gate sent under its rule (Auto, a standing approval): the item it
   * left open for their confirm closes. Nothing is sent.
   */
  confirmSent(id: string): Promise<void>;
  /** Closes an open item unanswered; an approval's draft is discarded. */
  dismissPending(id: string): Promise<void>;
  /** The section was seen: the shared marker moves to the newest item (`view` does this too). */
  markPendingSeen(): Promise<void>;
  /** No unread dot anywhere; the list still shows. A host setting. */
  setPendingMuted(muted: boolean): Promise<void>;
  /** The off switch: hides the badge, the section and the cards on every surface. A host setting. */
  setPendingEnabled(enabled: boolean): Promise<void>;
}

/**
 * What a routing revert did: put back; not, because it changed again since this device read it
 * (`conflict`: nothing was overwritten); not, because rlx couldn't be reached or didn't take it;
 * or the change is no longer in the history.
 */
export type RevertResult = "reverted" | "changed_again" | "unreachable" | "refused" | "gone";
