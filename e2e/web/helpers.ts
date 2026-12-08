import type { Page } from "@playwright/test";

/**
 * Opens the shell in a theme, with the defaults otherwise. The theme and the Dashboard's widgets
 * are the host's settings, so they seed the preview's fake host (main.tsx reads `rlxFakeHost`).
 * The fleet is the preview's made-up one (src/fleet/preview.ts); `fleet` picks its situation
 * (main.tsx reads `rlxPreviewFleet`). It opens on the fleet, as the app does.
 */
export interface ShellOptions {
  theme?: "dark" | "light";
  family?: "rlx" | "catppuccin" | "solarized";
  /** The Dashboard's widgets, seeded on the fake host (the defaults when absent). */
  widgets?: unknown[];
  /** Preview an OS's title bar (src/platform/chrome.ts); the browser has none by default. */
  chrome?: "macos" | "windows" | "linux";
  /** The made-up fleet's situation: its tmux server down, fleet.host, Spawn's refusal, none at all. */
  fleet?: { server?: boolean; host?: { state: "set"; value: string } | { state: "unsupported" } | { state: "unknown"; detail: string }; spawnHint?: string; empty?: boolean };
}

export async function openShell(page: Page, options: ShellOptions = {}) {
  await page.addInitScript((opts) => {
    const w = window as { rlxFakeHost?: unknown; rlxPreviewChrome?: string; rlxPreviewFleet?: unknown };
    w.rlxFakeHost = { mode: opts.theme ?? "dark", family: opts.family ?? "rlx", ...(opts.widgets ? { widgets: opts.widgets } : {}) };
    if (opts.chrome) w.rlxPreviewChrome = opts.chrome;
    if (opts.fleet) w.rlxPreviewFleet = opts.fleet;
  }, options);
  await page.goto("/");
}

/** Goes to the Dashboard from the navigation, as a person would (the app opens on the fleet). */
export async function openDashboard(page: Page) {
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Dashboard" }).click();
  await page.getByRole("heading", { level: 1, name: "Dashboard" }).waitFor();
}
