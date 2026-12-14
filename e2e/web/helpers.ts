import { expect, type Page } from "@playwright/test";

/**
 * Opens the shell in a theme, with the defaults otherwise. The theme and the old dashboard's
 * widgets are the host's settings, so they seed the preview's fake host (main.tsx reads
 * `rlxFakeHost`); on first open those widgets move into the dashboard "Main". `dashboards` seeds
 * the preview's dashboards store instead (main.tsx reads `rlxDashboards`).
 * The fleet is the preview's made-up one (src/fleet/preview.ts); `fleet` picks its situation
 * (main.tsx reads `rlxPreviewFleet`). It opens on the fleet, as the app does.
 */
export interface ShellOptions {
  theme?: "dark" | "light";
  family?: "rlx" | "catppuccin" | "solarized";
  /** The old dashboard's widgets, seeded on the fake host (the defaults when absent); they become "Main". */
  widgets?: unknown[];
  /** The dashboards store's file (src/core/fake/dashboards.ts StoreFile), in part. */
  dashboards?: Record<string, unknown>;
  /** Preview an OS's title bar (src/platform/chrome.ts); the browser has none by default. */
  chrome?: "macos" | "windows" | "linux";
  /** The made-up fleet's situation: its tmux server down, fleet.host, Spawn's and Restart's refusals, none at all. */
  fleet?: { server?: boolean; host?: { state: "set"; value: string } | { state: "unsupported" } | { state: "unknown"; detail: string }; spawnHint?: string; restartHint?: string; empty?: boolean };
}

export async function openShell(page: Page, options: ShellOptions = {}) {
  await page.addInitScript((opts) => {
    const w = window as { rlxFakeHost?: unknown; rlxPreviewChrome?: string; rlxPreviewFleet?: unknown; rlxDashboards?: unknown };
    w.rlxFakeHost = { mode: opts.theme ?? "dark", family: opts.family ?? "rlx", ...(opts.widgets ? { widgets: opts.widgets } : {}) };
    if (opts.dashboards) w.rlxDashboards = opts.dashboards;
    if (opts.chrome) w.rlxPreviewChrome = opts.chrome;
    if (opts.fleet) w.rlxPreviewFleet = opts.fleet;
  }, options);
  await page.goto("/");
}

/** The sidebar's list of dashboards (with New dashboard and Newly created after them). */
export const dashboardList = (page: Page) => page.getByRole("navigation", { name: "Navigation" }).getByRole("list", { name: "Dashboards" });

/** Goes to a dashboard ("Main", the old Dashboard's, by default) from the navigation, as a person would (the app opens on the fleet). */
export async function openDashboard(page: Page, name = "Main") {
  await dashboardList(page).getByRole("button", { name, exact: true }).click();
  await page.getByRole("heading", { level: 1, name }).waitFor();
}

/** Add widget, then the preview's Ask an agent. */
export async function openAsk(page: Page) {
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("dialog", { name: "Add a widget" }).getByRole("button", { name: /Ask an agent to make a widget/ }).click();
}

/** Collects the page's console errors and uncaught exceptions. */
export function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/**
 * Nothing sticks out: the page never scrolls sideways, the centre never scrolls sideways, and
 * no part of the centre shows past its right edge (what an ancestor clips doesn't show). A pane
 * wider than its view scrolls inside its own frame, by design. An open dialog stays in the window.
 */
export async function noOverflow(page: Page, width: number, where: string) {
  const found = await page.evaluate(() => {
    const out: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth}`);
    const main = document.querySelector("main");
    if (!main) return ["no main"];
    if (main.scrollWidth > main.clientWidth + 1) out.push(`centre scrolls sideways: ${main.scrollWidth} > ${main.clientWidth}`);
    const edge = main.getBoundingClientRect().right + 0.5;
    for (const el of main.querySelectorAll<HTMLElement>("*")) {
      if (el.closest(".term-view")) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      let right = rect.right;
      for (let up = el.parentElement; up && up !== main; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX !== "visible") right = Math.min(right, up.getBoundingClientRect().right);
      }
      if (right > edge) out.push(`${el.tagName.toLowerCase()}.${el.className} ${Math.round(right)} > ${Math.round(edge)}`);
    }
    for (const dialog of document.querySelectorAll<HTMLElement>("[role=dialog]")) {
      const rect = dialog.getBoundingClientRect();
      if (rect.left < 0 || rect.right > window.innerWidth + 0.5) out.push(`dialog ${Math.round(rect.left)}–${Math.round(rect.right)} outside the window`);
      if (dialog.scrollWidth > dialog.clientWidth + 1) out.push("dialog scrolls sideways");
    }
    return out;
  });
  expect(found, `${where} at ${width} px`).toEqual([]);
}

/** The fleet's tree: the sidebar, or the Fleet screen in a narrow window. */
export const tree = (page: Page) => page.getByRole("navigation", { name: "Navigation" });

/** Back to where the fleet's tree is: the sidebar, or the Fleet screen in a narrow window. */
export async function toTree(page: Page, narrow: boolean) {
  if (!narrow || (await tree(page).isVisible())) return;
  await page.getByRole("list", { name: "Where you are" }).getByRole("button", { name: "Fleet" }).click();
  await expect(tree(page)).toBeVisible();
}
