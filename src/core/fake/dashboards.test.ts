import { describe, expect, it } from "vitest";
import { OPEN_PRS_SPEC } from "../widgetExamples.ts";
import { MemoryDashboards } from "./dashboards.ts";
import { newlyCreated, unplaced } from "../dashboards/select.ts";
import { AGENT_OPS, LIMITS, depth, type DashboardOp, type DashboardsView } from "../dashboards/types.ts";

/**
 * The preview's and the tests' store, held to the same rules as the app's Rust store
 * (src-tauri/src/dashboards/): the messages, caps and the agent's limits match word for word.
 */

const NOW = Date.parse("2026-12-08T09:30:00.000Z");

function fresh() {
  const store = new MemoryDashboards({ now: () => NOW });
  const apply = (op: DashboardOp) => store.applyAs(op, "user");
  const create = (name: string) => apply({ op: "create_dashboard", name }).id as string;
  const add = (type: string, dashboard_id?: string, config?: Record<string, unknown>) =>
    apply({ op: "add_widget", widget: { kind: "builtin", type, ...(config ? { config } : {}) }, ...(dashboard_id ? { dashboard_id } : {}) }).id as string;
  return { store, apply, create, add, view: () => store.view() };
}

describe("the dashboards store", () => {
  it("names a dashboard trimmed, at most 60 characters, without controls, and once ignoring case", () => {
    const { apply, create, view } = fresh();
    const id = create("  Work  ");
    expect(view().dashboards[0]).toMatchObject({ id, name: "Work", placements: [], created_at: "2026-12-08T09:30:00.000Z" });
    expect(id).toMatch(/^d_[a-z2-7]{10}$/);
    expect(() => create("work")).toThrow("There's already a dashboard called “work”.");
    expect(() => create("   ")).toThrow("A dashboard needs a name.");
    expect(() => create("x".repeat(61))).toThrow("A dashboard's name can be at most 60 characters.");
    for (const bad of ["a\nb", "a\u202eb", "a\u0085b", "a\u009bb", "a\u2028b", "a\u2029b"]) expect(() => create(bad)).toThrow("A dashboard's name can't contain control characters.");
    // Renaming to its own name in another case is fine.
    apply({ op: "rename_dashboard", id, name: "WORK" });
    expect(view().dashboards[0]?.name).toBe("WORK");
  });

  it("keeps at most 50 dashboards, and a refused op changes nothing and says nothing", () => {
    const { store, create, view } = fresh();
    for (let i = 0; i < LIMITS.dashboards; i += 1) create(`D${i}`);
    let heard = 0;
    store.subscribe(() => (heard += 1));
    const rev = view().rev;
    expect(() => create("One more")).toThrow("You have 50 dashboards, the most rlx keeps. Delete one first.");
    expect(view().rev).toBe(rev);
    expect(heard).toBe(0);
  });

  it("checks a built-in's config and fills its defaults, and refuses what the catalog doesn't allow", () => {
    const { add, view } = fresh();
    add("pomodoro");
    expect(view().widgets[0]).toMatchObject({ kind: "builtin", type: "pomodoro", config: { workMinutes: 25, breakMinutes: 5 }, created_by: "user" });
    expect(() => add("timer", undefined, { minutes: 0 })).toThrow("The Timer settings aren't valid: config.minutes must be a whole number from 1 to 180");
    expect(() => add("alarm", undefined, { time: "9am" })).toThrow(/config.time must be a time like 07:30/);
    expect(() => add("weather")).toThrow("There's no built-in widget called “weather”.");
  });

  it("keeps a running timer, an alarm's switch and a pomodoro's count across a config edit, as the Rust store does", () => {
    const { apply, add, view } = fresh();
    const state = (id: string) => (view().widgets.find((w) => w.id === id) as { state?: unknown }).state;
    const timer = add("timer");
    const running = { endsAt: NOW + 300_000, remainingSec: 300 };
    apply({ op: "set_widget_state", id: timer, state: running });
    apply({ op: "update_widget", id: timer, config: { minutes: 9 } });
    expect(state(timer)).toEqual(running);
    const alarm = add("alarm", undefined, { time: "09:00" });
    apply({ op: "set_widget_state", id: alarm, state: { on: false, lastFiredAt: null } });
    apply({ op: "update_widget", id: alarm, config: { time: "07:15" } });
    expect(state(alarm)).toEqual({ on: false, lastFiredAt: null });
    const pomodoro = add("pomodoro");
    apply({ op: "set_widget_state", id: pomodoro, state: { phase: "break", endsAt: null, remainingSec: 100, done: 3 } });
    apply({ op: "update_widget", id: pomodoro, config: { workMinutes: 40, breakMinutes: 5 } });
    expect(state(pomodoro)).toEqual({ phase: "focus", endsAt: null, remainingSec: 2400, done: 3 });
  });

  it("changes a widget's config and starts its state afresh, and an update with nothing changes nothing", () => {
    const { apply, add, view } = fresh();
    const id = add("timer", undefined, { minutes: 5 });
    apply({ op: "set_widget_state", id, state: { endsAt: null, remainingSec: 120 } });
    apply({ op: "update_widget", id });
    expect(view().widgets[0]).toMatchObject({ config: { minutes: 5 }, state: { remainingSec: 120 } });
    apply({ op: "update_widget", id, config: { minutes: 9 } });
    expect(view().widgets[0]).toMatchObject({ config: { minutes: 9 } });
    expect(view().widgets[0]).not.toHaveProperty("state");
    expect(() => apply({ op: "set_widget_state", id, state: { endsAt: null } })).toThrow(/state isn't valid/);
  });

  it("places, moves, resizes and takes a widget off a dashboard, and the widget stays in the store", () => {
    const { apply, create, add, view } = fresh();
    const main = create("Main");
    const [a, b, c] = [add("clock", main), add("timer", main), add("stopwatch", main)];
    apply({ op: "move_widget", dashboard_id: main, widget_id: c, to: 0 });
    apply({ op: "resize_widget", dashboard_id: main, widget_id: a, size: "l" });
    expect(view().dashboards[0]?.placements).toEqual([
      { widget_id: c, order: 0, size: "s" },
      { widget_id: a, order: 1, size: "l" },
      { widget_id: b, order: 2, size: "s" },
    ]);
    apply({ op: "unplace_widget", dashboard_id: main, widget_id: a });
    expect(view().widgets.map((w) => w.id)).toContain(a);
    expect(() => apply({ op: "unplace_widget", dashboard_id: main, widget_id: a })).toThrow("That widget isn't on this dashboard.");
    apply({ op: "place_widget", dashboard_id: main, widget_id: a });
    expect(() => apply({ op: "place_widget", dashboard_id: main, widget_id: a })).toThrow("That widget is already on this dashboard.");
  });

  it("clones a dashboard sharing its widgets, or with its own copies, and a clone's name is free", () => {
    const { apply, create, add, view } = fresh();
    const main = create("Main");
    const clock = add("clock", main, { hour12: true });
    const shared = apply({ op: "clone_dashboard", id: main, name: "Main copy", duplicate_widgets: false }).id as string;
    const own = apply({ op: "clone_dashboard", id: main, name: "Main copy 2", duplicate_widgets: true }).id as string;
    const placements = (id: string) => view().dashboards.find((d) => d.id === id)?.placements.map((p) => p.widget_id);
    expect(placements(shared)).toEqual([clock]);
    const [copy] = placements(own) ?? [];
    expect(copy).not.toBe(clock);
    expect(view().widgets.find((w) => w.id === copy)).toMatchObject({ kind: "builtin", type: "clock", config: { hour12: true } });
    expect(() => apply({ op: "clone_dashboard", id: main, name: "main COPY", duplicate_widgets: false })).toThrow("There's already a dashboard called “main COPY”.");
  });

  it("deletes a dashboard but keeps its widgets, and discarding a widget takes it off every dashboard", () => {
    const { apply, create, add, view } = fresh();
    const [one, two] = [create("One"), create("Two")];
    const clock = add("clock", one);
    apply({ op: "place_widget", dashboard_id: two, widget_id: clock });
    apply({ op: "delete_dashboard", id: one });
    expect(view().widgets).toHaveLength(1);
    apply({ op: "discard_widget", id: clock });
    expect(view().widgets).toHaveLength(0);
    expect(view().dashboards[0]?.placements).toEqual([]);
  });

  it("lets an agent build and arrange, and only ask to delete: only the app's Delete deletes", () => {
    const { store, apply, create, add, view } = fresh();
    const main = create("Main");
    const clock = add("clock", main);
    const agent = (op: DashboardOp) => store.applyAs(op, "agent:planner-2");
    for (const op of [
      { op: "delete_dashboard", id: main },
      { op: "discard_widget", id: clock },
      { op: "set_widget_state", id: clock, state: null },
      { op: "migrate", widgets: [] },
      { op: "ack_notice" },
      { op: "resolve_pending", id: "p_any", confirm: true },
    ] as DashboardOp[]) {
      expect(AGENT_OPS).not.toContain(op.op);
      expect(() => agent(op)).toThrow("Only the person using the app can do that.");
    }
    expect(() => store.applyAs({ op: "create_dashboard", name: "X" }, "agent:no spaces" as never)).toThrow(/An agent's label/);
    const made = agent({ op: "add_widget", widget: { kind: "declarative", spec: OPEN_PRS_SPEC } }).id as string;
    expect(view().widgets.find((w) => w.id === made)?.created_by).toBe("agent:planner-2");
    const ask = agent({ op: "request_delete", action: "delete_dashboard", target: main }).id as string;
    // Asking twice is one request.
    expect(agent({ op: "request_delete", action: "delete_dashboard", target: main }).id).toBe(ask);
    expect(view().pending).toEqual([{ id: ask, action: "delete_dashboard", target: main, requested_by: "agent:planner-2", requested_at: "2026-12-08T09:30:00.000Z" }]);
    expect(view().dashboards).toHaveLength(1);
    expect(() => agent({ op: "request_delete", action: "delete_widget", target: "w_gone" })).toThrow("That widget isn't there any more.");
    // Keep: the request goes, the dashboard stays.
    apply({ op: "resolve_pending", id: ask, confirm: false });
    expect(view().pending).toEqual([]);
    expect(view().dashboards).toHaveLength(1);
    const again = agent({ op: "request_delete", action: "delete_dashboard", target: main }).id as string;
    apply({ op: "resolve_pending", id: again, confirm: true });
    expect(view().dashboards).toHaveLength(0);
    expect(view().widgets).toHaveLength(2);
  });

  it("moves the old dashboard into Main once, in order, keeping clocks, timers, pomodoros and valid specs", () => {
    const { apply, create, view } = fresh();
    create("Main");
    const old = [
      { type: "clock" },
      { type: "ask" },
      { type: "declarative", spec: OPEN_PRS_SPEC },
      { type: "declarative", spec: { ...OPEN_PRS_SPEC, html: "<p>x</p>" } },
      { type: "timer" },
      { type: "pomodoro" },
    ];
    const main = apply({ op: "migrate", widgets: old }).id as string;
    const migrated = view().dashboards.find((d) => d.id === main);
    expect(migrated?.name).toBe("Main 2");
    const kinds = migrated?.placements.map((p) => view().widgets.find((w) => w.id === p.widget_id)).map((w) => (w?.kind === "builtin" ? w.type : w?.kind));
    expect(kinds).toEqual(["clock", "declarative", "timer", "pomodoro"]);
    expect(migrated?.placements.map((p) => p.size)).toEqual(["s", "m", "s", "s"]);
    const rev = view().rev;
    apply({ op: "migrate", widgets: old });
    expect(view().rev).toBe(rev);
    expect(view().dashboards).toHaveLength(2);
    expect(view().migrated).toBe(true);
  });

  it("survives a reload from its storage, and lists a stored widget that fails today's checks as a problem", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
    const first = new MemoryDashboards({ storage, now: () => NOW });
    const main = first.applyAs({ op: "create_dashboard", name: "Main" }, "user").id as string;
    first.applyAs({ op: "add_widget", dashboard_id: main, widget: { kind: "builtin", type: "clock" } }, "user");
    const again = new MemoryDashboards({ storage, now: () => NOW });
    const { rev: _a, ...one } = first.view();
    const { rev: _b, ...two } = again.view();
    expect(two).toEqual(one);
    const odd = new MemoryDashboards({
      seed: { widgets: [{ id: "w_odd", kind: "builtin", type: "sundial", config: {}, created_at: "2026-12-01T09:00:00.000Z", created_by: "user" }] },
    });
    expect(odd.view().problems).toEqual({ w_odd: "type is not a built-in widget" });
  });

  it("splits unplaced widgets into newly created (an agent's, under a day old) and the rest", () => {
    const { store, create, add, view } = fresh();
    create("Main");
    add("clock");
    const agent = (spec: unknown) => store.applyAs({ op: "add_widget", widget: { kind: "declarative", spec } }, "agent:helper").id as string;
    const recent = agent(OPEN_PRS_SPEC);
    const v: DashboardsView = view();
    const day = 24 * 60 * 60_000;
    expect(newlyCreated(v, NOW + 60_000).map((w) => w.id)).toEqual([recent]);
    expect(unplaced(v, NOW + 60_000).map((w) => w.id)).toHaveLength(1);
    expect(newlyCreated(v, NOW + day + 1)).toEqual([]);
    expect(unplaced(v, NOW + day + 1)).toHaveLength(2);
  });
});

describe("pushed data", () => {
  const pushedSpec = () => {
    const { refresh: _refresh, ...rest } = structuredClone(OPEN_PRS_SPEC);
    return { ...rest, source: { kind: "pushed" as const } };
  };

  it("takes data only from the agent that made the widget, only for a pushed widget, and at most 64 KB, as the Rust store does", () => {
    const { store, apply, add, view } = fresh();
    const id = store.applyAs({ op: "add_widget", widget: { kind: "declarative", spec: pushedSpec() } }, "agent:prj_a.maker").id as string;
    expect(view().problems).toEqual({});
    const push = (data: unknown, actor: "user" | `agent:${string}` = "agent:prj_a.maker") => store.applyAs({ op: "push_data", id, data }, actor);
    expect(() => push({}, "agent:prj_a.someone-else")).toThrow("Only the agent that made this widget can push its data.");
    expect(() => push({}, "user")).toThrow("Only the agent that made this widget can push its data.");
    const timer = add("timer");
    expect(() => store.applyAs({ op: "push_data", id: timer, data: {} }, "agent:prj_a.maker")).toThrow("Only a widget whose source is pushed takes pushed data.");
    const connector = apply({ op: "add_widget", widget: { kind: "declarative", spec: OPEN_PRS_SPEC } }).id as string;
    expect(() => store.applyAs({ op: "push_data", id: connector, data: {} }, "user")).toThrow("Only a widget whose source is pushed takes pushed data.");
    // 64 KiB exactly fits; one byte more doesn't (JSON.stringify's length: the quotes count).
    push("x".repeat(LIMITS.dataBytes - 2));
    expect(() => push("x".repeat(LIMITS.dataBytes - 1))).toThrow("That data is over 64 KB, so it wasn't saved.");
    // At most 32 levels deep, as the Rust store: its file must always read back.
    const nested = (levels: number): unknown => Array.from({ length: levels }).reduce<unknown>((inside) => [inside], 0);
    expect(depth(nested(LIMITS.dataDepth))).toBe(32);
    expect(depth({ a: [1, { b: [] }] })).toBe(4);
    push(nested(LIMITS.dataDepth));
    expect(() => push(nested(LIMITS.dataDepth + 1))).toThrow("That data nests deeper than 32 levels (arrays and objects inside each other), so it wasn't saved.");
    push({ items: [1] });
    expect(view().widgets.find((w) => w.id === id)).toMatchObject({ state: { data: { items: [1] }, pushedAt: "2026-12-08T09:30:00.000Z" } });
    expect(AGENT_OPS).toContain("push_data");
  });

  it("keeps a pushed widget's data through a spec edit while it stays pushed, and drops it when it doesn't", () => {
    const { store, apply, view } = fresh();
    const id = store.applyAs({ op: "add_widget", widget: { kind: "declarative", spec: pushedSpec() } }, "agent:prj_a.maker").id as string;
    store.applyAs({ op: "push_data", id, data: { items: [] } }, "agent:prj_a.maker");
    apply({ op: "update_widget", id, spec: { ...pushedSpec(), title: "Renamed" } });
    expect(view().widgets[0]).toHaveProperty("state");
    apply({ op: "update_widget", id, spec: OPEN_PRS_SPEC });
    expect(view().widgets[0]).not.toHaveProperty("state");
  });
});

