/**
 * MemoryDashboards: the dashboards store for the browser preview and the tests, with the Rust
 * store's rules and words (src-tauri/src/dashboards/store.rs): the caps, the names, ids made by the
 * store, every write checked, a refused op changing nothing, and agents only asking to delete.
 * The preview keeps it in the browser's storage under its own key, so it survives a reload; the
 * tests keep it in memory. `seed` and `applyAs` stand in for an agent (the tests' way to add an
 * agent's widget or a pending request).
 */
import { validateSpec } from "../widgetSpec.ts";
import { catalogEntry, checkConfig, checkState, errorLine } from "../dashboards/catalog.ts";
import {
  AGENT_OPS,
  LIMITS,
  depth,
  STORE_VERSION,
  type Actor,
  type ApplyResult,
  type Dashboard,
  type DashboardBackend,
  type DashboardOp,
  type DashboardsView,
  type NewWidget,
  type Pending,
  type Placement,
  type Size,
  type StoredWidget,
} from "../dashboards/types.ts";

/** What the file holds (the view without `rev`, `problems` and `notice`). */
export interface StoreFile {
  version: typeof STORE_VERSION;
  migrated: boolean;
  dashboards: Dashboard[];
  widgets: StoredWidget[];
  pending: Pending[];
}

export const PREVIEW_DASHBOARDS_KEY = "rlx.fake-dashboards.v1";

export interface MemoryDashboardsOptions {
  now?: () => number;
  /** Where the preview keeps the file; memory only when absent. */
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  key?: string;
  /** The store's contents when nothing is stored yet (tests; the preview's browser checks). */
  seed?: Partial<StoreFile>;
}

// The validator's controls, tab and newline, and for a name also the C1 controls and the line
// and paragraph separators.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f\u2028\u2029​-‏‪-‮⁦-⁩﻿\n\t]/;
const LABEL = /^[A-Za-z0-9_.-]{1,64}$/;
const SIZE_SET = new Set<string>(["s", "m", "l"]);

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
const chars = (text: string): number => [...text].length;

/** Refused: nothing was written. */
export class StoreRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreRefusal";
  }
}

const refuse = (message: string): never => {
  throw new StoreRefusal(message);
};

export function isActor(value: unknown): value is Actor {
  return value === "user" || (typeof value === "string" && value.startsWith("agent:") && LABEL.test(value.slice(6)));
}

const EMPTY: StoreFile = { version: STORE_VERSION, migrated: false, dashboards: [], widgets: [], pending: [] };

export class MemoryDashboards implements DashboardBackend {
  private file: StoreFile;
  private rev = 1;
  private readonly now: () => number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly key: string;
  private readonly listeners = new Set<(view: DashboardsView) => void>();
  private counter = 0;

  constructor(options: MemoryDashboardsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.storage = options.storage ?? null;
    this.key = options.key ?? PREVIEW_DASHBOARDS_KEY;
    this.file = this.load() ?? { ...structuredClone(EMPTY), ...structuredClone(options.seed ?? {}) };
  }

  private load(): StoreFile | null {
    try {
      const raw = this.storage?.getItem(this.key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoreFile;
      return parsed && parsed.version === STORE_VERSION ? parsed : null;
    } catch {
      return null;
    }
  }

  view(): DashboardsView {
    const problems: Record<string, string> = {};
    for (const widget of this.file.widgets) {
      const why = problemOf(widget);
      if (why) problems[widget.id] = why;
    }
    return { ...structuredClone(this.file), rev: this.rev, problems, notice: null };
  }

  read(): Promise<DashboardsView> {
    return Promise.resolve(this.view());
  }

  apply(op: DashboardOp): Promise<ApplyResult> {
    try {
      return Promise.resolve(this.applyAs(op, "user"));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  subscribe(listener: (view: DashboardsView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** An op as `actor`: the app is "user"; the tests stand in for an agent with "agent:<label>". */
  applyAs(op: DashboardOp, actor: Actor): ApplyResult {
    if (!isActor(actor)) refuse("An agent's label is 1 to 64 letters, digits, dots, dashes or underscores.");
    if (actor !== "user" && !AGENT_OPS.includes(op.op)) refuse("Only the person using the app can do that.");
    if (op.op === "ack_notice") return { view: this.view() };
    if (op.op === "migrate" && this.file.migrated) return { view: this.view() };
    if (op.op === "request_delete") {
      const existing = this.file.pending.find((p) => p.action === op.action && p.target === op.target);
      if (existing && this.exists(op.action, op.target)) return { view: this.view(), id: existing.id };
    }
    const next = structuredClone(this.file);
    const id = this.change(next, op, actor);
    // Over 2 MB only refuses a change that makes the file larger: one already over can still shrink.
    const size = bytes(next);
    if (size > LIMITS.fileBytes && size > bytes(this.file)) refuse("That change would make the dashboards file larger than 2 MB, so it wasn't made.");
    this.file = next;
    this.rev += 1;
    try {
      this.storage?.setItem(this.key, JSON.stringify(next));
    } catch {
      // No storage: the preview's store lasts for the session.
    }
    const view = this.view();
    for (const listener of this.listeners) listener(view);
    return id === undefined ? { view } : { view, id };
  }

  // ---- the ops ------------------------------------------------------------------------------

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private newId(prefix: "d" | "w" | "p", taken: Set<string>): string {
    for (;;) {
      this.counter += 1;
      let n = Math.floor(Math.random() * 2 ** 30) ^ (this.now() + this.counter * 7919);
      let tail = "";
      for (let i = 0; i < 10; i += 1) {
        tail += "abcdefghijklmnopqrstuvwxyz234567"[Math.abs(n) % 32];
        n = Math.floor(Math.abs(n) / 32) + this.counter * (i + 1) * 31;
      }
      const id = `${prefix}_${tail}`;
      if (!taken.has(id)) return id;
    }
  }

  private ids(file: StoreFile): Set<string> {
    return new Set([...file.dashboards.map((d) => d.id), ...file.widgets.map((w) => w.id), ...file.pending.map((p) => p.id)]);
  }

  private exists(action: Pending["action"], target: string): boolean {
    return action === "delete_dashboard" ? this.file.dashboards.some((d) => d.id === target) : this.file.widgets.some((w) => w.id === target);
  }

  private change(file: StoreFile, op: DashboardOp, actor: Actor): string | undefined {
    const now = this.stamp();
    const dashboard = (id: string): Dashboard => file.dashboards.find((d) => d.id === id) ?? refuse("That dashboard isn't there any more.");
    const widget = (id: string): StoredWidget => file.widgets.find((w) => w.id === id) ?? refuse("That widget isn't there any more.");
    const touch = (d: Dashboard) => {
      d.updated_at = now;
      d.placements.forEach((p, i) => (p.order = i));
    };
    const placed = (d: Dashboard, widgetId: string): Placement => d.placements.find((p) => p.widget_id === widgetId) ?? refuse("That widget isn't on this dashboard.");
    const size = (value: unknown): Size => (typeof value === "string" && SIZE_SET.has(value) ? (value as Size) : refuse("A size is s, m or l."));

    switch (op.op) {
      case "create_dashboard": {
        if (file.dashboards.length >= LIMITS.dashboards) refuse("You have 50 dashboards, the most rlx keeps. Delete one first.");
        const id = this.newId("d", this.ids(file));
        file.dashboards.push({ id, name: checkName(op.name, file.dashboards), created_at: now, updated_at: now, placements: [] });
        return id;
      }
      case "rename_dashboard": {
        const d = dashboard(op.id);
        d.name = checkName(op.name, file.dashboards, d.id);
        d.updated_at = now;
        return undefined;
      }
      case "clone_dashboard": {
        const from = dashboard(op.id);
        if (file.dashboards.length >= LIMITS.dashboards) refuse("You have 50 dashboards, the most rlx keeps. Delete one first.");
        const taken = this.ids(file);
        const id = this.newId("d", taken);
        taken.add(id);
        const placements = from.placements.map((p) => ({ ...p }));
        if (op.duplicate_widgets) {
          for (const placement of placements) {
            const original = widget(placement.widget_id);
            if (file.widgets.length >= LIMITS.widgets) refuse("rlx keeps at most 200 widgets. Discard one first.");
            const copyId = this.newId("w", taken);
            taken.add(copyId);
            const { state: _state, ...rest } = original as StoredWidget & { state?: unknown };
            file.widgets.push({ ...structuredClone(rest), id: copyId, created_at: now, created_by: actor } as StoredWidget);
            placement.widget_id = copyId;
          }
        }
        file.dashboards.push({ id, name: checkName(op.name, file.dashboards), created_at: now, updated_at: now, placements });
        return id;
      }
      case "delete_dashboard":
        dashboard(op.id);
        deleteDashboard(file, op.id);
        return undefined;
      case "add_widget": {
        if (file.widgets.length >= LIMITS.widgets) refuse("rlx keeps at most 200 widgets. Discard one first.");
        const target = op.dashboard_id === undefined ? null : dashboard(op.dashboard_id);
        const id = this.newId("w", this.ids(file));
        const made = makeWidget(op.widget, id, now, actor);
        file.widgets.push(made);
        if (target) {
          target.placements.push({ widget_id: id, order: target.placements.length, size: op.size === undefined ? defaultSize(made) : size(op.size) });
          touch(target);
        }
        return id;
      }
      case "update_widget": {
        const w = widget(op.id);
        // A new config carries the widget's state over as the Rust store does (carry_state); with
        // neither, nothing changes.
        if (w.kind === "builtin") {
          if (op.spec !== undefined) refuse("A built-in widget changes by its config.");
          if (op.config !== undefined) {
            w.config = checkedConfig(w.type, op.config);
            const state = carryState(w.type, w.state, w.config);
            if (state === undefined) delete w.state;
            else w.state = state;
          }
        } else {
          if (op.config !== undefined) refuse("A declarative widget changes by its spec.");
          if (op.spec !== undefined) {
            w.spec = checkedSpec(op.spec) as typeof w.spec;
            // Pushed data stays while the widget is still a pushed one.
            if (w.spec.source.kind !== "pushed") delete w.state;
          }
        }
        return undefined;
      }
      case "push_data": {
        const w = widget(op.id);
        if (w.kind !== "declarative" || w.spec.source.kind !== "pushed") refuse("Only a widget whose source is pushed takes pushed data.");
        else {
          if (w.created_by !== actor) refuse("Only the agent that made this widget can push its data.");
          if (bytes(op.data ?? null) > LIMITS.dataBytes) refuse("That data is over 64 KB, so it wasn't saved.");
          if (depth(op.data ?? null) > LIMITS.dataDepth) refuse("That data nests deeper than 32 levels (arrays and objects inside each other), so it wasn't saved.");
          w.state = { data: structuredClone(op.data ?? null), pushedAt: now };
        }
        return undefined;
      }
      case "set_widget_state": {
        const w = widget(op.id);
        if (w.kind !== "builtin") refuse("Only built-in widgets have state.");
        else {
          const errors = checkState(w.type, op.state);
          if (errors.length) refuse(`That widget's state isn't valid: ${errorLine(errors)}`);
          if (op.state === null || op.state === undefined) delete w.state;
          else w.state = structuredClone(op.state);
        }
        return undefined;
      }
      case "discard_widget":
        widget(op.id);
        discardWidget(file, op.id);
        return undefined;
      case "place_widget": {
        const d = dashboard(op.dashboard_id);
        const w = widget(op.widget_id);
        if (d.placements.some((p) => p.widget_id === w.id)) refuse("That widget is already on this dashboard.");
        d.placements.push({ widget_id: w.id, order: d.placements.length, size: op.size === undefined ? defaultSize(w) : size(op.size) });
        touch(d);
        return undefined;
      }
      case "unplace_widget": {
        const d = dashboard(op.dashboard_id);
        placed(d, op.widget_id);
        d.placements = d.placements.filter((p) => p.widget_id !== op.widget_id);
        touch(d);
        return undefined;
      }
      case "move_widget": {
        const d = dashboard(op.dashboard_id);
        const p = placed(d, op.widget_id);
        const rest = d.placements.filter((x) => x !== p);
        const to = Math.max(0, Math.min(rest.length, Math.trunc(Number(op.to) || 0)));
        rest.splice(to, 0, p);
        d.placements = rest;
        touch(d);
        return undefined;
      }
      case "resize_widget": {
        const d = dashboard(op.dashboard_id);
        placed(d, op.widget_id).size = size(op.size);
        touch(d);
        return undefined;
      }
      case "request_delete": {
        if (op.action === "delete_dashboard") dashboard(op.target);
        else if (op.action === "delete_widget") widget(op.target);
        else refuse("An agent can ask to delete a dashboard or a widget.");
        if (file.pending.length >= LIMITS.pending) refuse("Too many requests are waiting for you. Answer some first.");
        const id = this.newId("p", this.ids(file));
        file.pending.push({ id, action: op.action, target: op.target, requested_by: actor, requested_at: now });
        return id;
      }
      case "resolve_pending": {
        const request = file.pending.find((p) => p.id === op.id) ?? refuse("That request isn't there any more.");
        file.pending = file.pending.filter((p) => p.id !== request.id);
        if (op.confirm) {
          if (request.action === "delete_dashboard" && file.dashboards.some((d) => d.id === request.target)) deleteDashboard(file, request.target);
          if (request.action === "delete_widget" && file.widgets.some((w) => w.id === request.target)) discardWidget(file, request.target);
        }
        return undefined;
      }
      case "migrate": {
        const taken = this.ids(file);
        let name = "Main";
        for (let n = 2; file.dashboards.some((d) => d.name.toLowerCase() === name.toLowerCase()); n += 1) name = `Main ${n}`;
        const id = this.newId("d", taken);
        taken.add(id);
        const main: Dashboard = { id, name, created_at: now, updated_at: now, placements: [] };
        for (const old of op.widgets) {
          let made: StoredWidget | null = null;
          const widgetId = this.newId("w", taken);
          if (old.type === "clock" || old.type === "timer" || old.type === "pomodoro") made = makeWidget({ kind: "builtin", type: old.type }, widgetId, now, "user");
          else if (old.type === "declarative" && validateSpec(old.spec).ok) made = makeWidget({ kind: "declarative", spec: old.spec }, widgetId, now, "user");
          if (!made) continue;
          if (file.widgets.length >= LIMITS.widgets) break;
          taken.add(widgetId);
          file.widgets.push(made);
          main.placements.push({ widget_id: widgetId, order: main.placements.length, size: defaultSize(made) });
        }
        if (file.dashboards.length >= LIMITS.dashboards) refuse("You have 50 dashboards, the most rlx keeps. Delete one first.");
        file.dashboards.push(main);
        file.migrated = true;
        return id;
      }
      case "ack_notice":
        return undefined;
    }
  }
}

/**
 * A built-in's state across a change to its config: a running timer or pomodoro runs on to the
 * end it had; a stopped one starts afresh from the new config (a pomodoro keeps its count); an
 * alarm keeps whether it is on, and when it last rang; anything else keeps its state.
 */
function carryState(type: string, state: unknown, config: Record<string, unknown>): unknown {
  if (state === undefined || state === null) return undefined;
  const running = typeof state === "object" && (state as { endsAt?: unknown }).endsAt != null;
  if (type === "timer" && !running) return undefined;
  if (type === "pomodoro" && !running) {
    const done = Number((state as { done?: unknown }).done) || 0;
    const work = typeof config.workMinutes === "number" ? config.workMinutes : 25;
    return done > 0 ? { phase: "focus", endsAt: null, remainingSec: work * 60, done } : undefined;
  }
  return state;
}

function checkName(raw: unknown, dashboards: Dashboard[], self?: string): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) refuse("A dashboard needs a name.");
  if (chars(name) > LIMITS.name) refuse("A dashboard's name can be at most 60 characters.");
  if (CONTROL.test(name)) refuse("A dashboard's name can't contain control characters.");
  if (dashboards.some((d) => d.id !== self && d.name.toLowerCase() === name.toLowerCase())) refuse(`There's already a dashboard called “${name}”.`);
  return name;
}

function checkedConfig(type: string, raw: unknown): Record<string, unknown> {
  const entry = catalogEntry(type);
  if (!entry) return refuse(`There's no built-in widget called “${type}”.`);
  const result = checkConfig(type, raw);
  return result.ok ? result.config : refuse(`The ${entry.title} settings aren't valid: ${errorLine(result.errors)}`);
}

function checkedSpec(raw: unknown): unknown {
  if (bytes(raw ?? null) > LIMITS.specBytes) refuse("That widget's description is over 64 KB.");
  const result = validateSpec(raw);
  return result.ok ? result.spec : refuse(`The widget description isn't valid: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
}

function makeWidget(input: NewWidget, id: string, now: string, actor: Actor): StoredWidget {
  if (input.kind === "builtin") return { id, kind: "builtin", type: input.type, config: checkedConfig(input.type, input.config), created_at: now, created_by: actor };
  if (input.kind === "declarative") return { id, kind: "declarative", spec: checkedSpec(input.spec) as never, created_at: now, created_by: actor };
  return refuse("A widget is a built-in or a declarative one.");
}

function defaultSize(widget: StoredWidget): Size {
  return widget.kind === "builtin" ? (catalogEntry(widget.type)?.size ?? "s") : "m";
}

function deleteDashboard(file: StoreFile, id: string): void {
  file.dashboards = file.dashboards.filter((d) => d.id !== id);
  file.pending = file.pending.filter((p) => !(p.action === "delete_dashboard" && p.target === id));
}

function discardWidget(file: StoreFile, id: string): void {
  file.widgets = file.widgets.filter((w) => w.id !== id);
  for (const d of file.dashboards) {
    if (d.placements.some((p) => p.widget_id === id)) {
      d.placements = d.placements.filter((p) => p.widget_id !== id);
      d.placements.forEach((p, i) => (p.order = i));
    }
  }
  file.pending = file.pending.filter((p) => !(p.action === "delete_widget" && p.target === id));
}

/** Why a stored widget fails today's checks, or null. */
function problemOf(widget: StoredWidget): string | null {
  if (widget.kind === "declarative") {
    const result = validateSpec(widget.spec);
    return result.ok ? null : result.errors.map((e) => `${e.path} ${e.message}`).join("; ");
  }
  if (!catalogEntry(widget.type)) return "type is not a built-in widget";
  const config = checkConfig(widget.type, widget.config);
  if (!config.ok) return errorLine(config.errors);
  const state = checkState(widget.type, widget.state);
  return state.length ? errorLine(state) : null;
}
