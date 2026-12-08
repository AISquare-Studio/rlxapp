import { expect, test, type Page } from "@playwright/test";
import { OPEN_PRS_SPEC } from "../../src/core/widgetExamples.ts";
import { dashboardList, noOverflow, openShell, toTree, tree, watchErrors } from "./helpers.ts";

// Dashboards in the browser preview (its store: src/core/fake/dashboards.ts, the same rules as
// the app's Rust store): make, rename, clone both ways and delete one; add each built-in from the
// catalog with its settings; search it; reorder tiles by keyboard and by drag and resize them;
// Newly created with Add to… and Discard; an agent's request to delete, done only by Delete.
// Nothing overflows on any dashboards screen at 960 and 480 px, dark and light, and five notices
// at once take at most half the page and cover none of a request's buttons. With GALLERY=1
// it also writes the PR's shots to docs/gallery/.

const gallery = !!process.env.GALLERY;
const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A store with every built-in on Main, an empty Ops an agent asks to delete, and two unplaced agent widgets: one new, one older. */
function seed() {
  const now = Date.now();
  const at = iso(now - 3 * 24 * HOUR);
  const builtin = (id: string, type: string, config: Record<string, unknown>) => ({ id, kind: "builtin", type, config, created_at: at, created_by: "user" });
  const widgets = [
    builtin("w_clock2345ab", "clock", { hour12: false, zone: "Asia/Tokyo", zoneLabel: "Tokyo" }),
    builtin("w_timer2345ab", "timer", { minutes: 25 }),
    builtin("w_watch2345ab", "stopwatch", {}),
    builtin("w_pomod2345ab", "pomodoro", { workMinutes: 25, breakMinutes: 5 }),
    builtin("w_alarm2345ab", "alarm", { time: "07:30", label: "Stand-up", days: ["mon", "tue", "wed", "thu", "fri"], sound: true }),
  ];
  return {
    version: 1,
    migrated: true,
    widgets: [
      ...widgets,
      { id: "w_newpr2345ab", kind: "declarative", spec: OPEN_PRS_SPEC, created_at: iso(now - 2 * HOUR), created_by: "agent:helper" },
      { ...builtin("w_oldtm2345ab", "timer", { minutes: 10 }), created_by: "agent:helper" },
    ],
    dashboards: [
      { id: "d_main234567a", name: "Main", created_at: at, updated_at: at, placements: widgets.map((w, order) => ({ widget_id: w.id, order, size: w.type === "clock" ? "m" : "s" })) },
      { id: "d_ops2345674a", name: "Ops", created_at: at, updated_at: at, placements: [] },
    ],
    pending: [{ id: "p_ask2345674a", action: "delete_dashboard", target: "d_ops2345674a", requested_by: "agent:tidy-up", requested_at: iso(now - 10 * 60_000) }],
  };
}

/** A sidebar entry by its name, whatever follows it (", a request waits for you", ", 1 new"). */
const named = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(,.*)?$`);

async function go(page: Page, name: string, narrow = false) {
  // The app has drawn its first screen (the fleet) before we look for the tree.
  await page.getByRole("banner").waitFor();
  await toTree(page, narrow);
  await dashboardList(page).getByRole("button", { name: named(name) }).click();
}

const dialog = (page: Page, name: string) => page.getByRole("dialog", { name });
const tiles = (page: Page) => page.locator(".dash-grid .widget").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [960, 640],
    [480, 640],
  ] as const) {
    const narrow = width < 720;
    test(`every dashboards screen in ${theme} at ${width}x${height}: nothing overflows`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const errors = watchErrors(page);
      await openShell(page, { theme, dashboards: seed() });
      await expect(tree(page)).toBeVisible();
      const label = theme === "dark" ? "rlx" : "rlx-light";
      const shot = async (name: string) => {
        if (!gallery) return;
        await page.waitForTimeout(400);
        await page.screenshot({ path: `docs/gallery/${label}-${name}-${width}.png` });
      };

      await go(page, "Main", narrow);
      await expect(page.getByRole("heading", { level: 1, name: "Main" })).toBeVisible();
      await expect(page.locator(".dash-grid .widget")).toHaveCount(5);
      await noOverflow(page, width, "a dashboard");
      await shot("80-dashboard");

      await page.getByRole("button", { name: "Add widget" }).click();
      await expect(dialog(page, "Add a widget").getByRole("list", { name: "Built-in widgets" }).getByRole("button")).toHaveCount(5);
      await noOverflow(page, width, "the catalog");
      await shot("81-catalog");
      await dialog(page, "Add a widget").getByRole("searchbox", { name: "Search widgets" }).fill("wake");
      await dialog(page, "Add a widget").getByRole("button", { name: /^Alarm/ }).click();
      await expect(dialog(page, "Add Alarm").getByRole("group", { name: "Days" })).toBeVisible();
      await noOverflow(page, width, "a built-in's settings");
      await shot("82-alarm-settings");
      await page.keyboard.press("Escape");

      await page.getByRole("button", { name: "Main actions" }).click();
      await page.getByRole("menuitem", { name: "Clone…" }).click();
      await expect(dialog(page, "Clone Main")).toBeVisible();
      await noOverflow(page, width, "Clone");
      await shot("83-clone");
      await page.keyboard.press("Escape");

      await go(page, "Ops", narrow);
      await expect(page.getByRole("list", { name: "Waiting for you" })).toContainText("tidy-up asks to delete Ops");
      await noOverflow(page, width, "a request to delete");
      await shot("84-request");

      await go(page, "Newly created, 1 new", narrow);
      await expect(page.getByRole("heading", { level: 1, name: "Newly created" })).toBeVisible();
      await page.getByText("Unplaced (1)").click();
      await expect(page.getByRole("list", { name: "Unplaced widgets" })).toBeVisible();
      await noOverflow(page, width, "Newly created");
      await shot("85-newly-created");
      expect(errors).toEqual([]);
    });
  }
}

test("make, rename, clone both ways and delete a dashboard", async ({ page }) => {
  const errors = watchErrors(page);
  await openShell(page, { dashboards: seed() });
  await page.getByRole("button", { name: "New dashboard" }).click();
  await dialog(page, "New dashboard").getByRole("textbox", { name: "Name" }).fill("Writing");
  await dialog(page, "New dashboard").getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Writing" })).toBeVisible();
  await expect(page.getByText("Nothing here yet. Add a widget to start.")).toBeVisible();

  await page.getByRole("button", { name: "Writing actions" }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await dialog(page, "Rename dashboard").getByRole("textbox", { name: "Name" }).fill("main");
  await dialog(page, "Rename dashboard").getByRole("button", { name: "Rename" }).click();
  await expect(dialog(page, "Rename dashboard")).toContainText("There's already a dashboard called “main”.");
  await dialog(page, "Rename dashboard").getByRole("textbox", { name: "Name" }).fill("Notes");
  await dialog(page, "Rename dashboard").getByRole("textbox", { name: "Name" }).press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Notes" })).toBeVisible();

  // Clone Main, sharing: the same five widgets.
  await go(page, "Main");
  await page.getByRole("button", { name: "Main actions" }).click();
  await page.getByRole("menuitem", { name: "Clone…" }).click();
  await expect(dialog(page, "Clone Main").getByRole("textbox", { name: "Name" })).toHaveValue("Main copy");
  await dialog(page, "Clone Main").getByRole("button", { name: "Clone" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Main copy" })).toBeVisible();
  await expect(page.locator(".dash-grid .widget")).toHaveCount(5);
  // Clone it again, duplicating: its own copies.
  await go(page, "Main");
  await page.getByRole("button", { name: "Main actions" }).click();
  await page.getByRole("menuitem", { name: "Clone…" }).click();
  await dialog(page, "Clone Main").getByRole("radio", { name: "Duplicate widgets: the copy gets its own" }).check();
  await dialog(page, "Clone Main").getByRole("button", { name: "Clone" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Main copy 2" })).toBeVisible();
  const ids = await page.locator(".dash-grid .widget").evaluateAll((els) => els.map((el) => el.getAttribute("data-widget-id")));
  expect(ids).toHaveLength(5);
  expect(ids).not.toContain("w_clock2345ab");

  // Delete asks first; Cancel keeps it.
  await page.getByRole("button", { name: "Main copy 2 actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await dialog(page, "Delete Main copy 2?").getByRole("button", { name: "Cancel" }).click();
  await expect(dashboardList(page).getByRole("button", { name: "Main copy 2", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Main copy 2 actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await dialog(page, "Delete Main copy 2?").getByRole("button", { name: "Delete dashboard" }).click();
  await expect(dashboardList(page).getByRole("button", { name: "Main copy 2", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("add each built-in from the catalog with its settings, and search it", async ({ page }) => {
  const errors = watchErrors(page);
  await openShell(page, { dashboards: seed() });
  await go(page, "Ops");
  const add = async (title: string, set: (step: ReturnType<typeof dialog>) => Promise<void>) => {
    await page.getByRole("button", { name: "Add widget" }).click();
    await dialog(page, "Add a widget").getByRole("button", { name: new RegExp(`^${title}`) }).click();
    const step = dialog(page, `Add ${title}`);
    await set(step);
    await step.getByRole("button", { name: "Add", exact: true }).click();
    await expect(step).toHaveCount(0);
  };

  // Search: every word must match a title, a description or a keyword.
  await page.getByRole("button", { name: "Add widget" }).click();
  const search = dialog(page, "Add a widget").getByRole("searchbox", { name: "Search widgets" });
  const found = () => dialog(page, "Add a widget").locator(".catalog__item strong").allTextContents();
  await search.fill("count");
  await expect.poll(found).toEqual(["Timer", "Stopwatch"]);
  await search.fill("time zone");
  await expect.poll(found).toEqual(["Clock"]);
  await search.fill("weather");
  await expect(dialog(page, "Add a widget")).toContainText("No built-in widget matches “weather”.");
  await page.keyboard.press("Escape");

  await add("Clock", async (step) => {
    await step.getByRole("checkbox", { name: "12-hour clock" }).check();
    await step.getByRole("combobox", { name: /Second time zone/ }).fill("Europe/London");
    await step.getByRole("textbox", { name: /Its label/ }).fill("London");
  });
  await add("Timer", async (step) => {
    await step.getByRole("spinbutton", { name: "Minutes" }).fill("0");
    await expect(step.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    await step.getByRole("spinbutton", { name: "Minutes" }).fill("15");
  });
  await add("Stopwatch", async (step) => {
    await expect(step).toContainText("Nothing to set.");
  });
  await add("Pomodoro", async (step) => {
    await step.getByRole("spinbutton", { name: "Focus minutes" }).fill("50");
    await step.getByRole("spinbutton", { name: "Break minutes" }).fill("10");
  });
  await add("Alarm", async (step) => {
    await step.getByLabel("Time", { exact: true }).fill("06:45");
    await step.getByRole("textbox", { name: /Label/ }).fill("Gym");
    await step.getByRole("checkbox", { name: "Sat" }).check();
  });
  expect(await tiles(page)).toEqual(["Clock", "Timer", "Stopwatch", "Pomodoro", "Alarm: Gym"]);
  await expect(page.getByTestId("clock-zone")).toContainText("London");
  await expect(page.getByRole("region", { name: "Timer" }).getByTestId("timer-display")).toHaveText("15:00");
  await expect(page.getByRole("region", { name: "Pomodoro" }).getByTestId("pomodoro-display")).toHaveText("50:00");
  await expect(page.getByRole("region", { name: "Alarm: Gym" }).locator(".alarm__days")).toHaveText("Sat");
  expect(errors).toEqual([]);
});

test("reorder tiles by keyboard and by drag, resize one, and take one off", async ({ page }) => {
  await openShell(page, { dashboards: seed() });
  await go(page, "Main");
  expect(await tiles(page)).toEqual(["Clock", "Timer", "Stopwatch", "Pomodoro", "Alarm: Stand-up"]);
  // Keyboard: the Move buttons, by Enter.
  await page.getByRole("button", { name: "Move Clock later" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => tiles(page)).toEqual(["Timer", "Clock", "Stopwatch", "Pomodoro", "Alarm: Stand-up"]);
  // Drag: a tile's header dropped on another tile takes its place.
  await page.getByRole("region", { name: "Pomodoro" }).locator(".widget__header").dragTo(page.getByRole("region", { name: "Timer" }));
  await expect.poll(() => tiles(page)).toEqual(["Pomodoro", "Timer", "Clock", "Stopwatch", "Alarm: Stand-up"]);
  // Resize: the tile's ⋯.
  const timer = page.getByRole("region", { name: "Timer" });
  const narrowWidth = (await timer.boundingBox())?.width ?? 0;
  await page.getByRole("button", { name: "Timer options" }).click();
  await page.getByRole("menuitemradio", { name: "Large" }).click();
  await expect(timer).toHaveAttribute("data-size", "l");
  expect((await timer.boundingBox())?.width ?? 0).toBeGreaterThan(narrowWidth * 2);
  await page.getByRole("button", { name: "Stopwatch options" }).click();
  await page.getByRole("menuitem", { name: "Remove from this dashboard" }).click();
  await expect(page.getByRole("region", { name: "Stopwatch" })).toHaveCount(0);
  // Order and sizes survive a reload: they're the store's.
  await page.reload();
  await go(page, "Main");
  expect(await tiles(page)).toEqual(["Pomodoro", "Timer", "Clock", "Alarm: Stand-up"]);
  await expect(page.getByRole("region", { name: "Timer" })).toHaveAttribute("data-size", "l");
  // Taken off, the stopwatch waits under Newly created › Unplaced.
  await go(page, "Newly created, 1 new");
  await page.getByText("Unplaced (2)").click();
  await expect(page.getByRole("list", { name: "Unplaced widgets" })).toContainText("Stopwatch");
});

test("Newly created: Add to… places an agent's new widget, Discard asks first, and only Delete deletes what an agent asks", async ({ page }) => {
  const errors = watchErrors(page);
  await openShell(page, { dashboards: seed() });
  await go(page, "Newly created, 1 new");
  const fresh = page.getByRole("list", { name: "Newly created widgets" });
  await expect(fresh.getByTestId("unplaced-widget")).toHaveCount(1);
  await expect(fresh).toContainText("Open pull requests");
  // Its details show on hover, on the title's line: the title sits level with Add to….
  const title = await fresh.getByText("Open pull requests", { exact: true }).boundingBox();
  const addTo = await fresh.getByRole("button", { name: "Add Open pull requests to" }).boundingBox();
  expect(title && addTo && Math.abs(title.y + title.height / 2 - (addTo.y + addTo.height / 2))).toBeLessThan(3);
  // The older one is behind the fold.
  await expect(page.getByRole("list", { name: "Unplaced widgets" })).toBeHidden();
  await page.getByText("Unplaced (1)").click();
  await expect(page.getByRole("list", { name: "Unplaced widgets" })).toContainText("Timer");

  await page.getByRole("button", { name: "Add Open pull requests to" }).click();
  await page.getByRole("menuitem", { name: "Ops" }).click();
  await expect(page.getByText("Added Open pull requests to Ops")).toBeVisible();
  await expect(page.getByText("Nothing new. Widgets your agents make wait here until you place them.")).toBeVisible();
  await expect(dashboardList(page).getByRole("button", { name: "Newly created", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Timer actions" }).click();
  await page.getByRole("menuitem", { name: "Discard…" }).click();
  await dialog(page, "Discard Timer?").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("list", { name: "Unplaced widgets" })).toContainText("Timer");
  await page.getByRole("button", { name: "Timer actions" }).click();
  await page.getByRole("menuitem", { name: "Discard…" }).click();
  await dialog(page, "Discard Timer?").getByRole("button", { name: "Discard" }).click();
  await expect(page.getByText(/^Unplaced/)).toHaveCount(0);

  // The agent's request waits on Ops, with a quiet dot on it in the sidebar; Ops is there until Delete.
  await expect(dashboardList(page).getByRole("button", { name: "Ops, a request waits for you" }).getByTestId("dashboard-waiting")).toBeVisible();
  await go(page, "Ops");
  await expect(page.getByRole("region", { name: "Open pull requests" })).toBeVisible();
  const request = page.getByRole("list", { name: "Waiting for you" }).getByRole("listitem");
  await expect(request).toContainText("tidy-up asks to delete Ops");
  await page.reload();
  await go(page, "Ops");
  await expect(request).toBeVisible();
  await request.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Main" })).toBeVisible();
  await expect(dashboardList(page).getByRole("button", { name: named("Ops") })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a running timer and stopwatch keep going across a dashboard switch and a reload", async ({ page }) => {
  await openShell(page, { dashboards: seed() });
  await go(page, "Main");
  await page.getByRole("region", { name: "Timer" }).getByRole("button", { name: "Start" }).click();
  await page.getByRole("region", { name: "Stopwatch" }).getByRole("button", { name: "Start" }).click();
  await go(page, "Ops");
  await page.waitForTimeout(2_100);
  await go(page, "Main");
  await expect(page.getByTestId("timer-display")).not.toHaveText("25:00");
  await expect(page.getByTestId("stopwatch-display")).not.toHaveText("0:00");
  await page.reload();
  await go(page, "Main");
  await expect(page.getByRole("region", { name: "Timer" }).getByRole("button", { name: "Pause" })).toBeVisible();
  const seconds = (text: string) => text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  expect(seconds((await page.getByTestId("stopwatch-display").textContent()) ?? "")).toBeGreaterThanOrEqual(2);
  expect(seconds((await page.getByTestId("timer-display").textContent()) ?? "")).toBeLessThanOrEqual(25 * 60 - 2);
});

type Box = { x: number; y: number; width: number; height: number } | null;
const overlap = (a: Box, b: Box) => !!a && !!b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

for (const [width, height] of [
  [960, 640],
  [480, 640],
  [480, 420],
] as const) {
  test(`five notices take at most half the page, newest first, and cover none of its buttons, a request's included, at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const errors = watchErrors(page);
    // 08:59:50 here; Ops shows four alarms at 09:00 and a timer ending at 09:00:05, under an
    // agent's request to delete Ops. Alarms stay until dismissed.
    await page.clock.install({ time: new Date(2026, 11, 8, 8, 59, 50) });
    const store = seed();
    const at = iso(Date.now() - 3 * 24 * HOUR);
    const labels = ["Tea", "Call", "Walk", "Post"];
    const alarms = labels.map((label) => ({
      id: `w_${label.toLowerCase()}2345abcd`.slice(0, 13),
      kind: "builtin",
      type: "alarm",
      config: { time: "09:00", label, days: [], sound: false },
      state: { on: true, lastFiredAt: null },
      created_at: at,
      created_by: "user",
    }));
    const timer = { id: "w_tmr2345abcd", kind: "builtin", type: "timer", config: { minutes: 1 }, state: { endsAt: new Date(2026, 11, 8, 9, 0, 5).getTime(), remainingSec: 60 }, created_at: at, created_by: "user" };
    const shown = [...alarms, timer];
    const [main, ops] = store.dashboards;
    await openShell(page, {
      dashboards: { ...store, widgets: [...store.widgets, ...shown], dashboards: [main, { ...ops, placements: shown.map((w, order) => ({ widget_id: w.id, order, size: "s" })) }] },
    });
    await go(page, "Ops", width < 720);
    const request = page.getByRole("list", { name: "Waiting for you" }).getByRole("listitem");
    await expect(request).toContainText("tidy-up asks to delete Ops");
    await page.clock.fastForward("00:12");
    for (const label of labels) await expect(page.getByRole("alert", { name: `Notification: ${label}` })).toHaveCount(1);
    await page.clock.fastForward("00:05");
    const newest = page.getByRole("alert", { name: "Notification: Timer finished" });
    await expect(newest).toHaveCount(1);
    await expect(page.getByRole("alert")).toHaveCount(5);
    // At most half the page tall; the newest on top, in view; the rest a scroll away.
    const stack = page.locator(".notices--inline");
    const sizes = await stack.evaluate((el) => ({ stack: el.getBoundingClientRect().height, page: el.closest("main")?.clientHeight ?? 0, scrolls: el.scrollHeight > el.clientHeight }));
    expect(sizes.stack).toBeLessThanOrEqual(sizes.page / 2 + 1);
    expect(sizes.scrolls).toBe(true);
    await expect(page.getByRole("alert").first()).toHaveAttribute("aria-label", "Notification: Timer finished");
    await expect(newest).toBeInViewport();
    // With the page at its top, the stack covers none of its buttons (the heading's included).
    const covered = await stack.evaluate((el) => {
      const centre = el.closest("main");
      if (centre) centre.scrollTop = 0;
      const box = el.getBoundingClientRect();
      return [...(centre?.querySelectorAll("button") ?? [])]
        .filter((b) => !el.contains(b))
        .filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left < box.right && box.left < r.right && r.top < box.bottom && box.top < r.bottom;
        })
        .map((b) => b.getAttribute("aria-label") ?? b.textContent);
    });
    expect(covered).toEqual([]);
    // A scroll over the notices moves the stack, not the page under it.
    await newest.hover();
    await page.mouse.wheel(0, 400);
    await expect.poll(() => stack.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    // Scrolled to the page's foot, each of the request's buttons shows clear of the notices, and
    // takes a click.
    for (const name of ["Keep", "Delete"]) {
      const button = request.getByRole("button", { name });
      await button.evaluate((el) => el.scrollIntoView({ block: "end" }));
      expect(overlap(await stack.boundingBox(), await button.boundingBox()), `the notices cover ${name}`).toBe(false);
      await button.click({ trial: true, timeout: 2_000 });
    }
    // The oldest, a scroll down the stack, is dismissed from there.
    const oldest = page.getByRole("alert", { name: "Notification: Tea" });
    await oldest.getByRole("button", { name: "Dismiss" }).click();
    await expect(oldest).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(4);
    await request.getByRole("button", { name: "Keep" }).click();
    await expect(page.getByRole("list", { name: "Waiting for you" })).toHaveCount(0);
    await noOverflow(page, width, "a dashboard with five notices");
    // Over a terminal, which fills its pane, they float: as tall at most as half the window, the
    // newest on top and in view.
    await toTree(page, width < 720);
    await tree(page).getByRole("button", { name: /^demo-app:/ }).click();
    await expect(page.getByTestId("terminal-view").filter({ visible: true })).toBeVisible();
    const floating = page.locator(".notices:not(.notices--inline)");
    expect(await floating.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(height / 2 + 1);
    await expect(page.getByRole("alert").first()).toHaveAttribute("aria-label", "Notification: Timer finished");
    await expect(page.getByRole("alert").first()).toBeInViewport();
    expect(errors).toEqual([]);
  });
}
