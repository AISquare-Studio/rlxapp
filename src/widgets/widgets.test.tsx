import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { defaultConfig } from "../core/dashboards/catalog.ts";
import { MemoryDashboards } from "../core/fake/dashboards.ts";
import type { ApplyResult, Dashboard, DashboardOp, StoredWidget } from "../core/dashboards/types.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { disposeFakeServices, fakeServices } from "../test/fakeServices.ts";
import { ticker } from "./ticker.ts";

/**
 * The built-in time tiles on a dashboard, on a fake clock: what they show, that their state is
 * the store's (so it survives leaving the dashboard, a hidden window and a restart), and that
 * the core rings a timer's end, a pomodoro's phase and an alarm.
 */

const settings = { ...DEFAULT_SETTINGS, widgets: [] };
const AT = "2026-12-01T09:00:00.000Z";

function builtin(id: string, type: string, config: Record<string, unknown> = {}, state?: unknown): StoredWidget {
  return { id, kind: "builtin", type, config: { ...defaultConfig(type), ...config }, ...(state === undefined ? {} : { state }), created_at: AT, created_by: "user" };
}

function dashboard(id: string, name: string, widgets: StoredWidget[]): Dashboard {
  return { id, name, created_at: AT, updated_at: AT, placements: widgets.map((w, order) => ({ widget_id: w.id, order, size: "s" })) };
}

/** A storage that outlives one store, as the file outlives the app. */
function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const items = new Map<string, string>();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) };
}

/**
 * Writes as the app's store takes them: one at a time, each landing a while after it was asked
 * for, its change event first, then its result.
 */
class SerialDashboards extends MemoryDashboards {
  private queue: Promise<unknown> = Promise.resolve();
  /** The state writes asked for, by widget. */
  readonly stateWrites = new Map<string, number>();
  override apply(op: DashboardOp): Promise<ApplyResult> {
    if (op.op === "set_widget_state") this.stateWrites.set(op.id, (this.stateWrites.get(op.id) ?? 0) + 1);
    const result = this.queue.then(() => new Promise((landed) => setTimeout(landed, 15))).then(() => super.apply(op));
    this.queue = result.catch(() => {});
    return result;
  }
}

/** Main shows `main`; Other shows `other`. */
function store(main: StoredWidget[], other: StoredWidget[] = [], storage: Pick<Storage, "getItem" | "setItem"> | null = null, Backend = MemoryDashboards) {
  return new Backend({
    storage,
    seed: { migrated: true, widgets: [...main, ...other], dashboards: [dashboard("d_main", "Main", main), dashboard("d_other", "Other", other)] },
  });
}

async function launch(dashboards: MemoryDashboards, chime?: () => void) {
  const services = fakeServices({ settings, stepMs: 20, seed: false, dashboards, ...(chime ? { chime } : {}) });
  const view = render(<App platform={browserPlatform} {...services} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  return { services, view };
}

/** Counts the notices the core raised, by title: the page keeps only the latest three that pass. */
function raised({ core }: Awaited<ReturnType<typeof launch>>["services"]) {
  const seen = new Map<string, string>();
  core.subscribe(() => {
    for (const notice of core.snapshot().notices) seen.set(notice.id, notice.title);
  });
  return (title: string) => [...seen.values()].filter((t) => t === title).length;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A long while, as a sleeping machine passes it: the clock jumps, then a minute runs. */
async function later(ms: number) {
  vi.setSystemTime(Date.now() + ms - 60_000);
  await advance(60_000);
}

/** The sidebar's dashboard (find* polls on timers, which are fake here). */
async function openDashboard(name = "Main") {
  const list = within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("list", { name: "Dashboards" });
  fireEvent.click(within(list).getByRole("button", { name }));
  await advance(0);
  screen.getByRole("heading", { level: 1, name });
}
const press = async (name: string, scope: HTMLElement = document.body) => {
  fireEvent.click(within(scope).getByRole("button", { name }));
  await advance(0);
};
const tile = (name: string) => screen.getByRole("region", { name });
const text = (id: string) => screen.getByTestId(id).textContent;

let hidden = false;
function setHidden(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 8, 8, 41, 7));
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});
afterEach(() => {
  cleanup();
  disposeFakeServices();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "hidden");
});

describe("the clock", () => {
  it("shows hours and minutes, so an idle dashboard repaints once a minute, not every second", async () => {
    // A seconds display kept WebKit's GPU process at ~139 MB on an idle Home; minutes let it drop to ~16 MB.
    await launch(store([builtin("w_clock", "clock")]));
    await openDashboard();
    const time = () => text("clock-time") ?? "";
    expect(time()).not.toMatch(/:\d{2}:\d{2}/);
    expect(time()).toMatch(/41/);
    const before = time();
    await advance(20_000);
    expect(time()).toBe(before);
    expect(ticker.pending()).toBe(1);
    await advance(40_000);
    expect(time()).toMatch(/42/);
  });

  it("shows 12-hour time and a second zone by its label, and says so when the zone is unknown", async () => {
    await launch(
      store([
        builtin("w_a", "clock", { hour12: true, zone: "Asia/Tokyo", zoneLabel: "Tokyo office" }),
        builtin("w_b", "clock", { zone: "Nowhere/Atlantis" }),
      ]),
    );
    await openDashboard();
    const [first, second] = screen.getAllByTestId("clock-time");
    expect(first?.textContent).toMatch(/[ap]\.?\s?m\.?/i);
    expect(second?.textContent).not.toMatch(/[ap]\.?\s?m\.?/i);
    const zones = screen.getAllByTestId("clock-zone").map((z) => z.textContent);
    expect(zones[0]).toMatch(/^Tokyo office \d/);
    expect(zones[1]).toBe("Atlantis: unknown time zone");
  });
});

describe("the timer", () => {
  it("counts down from its minutes, pauses, resets, and takes new minutes only while stopped", async () => {
    const dashboards = store([builtin("w_timer", "timer", { minutes: 5 })]);
    await launch(dashboards);
    await openDashboard();
    await press("Start", tile("Timer"));
    await advance(2000);
    expect(text("timer-display")).toBe("04:58");
    expect(within(tile("Timer")).getByRole("spinbutton", { name: "Minutes" })).toHaveProperty("disabled", true);
    await press("Pause", tile("Timer"));
    await advance(5000);
    expect(text("timer-display")).toBe("04:58");
    expect(ticker.pending()).toBe(0);
    await press("Reset", tile("Timer"));
    expect(text("timer-display")).toBe("05:00");
    fireEvent.change(within(tile("Timer")).getByRole("spinbutton", { name: "Minutes" }), { target: { value: "12" } });
    await advance(0);
    expect(text("timer-display")).toBe("12:00");
    expect((await dashboards.read()).widgets[0]).toMatchObject({ config: { minutes: 12 } });
  });
});

describe("the stopwatch", () => {
  it("counts up, holds while paused, carries on, and resets", async () => {
    await launch(store([builtin("w_sw", "stopwatch")]));
    await openDashboard();
    await press("Start", tile("Stopwatch"));
    await advance(3000);
    expect(text("stopwatch-display")).toBe("0:03");
    await press("Pause", tile("Stopwatch"));
    await advance(10_000);
    expect(text("stopwatch-display")).toBe("0:03");
    await press("Start", tile("Stopwatch"));
    await advance(62_000);
    expect(text("stopwatch-display")).toBe("1:05");
    await press("Reset", tile("Stopwatch"));
    expect(text("stopwatch-display")).toBe("0:00");
  });
});

describe("the pomodoro", () => {
  it("runs focus: start counts down, pause holds, reset returns to the work minutes", async () => {
    await launch(store([builtin("w_pomo", "pomodoro", { workMinutes: 25, breakMinutes: 5 })]));
    await openDashboard();
    expect(text("pomodoro-display")).toBe("25:00");
    await press("Start", tile("Pomodoro"));
    await advance(3000);
    expect(text("pomodoro-display")).toBe("24:57");
    await press("Pause", tile("Pomodoro"));
    await advance(5000);
    expect(text("pomodoro-display")).toBe("24:57");
    await press("Reset", tile("Pomodoro"));
    expect(text("pomodoro-display")).toBe("25:00");
  });

  it("moves from focus to its break when a session ends, counts it, says so, then says when the break is over", async () => {
    await launch(store([builtin("w_pomo", "pomodoro", { workMinutes: 20, breakMinutes: 4 })]));
    await openDashboard();
    await press("Start", tile("Pomodoro"));
    await advance(20 * 60_000);
    expect(within(tile("Pomodoro")).getByText("Break")).toBeTruthy();
    expect(within(tile("Pomodoro")).getByText("Sessions done: 1")).toBeTruthy();
    expect(screen.getByRole("alert", { name: "Notification: Focus session done" }).textContent).toContain("Take a 4-minute break.");
    expect(text("pomodoro-display")).toBe("04:00");
    await advance(4 * 60_000);
    expect(screen.getByRole("alert", { name: "Notification: Break over" })).toBeTruthy();
    expect(within(tile("Pomodoro")).getByText("Focus")).toBeTruthy();
    expect(text("pomodoro-display")).toBe("20:00");
  });
});

describe("running time survives", () => {
  it("a dashboard switch: the timer, stopwatch and pomodoro read right on return, and only the shown dashboard ticks", async () => {
    await launch(store([builtin("w_timer", "timer", { minutes: 10 }), builtin("w_sw", "stopwatch"), builtin("w_pomo", "pomodoro")], [builtin("w_clock", "clock")]));
    await openDashboard();
    await press("Start", tile("Timer"));
    await press("Start", tile("Stopwatch"));
    await press("Start", tile("Pomodoro"));
    // Three second-tiles, one timeout.
    expect(ticker.pending()).toBe(1);
    await openDashboard("Other");
    expect(screen.queryByTestId("timer-display")).toBeNull();
    await advance(90_000);
    await openDashboard("Main");
    expect(text("timer-display")).toBe("08:30");
    expect(text("stopwatch-display")).toBe("1:30");
    expect(text("pomodoro-display")).toBe("23:30");
    // Off every dashboard, nothing ticks.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await advance(0);
    expect(ticker.pending()).toBe(0);
  });

  it("a hidden window: nothing ticks while hidden, the core still rings, and it reads right at once on showing", async () => {
    await launch(store([builtin("w_timer", "timer", { minutes: 1 }), builtin("w_sw", "stopwatch")]));
    await openDashboard();
    await press("Start", tile("Timer"));
    await press("Start", tile("Stopwatch"));
    setHidden(true);
    expect(ticker.pending()).toBe(0);
    await advance(75_000);
    expect(ticker.pending()).toBe(0);
    expect(screen.getByRole("alert", { name: "Notification: Timer finished" })).toBeTruthy();
    setHidden(false);
    await advance(0);
    expect(text("timer-display")).toBe("00:00");
    expect(text("stopwatch-display")).toBe("1:15");
    expect(ticker.pending()).toBe(1);
  });

  it("a restart: what ran while the app was closed reads right, and a timer that ended meanwhile says so", async () => {
    const storage = memoryStorage();
    const first = await launch(store([builtin("w_timer", "timer", { minutes: 5 }), builtin("w_sw", "stopwatch"), builtin("w_pomo", "pomodoro", { workMinutes: 25, breakMinutes: 5 })], [], storage));
    await openDashboard();
    await press("Start", tile("Timer"));
    await press("Start", tile("Stopwatch"));
    await press("Start", tile("Pomodoro"));
    await advance(60_000);
    // Quit: the window and its core go; the store's file stays.
    first.view.unmount();
    disposeFakeServices();
    vi.setSystemTime(Date.now() + 26 * 60_000 + 30_000);
    await launch(new MemoryDashboards({ storage }));
    await openDashboard();
    expect(screen.getByRole("alert", { name: "Notification: Timer finished" })).toBeTruthy();
    expect(text("timer-display")).toBe("00:00");
    expect(text("stopwatch-display")).toBe("27:30");
    // 27.5 minutes in: 25 of focus, then 2.5 of the 5-minute break.
    expect(within(tile("Pomodoro")).getByText("Break")).toBeTruthy();
    expect(text("pomodoro-display")).toBe("02:30");
    expect(within(tile("Pomodoro")).getByText("Sessions done: 1")).toBeTruthy();
  });

  it("a restart across focus and break: it catches up, counts the session once, and waits for the next start", async () => {
    const storage = memoryStorage();
    const first = await launch(store([builtin("w_pomo", "pomodoro", { workMinutes: 10, breakMinutes: 5 })], [], storage));
    await openDashboard();
    await press("Start", tile("Pomodoro"));
    first.view.unmount();
    disposeFakeServices();
    // 10 of focus and 5 of break went by while closed, and then some.
    vi.setSystemTime(Date.now() + 27 * 60_000);
    await launch(new MemoryDashboards({ storage }));
    await openDashboard();
    expect(within(tile("Pomodoro")).getByText("Sessions done: 1")).toBeTruthy();
    expect(within(tile("Pomodoro")).getByText("Focus")).toBeTruthy();
    expect(text("pomodoro-display")).toBe("10:00");
    expect(screen.getByRole("alert", { name: "Notification: Break over" })).toBeTruthy();
    expect(within(tile("Pomodoro")).getByRole("button", { name: "Start" })).toBeTruthy();
  });
});

describe("the alarm", () => {
  it("rings once at its time, with its sound once, and stays until dismissed", async () => {
    const chime = vi.fn<() => void>();
    const dashboards = store([builtin("w_alarm", "alarm", { time: "09:00", label: "Stand-up" })]);
    await launch(dashboards, chime);
    await openDashboard();
    expect(text("alarm-time")).toBe("09:00");
    // 08:41:07 now: nothing yet.
    await advance(18 * 60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(60_000);
    const alert = screen.getByRole("alert", { name: "Notification: Stand-up" });
    expect(alert.textContent).toContain("It's 09:00.");
    // On a dashboard it takes room at the page's top, so it covers none of the page's buttons.
    expect(screen.getByRole("main").contains(alert)).toBe(true);
    expect(chime).toHaveBeenCalledTimes(1);
    // An hour on, it still shows, and it hasn't rung again.
    await later(60 * 60_000);
    expect(screen.getAllByRole("alert", { name: "Notification: Stand-up" })).toHaveLength(1);
    expect(chime).toHaveBeenCalledTimes(1);
    await press("Dismiss", screen.getByRole("alert", { name: "Notification: Stand-up" }));
    expect(screen.queryByRole("alert", { name: "Notification: Stand-up" })).toBeNull();
    // Every day (no days picked): tomorrow at nine, once more.
    await later(22 * 60 * 60_000 + 58 * 60_000);
    expect(screen.queryByRole("alert", { name: "Notification: Stand-up" })).toBeNull();
    await advance(2 * 60_000);
    expect(screen.getAllByRole("alert", { name: "Notification: Stand-up" })).toHaveLength(1);
    expect(chime).toHaveBeenCalledTimes(2);
  });

  it("stays when later notices come, and doesn't ring again on a restart", async () => {
    // 08:41:07: the alarm is at 08:42.
    const storage = memoryStorage();
    const first = await launch(store([builtin("w_alarm", "alarm", { time: "08:42", sound: false }), builtin("w_timer", "timer", { minutes: 1 })], [], storage));
    await openDashboard();
    await advance(60_000);
    expect(screen.getByRole("alert", { name: "Notification: Alarm" })).toBeTruthy();
    for (let i = 0; i < 4; i += 1) {
      await press("Start", tile("Timer"));
      await advance(60_000);
      await press("Reset", tile("Timer"));
    }
    expect(screen.getAllByRole("alert", { name: "Notification: Timer finished" })).toHaveLength(3);
    expect(screen.getByRole("alert", { name: "Notification: Alarm" })).toBeTruthy();
    first.view.unmount();
    disposeFakeServices();
    // Back two minutes later, inside the grace: it rang for this time already.
    await launch(new MemoryDashboards({ storage }));
    await advance(60_000);
    expect(screen.queryByRole("alert", { name: "Notification: Alarm" })).toBeNull();
  });

  it("rings once for its time, though the clock is set back before it and the app starts again", async () => {
    // 08:41:07: the alarm is at 08:42.
    const chime = vi.fn<() => void>();
    const storage = memoryStorage();
    const first = await launch(store([builtin("w_alarm", "alarm", { time: "08:42" })], [], storage), chime);
    await openDashboard();
    await advance(60_000);
    expect(screen.getByRole("alert", { name: "Notification: Alarm" })).toBeTruthy();
    expect(chime).toHaveBeenCalledTimes(1);
    first.view.unmount();
    disposeFakeServices();
    // The clock goes back to 08:40:30 and the app starts again: the store says 08:42 has rung.
    vi.setSystemTime(new Date(2026, 11, 8, 8, 40, 30));
    await launch(new MemoryDashboards({ storage }), chime);
    await advance(3 * 60_000);
    expect(screen.queryByRole("alert", { name: "Notification: Alarm" })).toBeNull();
    expect(chime).toHaveBeenCalledTimes(1);
  });

  it("never rings for a time already past when made, nor while off, nor on a day not picked", async () => {
    // 08:41 on a Tuesday.
    const dashboards = store([
      builtin("w_past", "alarm", { time: "08:35", label: "Past" }),
      builtin("w_off", "alarm", { time: "08:45", label: "Off" }, { on: false, lastFiredAt: null }),
      builtin("w_wed", "alarm", { time: "08:50", label: "Wednesdays", days: ["wed"] }),
    ]);
    await launch(dashboards);
    await openDashboard();
    await later(60 * 60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    // Turned on after its time: it waits for tomorrow.
    fireEvent.click(within(screen.getByRole("region", { name: "Alarm: Off" })).getByRole("checkbox"));
    await advance(0);
    await later(60 * 60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    // Wednesday, 08:31: then the 08:35, the 08:45 and the Wednesday 08:50 ring.
    await later(21 * 60 * 60_000 + 50 * 60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(20 * 60_000);
    expect(screen.getByRole("alert", { name: "Notification: Wednesdays" })).toBeTruthy();
    expect(screen.getByRole("alert", { name: "Notification: Past" })).toBeTruthy();
    expect(screen.getByRole("alert", { name: "Notification: Off" })).toBeTruthy();
  });

  it("an agent's edit keeps an alarm off, and a new time just past waits for tomorrow; a running timer runs on", async () => {
    // 08:41:07.
    const dashboards = store([
      builtin("w_on", "alarm", { time: "10:00", label: "Moved" }),
      builtin("w_off", "alarm", { time: "08:50", label: "Off" }, { on: false, lastFiredAt: null }),
      builtin("w_timer", "timer", { minutes: 5 }),
    ]);
    await launch(dashboards);
    await openDashboard();
    await press("Start", tile("Timer"));
    await advance(60_000);
    act(() => {
      dashboards.applyAs({ op: "update_widget", id: "w_on", config: { time: "08:40", label: "Moved" } }, "agent:helper");
      dashboards.applyAs({ op: "update_widget", id: "w_off", config: { time: "08:55", label: "Off" } }, "agent:helper");
      dashboards.applyAs({ op: "update_widget", id: "w_timer", config: { minutes: 9 } }, "agent:helper");
    });
    await advance(0);
    // The timer kept running to its old end.
    expect(text("timer-display")).toBe("04:00");
    expect(within(tile("Alarm: Off")).getByRole("checkbox")).toHaveProperty("checked", false);
    // 08:40 had just gone when it was set: no ring now; the 08:55 one is off.
    await advance(20 * 60_000);
    expect(screen.queryByRole("alert", { name: /Notification: (Moved|Off)/ })).toBeNull();
    // Tomorrow at 08:40 it rings: 09:02:07 now, to 08:39:07, then two minutes on.
    await later(23 * 60 * 60_000 + 37 * 60_000);
    expect(screen.queryByRole("alert", { name: "Notification: Moved" })).toBeNull();
    await advance(2 * 60_000);
    expect(screen.getByRole("alert", { name: "Notification: Moved" })).toBeTruthy();
    expect(screen.queryByRole("alert", { name: "Notification: Off" })).toBeNull();
  });
});

describe("with the app's store, which takes writes one at a time", () => {
  it("two alarms in the same minute, two new ones with them, and two timers and two pomodoros ending then: each rings or ends once", async () => {
    // 08:41:07; everything is due at 08:43.
    const at = new Date(2026, 11, 8, 8, 43).getTime();
    const chime = vi.fn<() => void>();
    const running = { endsAt: at, remainingSec: 300 };
    const focusing = { phase: "focus", endsAt: at, remainingSec: 25 * 60, done: 0 };
    const dashboards = store(
      [
        builtin("w_tea", "alarm", { time: "08:43", label: "Tea" }, { on: true, lastFiredAt: null }),
        builtin("w_call", "alarm", { time: "08:43", label: "Call" }),
        builtin("w_walk", "alarm", { time: "08:43", label: "Walk" }),
        builtin("w_t1", "timer", { minutes: 5 }, running),
        builtin("w_t2", "timer", { minutes: 5 }, running),
        builtin("w_p1", "pomodoro", {}, focusing),
        builtin("w_p2", "pomodoro", {}, focusing),
      ],
      [],
      null,
      SerialDashboards,
    );
    const { services } = await launch(dashboards, chime);
    const count = raised(services);
    await openDashboard();
    await advance(60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(60_000);
    for (const name of ["Tea", "Call", "Walk"]) expect(screen.getAllByRole("alert", { name: `Notification: ${name}` })).toHaveLength(1);
    expect(count("Timer finished")).toBe(2);
    expect(count("Focus session done")).toBe(2);
    expect(chime).toHaveBeenCalledTimes(3);
    // Every write has landed: nothing rings again. The breaks end at 08:48, once each.
    await advance(5 * 60_000);
    for (const name of ["Tea", "Call", "Walk"]) expect(screen.getAllByRole("alert", { name: `Notification: ${name}` })).toHaveLength(1);
    expect([count("Timer finished"), count("Focus session done"), count("Break over")]).toEqual([2, 2, 2]);
    expect(chime).toHaveBeenCalledTimes(3);
    expect(screen.getAllByTestId("timer-display").map((el) => el.textContent)).toEqual(["00:00", "00:00"]);
    // One write each to ring or end (a pomodoro's focus, then its break), and one to arm each new
    // alarm: none armed twice while the other's arming write was out.
    expect(Object.fromEntries((dashboards as SerialDashboards).stateWrites)).toEqual({ w_tea: 1, w_call: 2, w_walk: 2, w_t1: 1, w_t2: 1, w_p1: 2, w_p2: 2 });
  });

  it("two alarms an agent moves to a time just past both wait for tomorrow", async () => {
    // 08:41:07.
    const chime = vi.fn<() => void>();
    const dashboards = store(
      [
        builtin("w_a", "alarm", { time: "10:00", label: "First" }, { on: true, lastFiredAt: null }),
        builtin("w_b", "alarm", { time: "10:00", label: "Second" }, { on: true, lastFiredAt: null }),
      ],
      [],
      null,
      SerialDashboards,
    );
    await launch(dashboards, chime);
    await openDashboard();
    act(() => {
      dashboards.applyAs({ op: "update_widget", id: "w_a", config: { time: "08:40", label: "First" } }, "agent:helper");
      dashboards.applyAs({ op: "update_widget", id: "w_b", config: { time: "08:40", label: "Second" } }, "agent:helper");
    });
    await advance(20 * 60_000);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(chime).not.toHaveBeenCalled();
    // Tomorrow at 08:40 both ring, once each.
    await later(23 * 60 * 60_000 + 37 * 60_000);
    await advance(2 * 60_000);
    expect(screen.getAllByRole("alert", { name: "Notification: First" })).toHaveLength(1);
    expect(screen.getAllByRole("alert", { name: "Notification: Second" })).toHaveLength(1);
    expect(chime).toHaveBeenCalledTimes(2);
  });
});
