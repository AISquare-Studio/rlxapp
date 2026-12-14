/**
 * Dashboards: the store's shape and the operations on it, as the Rust core keeps them
 * (src-tauri/src/dashboards/). The file is `dashboards.json` in the app's own data dir; the UI
 * reads it whole (`DashboardsView`) and changes it one operation at a time (`DashboardOp`). Every
 * write is validated there, and every change, whoever made it, arrives as one `dashboards:changed`
 * event carrying the new view. The browser preview and the tests use `MemoryDashboards`
 * (src/core/fake/dashboards.ts), which keeps the same rules.
 */
import type { WidgetSpec } from "../widgetSpec.ts";

export const STORE_VERSION = 1;

/** A tile's size on a dashboard: one column, two, or the whole row. */
export const SIZES = ["s", "m", "l"] as const;
export type Size = (typeof SIZES)[number];

/** Who made a change: the person in the app, or a fleet agent by its label. */
export type Actor = "user" | `agent:${string}`;

export interface Placement {
  widget_id: string;
  /** 0, 1, 2…: the tile's place on this dashboard. */
  order: number;
  size: Size;
}

export interface Dashboard {
  id: string;
  name: string;
  /** RFC 3339, UTC, with milliseconds: 2026-12-08T09:30:00.000Z. */
  created_at: string;
  updated_at: string;
  /** In order. */
  placements: Placement[];
}

interface WidgetBase {
  id: string;
  created_at: string;
  created_by: Actor;
}

export interface BuiltinWidget extends WidgetBase {
  kind: "builtin";
  /** A catalog id (./catalog.json). */
  type: string;
  /** Validated against the catalog entry's config schema, defaults filled in. */
  config: Record<string, unknown>;
  /** A timer's, stopwatch's, pomodoro's or alarm's own state (the catalog's state schema); absent when fresh. */
  state?: unknown;
}

export interface DeclarativeWidget extends WidgetBase {
  kind: "declarative";
  spec: WidgetSpec;
  /** A pushed widget's data (its spec's source is `pushed`): the latest its creator pushed. Absent until the first push. */
  state?: PushedState;
}

/** What a pushed widget shows: the data its creator pushed last, and when. */
export interface PushedState {
  data: unknown;
  /** RFC 3339, UTC, with milliseconds. */
  pushedAt: string;
}

export type StoredWidget = BuiltinWidget | DeclarativeWidget;

export const PENDING_ACTIONS = ["delete_dashboard", "delete_widget"] as const;
export type PendingAction = (typeof PENDING_ACTIONS)[number];

/** An action waiting on the user's confirm in the app: an agent can ask, only the app's Delete does it. */
export interface Pending {
  id: string;
  action: PendingAction;
  /** The dashboard's or widget's id. */
  target: string;
  requested_by: Actor;
  requested_at: string;
}

export interface DashboardsView {
  version: typeof STORE_VERSION;
  /**
   * Higher for every change: the file's write count (the app's and every agent's tool server's)
   * plus one, plus each change to the notice this launch (said, cleared or OK'd). A view whose rev
   * isn't higher than one already shown is stale.
   */
  rev: number;
  /** The old Dashboard's widgets were moved in (once; see `migrate`). */
  migrated: boolean;
  dashboards: Dashboard[];
  widgets: StoredWidget[];
  pending: Pending[];
  /** Stored widgets that fail today's checks, by id, with why: never run, and their tiles say so. */
  problems: Record<string, string>;
  /**
   * Said once, calmly: the store file couldn't be read (and was set aside), or went. Cleared by
   * `ack_notice`, or by the core once it no longer holds (the file reads again, or is saved again).
   */
  notice: string | null;
}

/** A new widget: a built-in by its catalog id and config, or a declarative spec. */
export type NewWidget = { kind: "builtin"; type: string; config?: Record<string, unknown> } | { kind: "declarative"; spec: unknown };

/** One of the old Dashboard's widgets, for the one-time migration. */
export interface LegacyWidget {
  type: string;
  spec?: unknown;
}

/** Every change to the store. The UI sends them as the user; an agent may send only some (AGENT_OPS). */
export type DashboardOp =
  | { op: "create_dashboard"; name: string }
  | { op: "rename_dashboard"; id: string; name: string }
  | { op: "clone_dashboard"; id: string; name: string; duplicate_widgets: boolean }
  | { op: "delete_dashboard"; id: string }
  | { op: "add_widget"; widget: NewWidget; dashboard_id?: string; size?: Size }
  | { op: "update_widget"; id: string; config?: Record<string, unknown>; spec?: unknown }
  | { op: "set_widget_state"; id: string; state: unknown }
  | { op: "discard_widget"; id: string }
  | { op: "place_widget"; dashboard_id: string; widget_id: string; size?: Size }
  | { op: "unplace_widget"; dashboard_id: string; widget_id: string }
  | { op: "move_widget"; dashboard_id: string; widget_id: string; to: number }
  | { op: "resize_widget"; dashboard_id: string; widget_id: string; size: Size }
  | { op: "request_delete"; action: PendingAction; target: string }
  /** A pushed widget's new data; only the agent that made the widget may push. */
  | { op: "push_data"; id: string; data: unknown }
  | { op: "resolve_pending"; id: string; confirm: boolean }
  | { op: "migrate"; widgets: LegacyWidget[] }
  | { op: "ack_notice" };

export type OpName = DashboardOp["op"];

/** What an agent may do. Deleting, the user's confirm, timers' state and the migration are the app's alone. */
export const AGENT_OPS: readonly OpName[] = [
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

/** An applied op's answer: the new view, and the id it made (a dashboard, a widget or a request), if any. */
export interface ApplyResult {
  view: DashboardsView;
  id?: string;
}

/** The store the core talks to: Rust's in the app (./native.ts), MemoryDashboards in the preview and tests. */
export interface DashboardBackend {
  read(): Promise<DashboardsView>;
  /** Rejects with a calm sentence when the store refuses (a cap, a name, a check). Nothing is written then. */
  apply(op: DashboardOp): Promise<ApplyResult>;
  /** Every change, whoever made it. */
  subscribe(listener: (view: DashboardsView) => void): () => void;
}

/** The limits, the same in Rust (src-tauri/src/dashboards/mod.rs). */
export const LIMITS = {
  dashboards: 50,
  widgets: 200,
  pending: 100,
  /** A widget's spec, serialized. (The spec validator's own limit is lower: 16 KB.) */
  specBytes: 64 * 1024,
  /** The whole file, serialized. */
  fileBytes: 2 * 1024 * 1024,
  /** A dashboard's name, in characters. */
  name: 60,
  /** An agent's label, in characters. */
  label: 64,
  /** The data an agent pushes to a widget, serialized. */
  dataBytes: 64 * 1024,
  /** How deep that data may nest: one level for each array or object around a value. */
  dataDepth: 32,
} as const;

/** How deep `value` nests: 0 for a number, string, bool or null; one more for each array or object around it (store.rs `depth`). */
export function depth(value: unknown): number {
  if (Array.isArray(value)) return 1 + Math.max(0, ...value.map(depth));
  if (value !== null && typeof value === "object") return 1 + Math.max(0, ...Object.values(value).map(depth));
  return 0;
}

/** A widget made by an agent this long ago or less, that no dashboard places, is "Newly created". */
export const NEWLY_CREATED_MS = 24 * 60 * 60 * 1000;

/** The event the Rust store emits after every write, with the new view. */
export const DASHBOARDS_CHANGED = "dashboards:changed";
