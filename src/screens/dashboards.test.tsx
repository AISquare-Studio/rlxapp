import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { CATALOG, defaultConfig } from "../core/dashboards/catalog.ts";
import { MemoryDashboards } from "../core/fake/dashboards.ts";
import type { Actor, ApplyResult, Dashboard, DashboardOp, DashboardsView, StoredWidget } from "../core/dashboards/types.ts";
import { OPEN_PRS_SPEC } from "../core/widgetExamples.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { openDashboard } from "../test/dashboard.ts";
import { disposeFakeServices, fakeServices } from "../test/fakeServices.ts";

/**
 * The dashboards screens: the sidebar's list, a dashboard's ⋯ (rename, clone both ways, delete
 * with a confirm), the catalog (search, each built-in with its settings), tiles (reorder by
 * keyboard and by drag, resize, remove), Newly created (an agent's new widget, older ones under
 * Unplaced, Add to… and Discard), and an agent's request to delete, done only by Delete here.
 */

const settings = { ...DEFAULT_SETTINGS, widgets: [] };
const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function builtin(id: string, type: string, created_by: StoredWidget["created_by"] = "user", ago = 2 * 24 * HOUR): StoredWidget {
  return { id, kind: "builtin", type, config: defaultConfig(type), created_at: iso(Date.now() - ago), created_by };
}

function dashboard(id: string, name: string, widgets: string[]): Dashboard {
  const at = iso(Date.now() - 3 * 24 * HOUR);
  return { id, name, created_at: at, updated_at: at, placements: widgets.map((widget_id, order) => ({ widget_id, order, size: "s" })) };
}

async function launch(seed: { widgets?: StoredWidget[]; dashboards?: Dashboard[]; pending?: DashboardsView["pending"] } = {}, platform = browserPlatform) {
  const dashboards = new MemoryDashboards({ seed: { migrated: true, widgets: [], dashboards: [dashboard("d_main", "Main", [])], ...seed } });
  const services = fakeServices({ settings, stepMs: 20, seed: false, dashboards });
  render(<App platform={platform} {...services} />);
  return { dashboards, services, view: () => dashboards.view() };
}

const sidebarList = () => within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("list", { name: "Dashboards" });
const dialog = (name: string | RegExp) => screen.getByRole("dialog", { name });
const tileNames = () => [...document.querySelectorAll(".dash-grid .widget")].map((w) => w.getAttribute("aria-label"));

/** Opens the ⋯ (or text) menu called `label` and picks `item` (a menuitem, or a size's menuitemradio). */
async function menu(label: string, item: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(document.querySelector("[role^='menuitem']")).not.toBeNull());
  const entry = [...document.querySelectorAll<HTMLElement>("[role^='menuitem']")].find((el) => el.textContent?.trim() === item);
  if (!entry) throw new Error(`No “${item}” in ${label}`);
  fireEvent.click(entry);
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  disposeFakeServices();
});

describe("dashboards", () => {
  it("lists every dashboard in the sidebar, and makes a new one from there", async () => {
    const { view } = await launch({ dashboards: [dashboard("d_main", "Main", []), dashboard("d_ops", "Ops", [])] });
    await openDashboard("Ops");
    expect(within(sidebarList()).getAllByRole("button").map((b) => b.textContent?.trim())).toEqual(["Main", "Ops", "New dashboard", "Newly created"]);
    expect(within(sidebarList()).getByRole("button", { name: "Ops" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "New dashboard" }));
    const name = within(dialog("New dashboard")).getByRole("textbox", { name: "Name" });
    expect(name).toHaveProperty("value", "Dashboard");
    fireEvent.change(name, { target: { value: "Writing" } });
    fireEvent.click(within(dialog("New dashboard")).getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Writing" })).toBeTruthy();
    expect(screen.getByText("Nothing here yet. Add a widget to start.")).toBeTruthy();
    expect(view().dashboards.map((d) => d.name)).toEqual(["Main", "Ops", "Writing"]);
  });

  it("renames a dashboard, and says why a name is refused", async () => {
    const { view } = await launch({ dashboards: [dashboard("d_main", "Main", []), dashboard("d_ops", "Ops", [])] });
    await openDashboard("Main");
    await menu("Main actions", "Rename…");
    const name = within(dialog("Rename dashboard")).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "ops" } });
    fireEvent.click(within(dialog("Rename dashboard")).getByRole("button", { name: "Rename" }));
    expect(await within(dialog("Rename dashboard")).findByText("There's already a dashboard called “ops”.")).toBeTruthy();
    // Said once, in the dialog: no toast as well.
    expect(screen.getAllByText("There's already a dashboard called “ops”.")).toHaveLength(1);
    fireEvent.change(name, { target: { value: "Today" } });
    fireEvent.click(within(dialog("Rename dashboard")).getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Today" })).toBeTruthy();
    expect(view().dashboards[0]?.name).toBe("Today");
    expect(within(sidebarList()).getByRole("button", { name: "Today" })).toBeTruthy();
  });

  it("clones a dashboard sharing its widgets, or duplicating them", async () => {
    const { view } = await launch({ widgets: [builtin("w_clock", "clock")], dashboards: [dashboard("d_main", "Main", ["w_clock"])] });
    await openDashboard("Main");
    await menu("Main actions", "Clone…");
    expect(within(dialog("Clone Main")).getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Main copy");
    expect(within(dialog("Clone Main")).getByRole("radio", { name: "Share them: a change shows on both" })).toHaveProperty("checked", true);
    fireEvent.click(within(dialog("Clone Main")).getByRole("button", { name: "Clone" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Main copy" })).toBeTruthy();
    expect(view().dashboards[1]?.placements.map((p) => p.widget_id)).toEqual(["w_clock"]);

    await openDashboard("Main");
    await menu("Main actions", "Clone…");
    expect(within(dialog("Clone Main")).getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Main copy 2");
    fireEvent.click(within(dialog("Clone Main")).getByRole("radio", { name: "Duplicate widgets: the copy gets its own" }));
    fireEvent.click(within(dialog("Clone Main")).getByRole("button", { name: "Clone" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Main copy 2" })).toBeTruthy();
    const copy = view().dashboards[2]?.placements[0]?.widget_id;
    expect(copy).not.toBe("w_clock");
    expect(view().widgets.find((w) => w.id === copy)).toMatchObject({ kind: "builtin", type: "clock" });
    expect(screen.getByRole("region", { name: "Clock" })).toBeTruthy();
  });

  it("deletes a dashboard only after a confirm, and keeps its widgets", async () => {
    const { view } = await launch({ widgets: [builtin("w_clock", "clock")], dashboards: [dashboard("d_main", "Main", []), dashboard("d_ops", "Ops", ["w_clock"])] });
    await openDashboard("Ops");
    await menu("Ops actions", "Delete…");
    expect(within(dialog("Delete Ops?")).getByText(/Its widgets stay/)).toBeTruthy();
    fireEvent.click(within(dialog("Delete Ops?")).getByRole("button", { name: "Cancel" }));
    expect(view().dashboards).toHaveLength(2);
    await menu("Ops actions", "Delete…");
    fireEvent.click(within(dialog("Delete Ops?")).getByRole("button", { name: "Delete dashboard" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Main" })).toBeTruthy();
    expect(view().dashboards.map((d) => d.name)).toEqual(["Main"]);
    expect(view().widgets.map((w) => w.id)).toEqual(["w_clock"]);
    // The last one goes too: a quiet screen and one way forward.
    await menu("Main actions", "Delete…");
    fireEvent.click(within(dialog("Delete Main?")).getByRole("button", { name: "Delete dashboard" }));
    expect(await screen.findByText("No dashboards yet.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "New dashboard" }).length).toBeGreaterThan(0);
  });
});

describe("the catalog", () => {
  it("lists the five built-ins and searches titles, descriptions and keywords", async () => {
    await launch();
    await openDashboard();
    fireEvent.click(screen.getByRole("button", { name: "Add widget" }));
    const list = () => within(dialog("Add a widget")).queryByRole("list", { name: "Built-in widgets" });
    const titles = () => [...(list()?.querySelectorAll("strong") ?? [])].map((s) => s.textContent);
    expect(titles()).toEqual(CATALOG.map((e) => e.title));
    expect(titles()).toEqual(["Clock", "Timer", "Stopwatch", "Pomodoro", "Alarm"]);
    const search = within(dialog("Add a widget")).getByRole("searchbox", { name: "Search widgets" });
    // A keyword ("countdown"), and words found apart ("count" … "up").
    fireEvent.change(search, { target: { value: "count" } });
    expect(titles()).toEqual(["Timer", "Stopwatch"]);
    fireEvent.change(search, { target: { value: "up count" } });
    expect(titles()).toEqual(["Stopwatch"]);
    fireEvent.change(search, { target: { value: "breaks" } });
    expect(titles()).toEqual(["Pomodoro"]);
    fireEvent.change(search, { target: { value: "time zone" } });
    expect(titles()).toEqual(["Clock"]);
    fireEvent.change(search, { target: { value: "WAKE" } });
    expect(titles()).toEqual(["Alarm"]);
    fireEvent.change(search, { target: { value: "weather" } });
    expect(list()).toBeNull();
    expect(within(dialog("Add a widget")).getByText("No built-in widget matches “weather”.")).toBeTruthy();
  });

  it("adds each built-in with its settings", async () => {
    const { view } = await launch();
    await openDashboard();
    const pick = async (title: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Add widget" }));
      fireEvent.click(within(dialog("Add a widget")).getByRole("button", { name: new RegExp(`^${title}`) }));
      return within(await screen.findByRole("dialog", { name: `Add ${title}` }));
    };
    const add = async (title: string, step: ReturnType<typeof within>) => {
      fireEvent.click(step.getByRole("button", { name: "Add" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `Add ${title}` })).toBeNull());
    };

    let step = await pick("Clock");
    fireEvent.click(step.getByRole("checkbox", { name: "12-hour clock" }));
    fireEvent.change(step.getByRole("combobox", { name: /Second time zone/ }), { target: { value: "Asia/Tokyo" } });
    fireEvent.change(step.getByRole("textbox", { name: /Its label/ }), { target: { value: "Tokyo" } });
    await add("Clock", step);

    step = await pick("Timer");
    fireEvent.change(step.getByRole("spinbutton", { name: "Minutes" }), { target: { value: "0" } });
    expect(step.getByRole("button", { name: "Add" })).toHaveProperty("disabled", true);
    expect(step.getByRole("status").textContent).toContain("Minutes must be a whole number from 1 to 180");
    fireEvent.change(step.getByRole("spinbutton", { name: "Minutes" }), { target: { value: "15" } });
    await add("Timer", step);

    step = await pick("Stopwatch");
    expect(step.getByText("Nothing to set.")).toBeTruthy();
    await add("Stopwatch", step);

    step = await pick("Pomodoro");
    fireEvent.change(step.getByRole("spinbutton", { name: "Focus minutes" }), { target: { value: "50" } });
    fireEvent.change(step.getByRole("spinbutton", { name: "Break minutes" }), { target: { value: "10" } });
    await add("Pomodoro", step);

    step = await pick("Alarm");
    fireEvent.change(step.getByLabelText("Time"), { target: { value: "07:30" } });
    fireEvent.change(step.getByRole("textbox", { name: /Label/ }), { target: { value: "Wake up" } });
    fireEvent.click(step.getByRole("checkbox", { name: "Mon" }));
    fireEvent.click(step.getByRole("checkbox", { name: "Fri" }));
    fireEvent.click(step.getByRole("checkbox", { name: "Play a sound" }));
    await add("Alarm", step);

    const configs = view().widgets.map((w) => (w.kind === "builtin" ? [w.type, w.config] : null));
    expect(configs).toEqual([
      ["clock", { hour12: true, zone: "Asia/Tokyo", zoneLabel: "Tokyo" }],
      ["timer", { minutes: 15 }],
      ["stopwatch", {}],
      ["pomodoro", { workMinutes: 50, breakMinutes: 10 }],
      ["alarm", { time: "07:30", label: "Wake up", days: ["mon", "fri"], sound: false }],
    ]);
    expect(tileNames()).toEqual(["Clock", "Timer", "Stopwatch", "Pomodoro", "Alarm: Wake up"]);
    expect(screen.getByTestId("clock-zone").textContent).toMatch(/^Tokyo /);
    expect(screen.getByTestId("alarm-time").textContent).toBe("07:30");
  });
});

describe("tiles", () => {
  const three = () => launch({ widgets: [builtin("w_a", "clock"), builtin("w_b", "timer"), builtin("w_c", "stopwatch")], dashboards: [dashboard("d_main", "Main", ["w_a", "w_b", "w_c"])] });

  it("reorder by keyboard: Move earlier and later", async () => {
    const { view } = await three();
    await openDashboard();
    expect(tileNames()).toEqual(["Clock", "Timer", "Stopwatch"]);
    expect(screen.getByRole("button", { name: "Move Clock earlier" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Move Clock later" }));
    await waitFor(() => expect(tileNames()).toEqual(["Timer", "Clock", "Stopwatch"]));
    fireEvent.click(screen.getByRole("button", { name: "Move Stopwatch earlier" }));
    await waitFor(() => expect(tileNames()).toEqual(["Timer", "Stopwatch", "Clock"]));
    expect(view().dashboards[0]?.placements.map((p) => [p.widget_id, p.order])).toEqual([
      ["w_b", 0],
      ["w_c", 1],
      ["w_a", 2],
    ]);
  });

  it("reorder by drag: a tile dropped on another takes its place", async () => {
    await three();
    await openDashboard();
    const data = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => void data.set(k, v), getData: (k: string) => data.get(k) ?? "", effectAllowed: "all" };
    const header = screen.getByRole("region", { name: "Stopwatch" }).querySelector("header") as HTMLElement;
    fireEvent.dragStart(header, { dataTransfer });
    fireEvent.dragOver(screen.getByRole("region", { name: "Clock" }), { dataTransfer });
    fireEvent.drop(screen.getByRole("region", { name: "Clock" }), { dataTransfer });
    await waitFor(() => expect(tileNames()).toEqual(["Stopwatch", "Clock", "Timer"]));
  });

  it("resizes from the tile's ⋯, and takes it off the dashboard without losing it", async () => {
    const { view } = await three();
    await openDashboard();
    fireEvent.click(screen.getByRole("button", { name: "Timer options" }));
    expect(screen.getByRole("menuitemradio", { name: "Small" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Large" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Timer" }).getAttribute("data-size")).toBe("l"));
    expect(screen.getByRole("region", { name: "Timer" }).className).toContain("widget--l");
    await menu("Clock options", "Medium");
    await waitFor(() => expect(screen.getByRole("region", { name: "Clock" }).getAttribute("data-size")).toBe("m"));
    await menu("Stopwatch options", "Remove from this dashboard");
    await waitFor(() => expect(tileNames()).toEqual(["Clock", "Timer"]));
    expect(view().widgets.map((w) => w.id)).toContain("w_c");
  });
});

describe("Newly created", () => {
  const seed = () =>
    launch({
      widgets: [
        builtin("w_mine", "clock"),
        { id: "w_new", kind: "declarative", spec: OPEN_PRS_SPEC, created_at: iso(Date.now() - 2 * HOUR), created_by: "agent:helper" },
        { ...builtin("w_old", "timer", "agent:helper"), created_at: iso(Date.now() - 3 * 24 * HOUR) },
      ],
      dashboards: [dashboard("d_main", "Main", ["w_mine"]), dashboard("d_ops", "Ops", [])],
    });

  it("shows an agent's widget under a day old, keeps an older one under Unplaced, and counts the new one in the sidebar", async () => {
    await seed();
    const link = await screen.findByRole("button", { name: "Newly created, 1 new" });
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "Newly created" })).toBeTruthy();
    const fresh = screen.getByRole("list", { name: "Newly created widgets" });
    expect(within(fresh).getAllByTestId("unplaced-widget").map((r) => r.textContent)).toEqual([expect.stringContaining("Open pull requests")]);
    const fold = screen.getByText("Unplaced (1)").closest("details") as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    const older = within(fold).getByRole("list", { name: "Unplaced widgets" });
    expect(within(older).getAllByTestId("unplaced-widget").map((r) => r.textContent)).toEqual([expect.stringContaining("Timer")]);
  });

  it("Add to… places it on the dashboard picked", async () => {
    const { view } = await seed();
    fireEvent.click(await screen.findByRole("button", { name: "Newly created, 1 new" }));
    await screen.findByRole("heading", { level: 1, name: "Newly created" });
    await menu("Add Open pull requests to", "Ops");
    await waitFor(() => expect(view().dashboards[1]?.placements.map((p) => [p.widget_id, p.size])).toEqual([["w_new", "m"]]));
    expect(await screen.findByText("Added Open pull requests to Ops")).toBeTruthy();
    expect(await screen.findByText("Nothing new. Widgets your agents make wait here until you place them.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Newly created" })).toBeTruthy();
  });

  it("Discard asks first, then takes it out of the store", async () => {
    const { view } = await seed();
    fireEvent.click(await screen.findByRole("button", { name: "Newly created, 1 new" }));
    await screen.findByRole("heading", { level: 1, name: "Newly created" });
    await menu("Timer actions", "Discard…");
    fireEvent.click(within(dialog("Discard Timer?")).getByRole("button", { name: "Cancel" }));
    expect(view().widgets.map((w) => w.id)).toContain("w_old");
    await menu("Timer actions", "Discard…");
    fireEvent.click(within(dialog("Discard Timer?")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(view().widgets.map((w) => w.id)).toEqual(["w_mine", "w_new"]));
  });
});

describe("an agent's request to delete", () => {
  it("shows on its dashboard as it arrives; Keep keeps, and only Delete here deletes", async () => {
    const { dashboards, view } = await launch({ widgets: [builtin("w_clock", "clock")], dashboards: [dashboard("d_main", "Main", ["w_clock"]), dashboard("d_ops", "Ops", [])] });
    await openDashboard("Main");
    act(() => {
      dashboards.applyAs({ op: "request_delete", action: "delete_widget", target: "w_clock" }, "agent:tidy-up");
    });
    const waiting = await screen.findByRole("list", { name: "Waiting for you" });
    expect(within(waiting).getByRole("listitem").textContent).toMatch(/^tidy-up asks to delete Clock/);
    fireEvent.click(within(waiting).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Waiting for you" })).toBeNull());
    expect(view().widgets).toHaveLength(1);
    expect(view().pending).toEqual([]);

    act(() => {
      dashboards.applyAs({ op: "request_delete", action: "delete_dashboard", target: "d_ops" }, "agent:tidy-up");
    });
    // It waits on its own dashboard, not this one, with a quiet dot on it in the sidebar; asking deleted nothing.
    expect(screen.queryByRole("list", { name: "Waiting for you" })).toBeNull();
    expect(view().dashboards).toHaveLength(2);
    const ops = within(sidebarList()).getByRole("button", { name: "Ops, a request waits for you" });
    expect(within(ops).getByTestId("dashboard-waiting")).toBeTruthy();
    expect(within(within(sidebarList()).getByRole("button", { name: "Main" })).queryByTestId("dashboard-waiting")).toBeNull();
    fireEvent.click(ops);
    await screen.findByRole("heading", { level: 1, name: "Ops" });
    const request = within(await screen.findByRole("list", { name: "Waiting for you" })).getByRole("listitem");
    expect(request.textContent).toMatch(/^tidy-up asks to delete Ops/);
    fireEvent.click(within(request).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Main" })).toBeTruthy();
    expect(view().dashboards.map((d) => d.name)).toEqual(["Main"]);
  });

  it("a request about a widget no dashboard shows waits in Newly created", async () => {
    const { dashboards, view } = await launch({ widgets: [{ ...builtin("w_old", "timer", "agent:helper"), created_at: iso(Date.now() - 3 * 24 * HOUR) }] });
    act(() => {
      dashboards.applyAs({ op: "request_delete", action: "delete_widget", target: "w_old" }, "agent:helper");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Newly created" }));
    const request = within(await screen.findByRole("list", { name: "Waiting for you" })).getByRole("listitem");
    expect(request.textContent).toMatch(/^helper asks to delete Timer/);
    fireEvent.click(within(request).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(view().widgets).toEqual([]));
  });
});

describe("a pushed widget", () => {
  const pushedSpec = (title: string) => {
    const { refresh: _refresh, ...rest } = structuredClone(OPEN_PRS_SPEC);
    return { ...rest, title, source: { kind: "pushed" as const } };
  };
  const maker = "agent:prj_preview_app.coder-1" as const;

  it("shows its empty state until its agent pushes, then the data, who it's from, and when behind the reveal", async () => {
    const { dashboards } = await launch();
    await openDashboard("Main");
    act(() => {
      dashboards.applyAs({ op: "add_widget", dashboard_id: "d_main", widget: { kind: "declarative", spec: pushedSpec("Builds") } }, maker);
    });
    const tile = await screen.findByRole("region", { name: "Builds" });
    const body = within(tile).getByTestId("declarative-widget");
    expect(body.getAttribute("data-source")).toBe("pushed");
    // The fleet lists prj_preview_app as amber-otter: the label, then the codename.
    expect(within(tile).getByTestId("decl-meta").textContent).toMatch(/^From coder-1 \(amber-otter\)/);
    expect(within(tile).getByTestId("decl-updated").textContent).toBe("nothing pushed yet");
    expect(within(tile).getByText(OPEN_PRS_SPEC.empty)).toBeTruthy();
    // No refresh of its own: its ⋯ has the spec's link, and no Refresh now.
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Builds" }));
    await waitFor(() => expect(document.querySelector("[role^='menuitem']")).not.toBeNull());
    expect([...document.querySelectorAll("[role^='menuitem']")].map((el) => el.textContent?.trim())).toEqual(["Open github.com"]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    const id = dashboards.view().widgets[0]?.id as string;
    act(() => {
      dashboards.applyAs({ op: "push_data", id, data: { items: [{ title: "Fix the flaky test", url: "https://github.com/o/r/pull/1", repo: "o/r", number: 1 }] } }, maker);
    });
    await waitFor(() => expect(within(tile).getByTestId("decl-updated").textContent).toBe("updated just now"));
    expect(within(tile).getByTestId("decl-updated").classList.contains("reveal")).toBe(true);
    expect(within(tile).getByText("Fix the flaky test")).toBeTruthy();
    expect(within(tile).queryByText(OPEN_PRS_SPEC.empty)).toBeNull();
  });

  it("names the agent by its label and project in a request, too", async () => {
    const { dashboards } = await launch({ widgets: [builtin("w_clock", "clock")], dashboards: [dashboard("d_main", "Main", ["w_clock"])] });
    await openDashboard("Main");
    act(() => {
      dashboards.applyAs({ op: "request_delete", action: "delete_widget", target: "w_clock" }, maker);
    });
    const waiting = await screen.findByRole("list", { name: "Waiting for you" });
    expect(within(waiting).getByRole("listitem").textContent).toMatch(/^coder-1 \(amber-otter\) asks to delete Clock/);
  });
});

/**
 * The store as the app's Rust core sends it, with its notice (a file it can't read, or one that
 * went): a notice change writes nothing, but raises the view's rev (store.rs `set_notice`).
 * `say(…, false)` is a core that kept the rev.
 */
class NoticeDashboards extends MemoryDashboards {
  private notice: string | null = null;
  private changes = 0;
  private readonly heard = new Set<(view: DashboardsView) => void>();
  override view(): DashboardsView {
    const view = super.view();
    return { ...view, rev: view.rev + this.changes, notice: this.notice };
  }
  override subscribe(listener: (view: DashboardsView) => void): () => void {
    this.heard.add(listener);
    const off = super.subscribe(listener);
    return () => {
      this.heard.delete(listener);
      off();
    };
  }
  override applyAs(op: DashboardOp, actor: Actor): ApplyResult {
    if (op.op !== "ack_notice") return super.applyAs(op, actor);
    this.say(null);
    return { view: this.view() };
  }
  say(notice: string | null, raise = true): void {
    if (notice === this.notice) return;
    this.notice = notice;
    if (raise) this.changes += 1;
    const view = this.view();
    for (const listener of this.heard) listener(view);
  }
}

describe("the store's notice", () => {
  const unreadable = "Your dashboards file was changed in a way this rlx can't read, so it won't write over it. Restart rlx to set it aside.";
  const vanished = "Your dashboards file was moved or deleted outside rlx. rlx still shows what it had, and your next change saves it again.";

  it("shows and goes as soon as the core says, with no other change", async () => {
    const dashboards = new NoticeDashboards({ seed: { migrated: true, widgets: [], dashboards: [dashboard("d_main", "Main", [])] } });
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false, dashboards })} />);
    await openDashboard("Main");
    act(() => dashboards.say(unreadable));
    expect(await screen.findByText(unreadable)).toBeTruthy();
    // The bad file is moved away: the notice goes, and nothing else changed.
    act(() => dashboards.say(null));
    await waitFor(() => expect(screen.queryByText(unreadable)).toBeNull());
    // Removed outside rlx: it says so at once.
    act(() => dashboards.say(vanished));
    expect(await screen.findByText(vanished)).toBeTruthy();
    // A view whose rev didn't rise is taken as stale, which is why a notice change raises it.
    act(() => dashboards.say(null, false));
    expect(screen.getByText(vanished)).toBeTruthy();
    act(() => dashboards.say(vanished, false));
    fireEvent.click(within(screen.getByText(vanished).closest(".dash-note") as HTMLElement).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByText(vanished)).toBeNull());
  });
});

describe("Settings › Agents", () => {
  it("shows the one command that lets fleet agents use dashboards, with the app's own executable, to copy", async () => {
    await launch();
    await openDashboard("Main");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    const section = await screen.findByRole("region", { name: "Agents" });
    const command = await within(section).findByTestId("mcp-command");
    expect(command.textContent).toBe("claude mcp add --scope user rlx-dashboards -- '/Applications/rlx.app/Contents/MacOS/rlxapp' mcp");
    expect(within(section).getByRole("button", { name: "Copy the command" })).toBeTruthy();
    expect(section.textContent).toContain("a delete always waits for you to confirm");
    // Secondary: folded.
    const fold = within(section).getByText("More than one Claude account").closest("details");
    expect(fold?.open).toBe(false);
    expect(fold?.textContent).toContain("CLAUDE_CONFIG_DIR");
  });

  it.each([
    ["macos", "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/rlx.app/Contents/MacOS/rlxapp", "Move rlx to Applications and open it from there to get the command.", "disk image"],
    ["linux", "/tmp/.mount_rlxAbC/usr/bin/rlxapp", "Open rlx from its AppImage file to get the command.", "AppImage's mount"],
  ])("on %s, shows no command while the app says it runs from a place that goes when it quits, and says what to do", async (os, exe, todo, why) => {
    const appInfo = async () => ({ ...(await browserPlatform.appInfo()), os, exe, exeTemporary: true });
    await launch({}, { ...browserPlatform, appInfo });
    await openDashboard("Main");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    const section = await screen.findByRole("region", { name: "Agents" });
    expect((await within(section).findByTestId("mcp-temporary")).textContent).toBe(todo);
    expect(within(section).queryByTestId("mcp-command")).toBeNull();
    // The why is secondary: folded.
    const fold = within(section).getByText("Why").closest("details");
    expect(fold?.open).toBe(false);
    expect(fold?.textContent).toContain(why);
    expect(within(section).queryByText("More than one Claude account")).toBeNull();
    // With nothing to run, nothing says to run it.
    expect(section.textContent).not.toContain("Run this once in a terminal");
  });

  it("on a writable external drive, the app says it stays, and the command shows", async () => {
    const exe = "/Volumes/Work/Apps/rlx.app/Contents/MacOS/rlxapp";
    const appInfo = async () => ({ ...(await browserPlatform.appInfo()), os: "macos", exe, exeTemporary: false });
    await launch({}, { ...browserPlatform, appInfo });
    await openDashboard("Main");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    const section = await screen.findByRole("region", { name: "Agents" });
    expect((await within(section).findByTestId("mcp-command")).textContent).toBe(`claude mcp add --scope user rlx-dashboards -- '${exe}' mcp`);
    expect(within(section).queryByTestId("mcp-temporary")).toBeNull();
  });
});

