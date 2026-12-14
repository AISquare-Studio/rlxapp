/**
 * The Core interface: the app core the screens talk to (architecture §2). For the developer app
 * (2026-12-05) it owns the kept settings (the theme and the engine home) and the
 * Dashboard: its widgets, their data jobs, the timers and the notifications they fire. The engine
 * (rlxd) does the agentic work underneath; the React tree keeps only navigation and toasts. The
 * general-user parts (agents, conversations, drafts and the send gate, Pending, pairing, accounts,
 * routing) are in deprecated/src/core/types.ts.
 *
 * Every mutator returns a Promise: the real core (Rust, and rlxd behind it) decides, mints ids
 * and may ask the owner in a native dialog before it resolves. The snapshot follows its
 * changes; screens never assume a change landed synchronously. `snapshot`, `subscribe`,
 * `watchWidget` and `dispose` are local registrations and stay synchronous.
 *
 * Storage: the theme goes to the host (rlxd's settings API, handoff addendum §4), so every device
 * on that host sees it; the engine home stays in this device's `DeviceStore`; the dashboards and
 * their widgets are the dashboards store's (the Rust core's in the app: src/core/dashboards/).
 * `FakeCore` (./fake/) implements this over any `Engine` and any `DashboardBackend`.
 */
import type { Unsubscribe } from "../engine/types.ts";
import type { Notice, Settings, WidgetInstance } from "../state/model.ts";
import type { ConnectorId } from "./connectors.ts";
import type { ApplyResult, DashboardOp, DashboardsView } from "./dashboards/types.ts";
import type { PomodoroAction, StopwatchAction, TimerAction } from "./timers.ts";
import type { WidgetSpec } from "./widgetSpec.ts";

/** A widget's data, from its data job: the last good output, kept through a failed refresh. */
export interface WidgetData {
  /** null until the first good refresh. */
  data: unknown;
  status: "refreshing" | "ok" | "error";
  fetchedAt: number | null;
  /**
   * A declarative widget's last good refresh: it found new data, or the same as before. Its
   * refreshes are pinned reads, so neither used Claude.
   */
  lastRefresh?: "new" | "same";
}

/** What "Ask an agent to make a widget" returns: the agent's spec, validated by the core, and one dry-run refresh's data for the preview. */
export interface WidgetProposal {
  spec: WidgetSpec;
  sample: unknown;
}

/** A connector the Edit form can read from, with its read tools. */
export interface WidgetSource {
  connector: ConnectorId;
  tools: string[];
}

/** Everything the core knows, as one immutable value; a new object after every change. */
export interface CoreSnapshot {
  /** The host's settings and this device's settings, as one view. */
  settings: Settings;
  /** Notifications a loud widget or a timer fired (mock system notifications in the window). */
  notices: Notice[];
  /** Each watched widget's data, by widget id; dropped when no one watches it. */
  widgetData: Record<string, WidgetData>;
  /**
   * Widgets whose spec fails the core's gate (the validator, or a tool that isn't read-only), by
   * widget id, with why. The core never runs them; their tiles say so.
   */
  widgetProblems: Record<string, string>;
  /**
   * The dashboards and their widgets, as the store holds them (src/core/dashboards/): null until
   * the first read. The time widgets' state rides on each widget.
   */
  dashboards: DashboardsView | null;
}

/** Settings any screen may change. */
export type SettingsPatch = Partial<Settings>;

export interface Core {
  snapshot(): CoreSnapshot;
  /** Fires after every change; read `snapshot()` then. */
  subscribe(listener: () => void): Unsubscribe;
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

  // ---- dashboards and their widgets ---------------------------------------------------------
  /**
   * One change to the dashboards store, as the person using the app. Rejects with the store's
   * calm sentence when it refuses (nothing changed then), and a declarative spec whose source
   * isn't one of its connector's read tools.
   */
  applyDashboards(op: DashboardOp): Promise<ApplyResult>;
  /** Refreshes a watched widget now. */
  refreshWidget(id: string): Promise<void>;
  /**
   * "Ask an agent to make a widget": a tool-less WidgetAuthor run describes one; the core
   * validates the spec (rejecting an invalid one) and dry-runs one refresh for the preview.
   */
  proposeWidget(request: string): Promise<WidgetProposal>;
  /** One dry-run refresh of a spec for a preview (after an edit); adds nothing. Rejects an invalid spec. */
  previewWidget(spec: WidgetSpec): Promise<unknown>;
  /** The connectors and read tools a declarative widget may read from. */
  widgetSources(): Promise<WidgetSource[]>;
  /**
   * Opens a link a widget shows, after the owner clicked it: https only, and only a link in that
   * widget's current data or its spec. The engine hands it to the system browser; the main
   * window never opens one itself. Resolves whether it opened.
   */
  openLink(widgetId: string, url: string): Promise<boolean>;
  updateTimer(widgetId: string, action: TimerAction): Promise<void>;
  /** A stopped timer's length; its settings change in the store, so it starts fresh. */
  setTimerMinutes(widgetId: string, minutes: number): Promise<void>;
  updateStopwatch(widgetId: string, action: StopwatchAction): Promise<void>;
  updatePomodoro(widgetId: string, action: PomodoroAction): Promise<void>;
  /** Turns an alarm on or off. It rings in the app while the app runs (a notice until dismissed, and a sound if set). */
  setAlarmOn(widgetId: string, on: boolean): Promise<void>;

  // ---- notifications ---------------------------------------------------------------------------
  dismissNotice(id: string): Promise<void>;
}
