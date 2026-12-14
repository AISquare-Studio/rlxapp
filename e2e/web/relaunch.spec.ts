import { expect, test, type Page } from "@playwright/test";
import { openDashboard } from "./helpers.ts";

// The owner's settings survive a relaunch, the developer pivot and an upgrade from rc's single
// settings key, in the browser preview: the host's part in the preview's fake-host store
// (rlx.fake-host.v1), the device's in rlx.device.v1.

async function expectTheme(page: Page, theme: string, density: string) {
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("html")).toHaveAttribute("data-density", density);
}

const stored = (page: Page) =>
  page.evaluate(() => ({
    legacy: localStorage.getItem("rlx.settings.v1"),
    device: JSON.parse(localStorage.getItem("rlx.device.v1") ?? "null") as Record<string, unknown> | null,
    host: JSON.parse(localStorage.getItem("rlx.fake-host.v1") ?? "null") as { settings: Record<string, unknown>; agents?: { id: string; connectors: string[] }[] } | null,
  }));

test("a relaunch keeps the theme, the accent, the density, the engine home and the dashboards", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Navigation" });
  await nav.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("radio", { name: "Light", exact: true }).check();
  await page.getByRole("radio", { name: "Catppuccin" }).check();
  await page.getByRole("radio", { name: "Compact" }).check();
  await page.getByRole("radio", { name: "Violet" }).check();
  await page.getByLabel(/Engine home/).fill("~/.rlx-sandbox-2");
  await page.getByRole("button", { name: "Save" }).click();
  await openDashboard(page);
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("dialog", { name: "Add a widget" }).getByRole("button", { name: /^Timer/ }).click();
  await page.getByRole("dialog", { name: "Add Timer" }).getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("region", { name: "Timer" })).toHaveCount(2);
  const accent = await page.evaluate(() => document.documentElement.style.getPropertyValue("--rlx-accent"));

  await page.reload();
  await expectTheme(page, "catppuccin-latte", "compact");
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--rlx-accent"))).toBe(accent);
  await nav.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel(/Engine home/)).toHaveValue("~/.rlx-sandbox-2");
  await openDashboard(page);
  await expect(page.getByRole("region", { name: "Timer" })).toHaveCount(2);
});

test("the developer pivot keeps the theme chosen before it: the old app's keys give the same theme, and nothing else in them is lost", async ({ page }) => {
  // What the general-user app had stored under the same two keys.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("pre-pivot-seeded")) return;
    sessionStorage.setItem("pre-pivot-seeded", "1");
    localStorage.setItem(
      "rlx.fake-host.v1",
      JSON.stringify({
        settings: {
          agentName: "Kai",
          ownerName: "Ana Li",
          family: "solarized",
          mode: "light",
          accent: { kind: "preset", id: "violet" },
          density: "spacious",
          sendModes: { "claude.ai Slack": "preapproved" },
          widgets: [{ id: "w-slack", type: "slack" }, { id: "w-clock", type: "clock" }],
        },
        agents: [{ id: "start-of-day", name: "Start of day", jobId: "job-start-of-day", connectors: ["claude.ai Slack"] }],
      }),
    );
    localStorage.setItem("rlx.device.v1", JSON.stringify({ onboarded: true, devMode: false, engineHome: "~/.rlx-sandbox-2", notifications: true }));
  });
  await page.goto("/");
  // The old Developer-mode switch was off: the developer app shows anyway, opening on the fleet.
  await expectTheme(page, "solarized-light", "spacious");
  await openDashboard(page);
  await expect(page.locator(".widget")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Clock" })).toBeVisible();

  // A change writes back everything it found, alongside.
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
  await page.getByRole("radio", { name: "Dark", exact: true }).check();
  const after = await stored(page);
  expect(after.host?.settings).toMatchObject({ agentName: "Kai", ownerName: "Ana Li", family: "solarized", mode: "dark", sendModes: { "claude.ai Slack": "preapproved" } });
  // The old dashboard's entry moved into the store as "Main" and stays as it was, untouched.
  expect(((after.host?.settings.widgets ?? []) as { id: string }[]).map((w) => w.id)).toEqual(["w-slack", "w-clock"]);
  expect(after.host?.agents?.map((a) => a.id)).toEqual(["start-of-day"]);
  expect(after.device).toEqual({ onboarded: true, devMode: false, engineHome: "~/.rlx-sandbox-2", notifications: true });

  await page.reload();
  await expectTheme(page, "solarized-dark", "spacious");
});

test("an upgrade from rc migrates rlx.settings.v1 once, with its theme, and nothing is lost", async ({ page }) => {
  const rcAgent = (id: string, name: string, connectors: string[], patch: Record<string, unknown> = {}) => ({
    id,
    name,
    avatar: name[0],
    purpose: `${name} things`,
    connectors,
    schedule: { kind: "interval", everyMin: 30 },
    mode: "silent",
    outputs: ["widget"],
    state: "asleep",
    ...patch,
  });
  // What rc's shell stored: every setting in one key, agents included, connectors as people name them.
  const rc = JSON.stringify({
    onboarded: true,
    devMode: true,
    agentName: "Kai",
    ownerName: "Ana Li",
    family: "catppuccin",
    mode: "light",
    agents: [
      rcAgent("slack-agent", "Slack agent", ["Slack"]),
      rcAgent("start-of-day", "Start of day", ["Google Calendar", "Meet transcripts (Google Drive)", "Gmail", "Slack"], {
        role: "briefing",
        schedule: { kind: "weekdays", at: "09:00" },
        mode: "loud",
        outputs: ["channel", "dashboard"],
      }),
    ],
  });
  await page.addInitScript((legacy) => {
    // Once per tab, as rc left it; a reload must not put it back.
    if (sessionStorage.getItem("rc-seeded")) return;
    sessionStorage.setItem("rc-seeded", "1");
    localStorage.setItem("rlx.settings.v1", legacy);
  }, rc);
  await page.goto("/");
  await expectTheme(page, "catppuccin-latte", "default");

  const after = await stored(page);
  expect(after.legacy).toBeNull();
  expect(after.device).toEqual({ onboarded: true, devMode: true, engineHome: "", terminalFont: "", terminalFontSize: 13 });
  expect(after.host?.settings).toMatchObject({ agentName: "Kai", family: "catppuccin", mode: "light" });
  expect(after.host?.agents?.find((a) => a.id === "start-of-day")?.connectors).toEqual([
    "claude.ai Google Calendar",
    "claude.ai Google Drive",
    "claude.ai Gmail",
    "claude.ai Slack",
  ]);

  await page.reload();
  await expectTheme(page, "catppuccin-latte", "default");
});
