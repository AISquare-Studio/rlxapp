import type { Page } from "@playwright/test";

/**
 * Opens the shell past onboarding, in a theme, with the defaults otherwise. The theme is the
 * host's setting, so it seeds the preview's fake host (main.tsx reads `rlxFakeHost`); onboarding
 * and Developer mode are this device's own, so they go in the device's storage.
 */
export interface ShellOptions {
  theme?: "dark" | "light";
  family?: "rlx" | "catppuccin" | "solarized";
  devMode?: boolean;
  onboarded?: boolean;
  /** Home's widgets, seeded on the fake host (the defaults when absent). */
  widgets?: unknown[];
  /** The OS row of the core's widget matrix the preview shows (src/platform/previewPolicy.ts). */
  os?: "macos" | "windows" | "linux" | "macos-local";
  /** Turns on "Custom HTML widgets (advanced)" on the fake host's rlx service. */
  customHtml?: boolean;
  /** Preview an OS's title bar (src/platform/chrome.ts); the browser has none by default. */
  chrome?: "macos" | "windows" | "linux";
  /** Starts this device in a pairing scenario (src/engine/demo.ts); paired by default. */
  pairing?: "new" | "updated" | "signed";
}

export async function openShell(page: Page, options: ShellOptions = {}) {
  await page.addInitScript((opts) => {
    // Init scripts run in every frame; sandboxed widget frames have no storage, by design.
    if (window !== window.parent) return;
    const w = window as { rlxFakeHost?: unknown; rlxFakeService?: unknown; rlxPreviewOs?: unknown; rlxPreviewChrome?: string; rlxFakePairing?: string };
    w.rlxFakeHost = { mode: opts.theme ?? "dark", family: opts.family ?? "rlx", ...(opts.widgets ? { widgets: opts.widgets } : {}) };
    if (opts.customHtml) w.rlxFakeService = { customHtml: { on: true, acceptedResiduals: [] } };
    if (opts.os) w.rlxPreviewOs = opts.os;
    if (opts.chrome) w.rlxPreviewChrome = opts.chrome;
    if (opts.pairing) w.rlxFakePairing = opts.pairing;
    localStorage.setItem("rlx.device.v1", JSON.stringify({ onboarded: opts.onboarded ?? true, devMode: opts.devMode ?? false }));
  }, options);
  await page.goto("/");
}

/** A Custom HTML widget (the example agent-written chart) with its spec, for the sandbox checks. */
export function customHtmlWidget(html: string, spec: object, title = "Repo chart") {
  return { id: "w-html", type: "agent", title, html, spec: { ...spec, title } };
}
