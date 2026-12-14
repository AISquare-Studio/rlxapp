import { expect, test, type Page } from "@playwright/test";
import { dashboardList, openDashboard, openShell, toTree, tree } from "./helpers.ts";

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

test("every screen is reachable by clicking from the fleet, where the app opens, with no console errors", async ({ page }) => {
  const errors = watchErrors(page);
  await openShell(page);
  const nav = page.getByRole("navigation", { name: "Navigation" });
  // The window is a 2-way split on every screen: the left pane and the centre, one divider.
  const twoPanes = async () => {
    await expect(page.locator("[data-testid=shell-body] > [data-pane]")).toHaveCount(2);
    await expect(page.locator("[role=separator][aria-orientation=vertical]")).toHaveCount(1);
  };
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
  await expect(nav.getByTestId("live-count")).toHaveText("5 live");
  await twoPanes();

  // A project: Manager (its team and the manager's terminal), Board, Settings.
  await nav.getByRole("button", { name: /^demo-app:/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "demo-app" })).toBeVisible();
  await expect(page.getByTestId("terminal-view").filter({ visible: true })).toBeVisible();
  await twoPanes();
  await page.getByRole("tab", { name: "Board" }).click();
  await expect(page.getByRole("region", { name: "Doing" })).toContainText("Fix the flaky login test");
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByText("prj_preview_app")).toBeVisible();
  await twoPanes();

  // An agent: its facts and its terminal.
  await nav.getByRole("button", { name: /^coder-login:/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "coder-login" })).toBeVisible();
  await expect(page.getByTestId("agent-facts")).toContainText("Working");
  await expect(page.getByTestId("terminal-view").filter({ visible: true })).toBeVisible();
  await twoPanes();

  // Runs are the preview's only.
  await nav.getByRole("button", { name: "Runs (preview)" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();
  for (const state of ["Queued", "Running", "Needs you", "Done", "Failed"]) {
    await expect(page.getByRole("region", { name: state })).toBeVisible({ timeout: 10_000 });
  }
  await page.getByRole("region", { name: "Running" }).getByRole("button").first().click();
  await expect(page.getByTestId("task-log")).toBeVisible();

  await nav.getByRole("list", { name: "Dashboards" }).getByRole("button", { name: "Main", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Main" })).toBeVisible();
  await twoPanes();
  // Declarative by default: rlx draws agent-made widgets itself, with no frame.
  await expect(page.getByRole("region", { name: "Open pull requests" }).getByTestId("declarative-body")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);

  await nav.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await twoPanes();
  await expect(page.locator(".settings__section h2")).toHaveText(["Appearance", "Developer", "Agents", "About"]);
  await expect(page.getByRole("switch", { name: /Developer mode/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("every control is reachable with Tab and shows a focus ring", async ({ page }) => {
  await openShell(page);
  await openDashboard(page);
  const seen = new Set<string>();
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(async () => {
      // Let React render any focus state (the widget wrapper's ring) before reading styles.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      // A focused iframe's ring is drawn by its wrapper (:focus-within).
      const style = getComputedStyle(el.tagName === "IFRAME" && el.parentElement ? el.parentElement : el);
      return { key: `${el.tagName}:${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30)}`, outline: style.outlineStyle };
    });
    if (!info) continue;
    expect(info.outline, `${info.key} has no visible focus ring`).not.toBe("none");
    seen.add(info.key);
  }
  expect(seen.size).toBeGreaterThan(20);
});

test("prefers-reduced-motion turns animations off", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openShell(page);
  await page.locator(".button").first().waitFor();
  const duration = await page.evaluate(() => getComputedStyle(document.querySelector(".button")!).transitionDuration);
  expect(duration).toBe("0s");
});

// At 480x420 the Fleet screen is the tree, taller than the window: Main and Settings sit at its
// foot, below the fold, so the centre is scrolled to reach them. The screen they open starts at
// its top, its heading in view, not at the tree's scroll offset.
test("at 480x420, a screen opened from the tree opens at its top, with its heading in view", async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 420 });
  const errors = watchErrors(page);
  await openShell(page);
  // The app opens on the fleet: in a narrow window, the tree.
  await tree(page).waitFor();
  const centre = page.locator("main#main");
  const scrolled = () => centre.evaluate((el) => el.scrollTop);
  for (const [name, item] of [
    ["Main", () => dashboardList(page).getByRole("button", { name: "Main", exact: true })],
    ["Settings", () => tree(page).getByRole("button", { name: "Settings", exact: true })],
  ] as const) {
    await toTree(page, true);
    await expect(tree(page)).toBeInViewport();
    expect(await scrolled()).toBe(0);
    await item().scrollIntoViewIfNeeded();
    expect(await scrolled()).toBeGreaterThan(0);
    await item().click();
    const heading = page.getByRole("heading", { level: 1, name });
    await expect(heading).toBeInViewport({ ratio: 1 });
    expect(await scrolled()).toBe(0);
  }
  expect(errors).toEqual([]);
});
