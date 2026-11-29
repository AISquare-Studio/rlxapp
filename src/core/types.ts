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
import type { AccountChoice, ClaudeAccount, HostSettings, Unsubscribe } from "../engine/types.ts";
import type { Agent } from "../state/agents.ts";
import type { ActivityItem, Card, Draft, Message, Notice, Proposal, SendMode, Settings, StandingApproval, WidgetInstance } from "../state/model.ts";
import type { ConnectorId } from "./connectors.ts";
import type { SendResult } from "./gate.ts";
import type { PendingAnswer, PendingItem, PendingMarker } from "./pending.ts";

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
  /** The rlx service's settings (start at login, its tray icon), from the engine; null until read. */
  service: HostSettings | null;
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
  /** The rlx service's settings, written through the engine. */
  updateServiceSettings(patch: Partial<HostSettings>): Promise<void>;

  // ---- Home's widgets -----------------------------------------------------------------------
  addWidget(widget: WidgetInstance): Promise<void>;
  removeWidget(id: string): Promise<void>;
  moveWidget(id: string, to: number): Promise<void>;
  /** Refreshes a watched widget now. */
  refreshWidget(id: string): Promise<void>;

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

  /**
   * Makes a widget from what the owner asked for (the Ask flow's widget_author run), on
   * `account`; resolves with its title and HTML, for the preview.
   */
  authorWidget(prompt: string, account: AccountChoice): Promise<{ title: string; html: string }>;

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
  /** Closes an open item unanswered; an approval's draft is discarded. */
  dismissPending(id: string): Promise<void>;
  /** The section was seen: the shared marker moves to the newest item (`view` does this too). */
  markPendingSeen(): Promise<void>;
  /** No unread dot anywhere; the list still shows. A host setting. */
  setPendingMuted(muted: boolean): Promise<void>;
  /** The off switch: hides the badge, the section and the cards on every surface. A host setting. */
  setPendingEnabled(enabled: boolean): Promise<void>;
}
