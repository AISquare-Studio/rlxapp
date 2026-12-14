import { expect, test, type Locator } from "@playwright/test";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../../src/core/widgetExamples.ts";
import { openShell } from "./helpers.ts";

// Declarative agent-made widgets in the browser preview: Ask → spec → preview → Add puts one on
// Home, drawn by rlx with no frame; and the Custom HTML opt-in follows the core's per-OS policy.

test("Ask → preview → Add puts a declarative widget on Home, with no iframe anywhere", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await openShell(page);
  await page.getByRole("button", { name: /Ask Nova to make a widget/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Ask Nova to make a widget" });
  await dialog.getByRole("textbox").fill("Unread email by sender");
  await dialog.getByRole("button", { name: "Make it" }).click();
  const preview = dialog.getByTestId("widget-preview");
  await expect(preview.getByRole("heading", { name: "Unread by sender" })).toBeVisible();
  await expect(preview.locator("[data-layout='chart']")).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "Custom HTML" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add to Home" }).click();
  const tile = page.getByRole("region", { name: "Unread by sender" });
  await expect(tile.getByText("Tom Okafor")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Custom HTML widgets: off by default; not eligible on macOS today, eligible on Windows", async ({ page }) => {
  await openShell(page, { os: "macos" });
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
  const toggle = page.getByRole("switch", { name: "Custom HTML widgets (advanced)" });
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId("custom-html-eligibility")).toHaveText("Not available on this device.");
  await expect(toggle).toBeDisabled();

  await openShell(page, { os: "windows" });
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
  await expect(page.getByTestId("custom-html-eligibility")).toHaveText("Available on this device.");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(page.getByTestId("custom-html-explainer")).toBeVisible();
});

test("on macOS once #36 lands, the local-network warning must be confirmed before it turns on", async ({ page }) => {
  await openShell(page, { os: "macos-local" });
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
  const toggle = page.getByRole("switch", { name: "Custom HTML widgets (advanced)" });
  await toggle.click();
  const dialog = page.getByRole("dialog", { name: "Turn on Custom HTML widgets?" });
  await expect(dialog.getByTestId("custom-html-warning")).toContainText("can't reach the internet");
  await expect(dialog.getByRole("button", { name: "Turn on" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "I understand" }).check();
  await dialog.getByRole("button", { name: "Turn on" }).click();
  await expect(toggle).toBeChecked();
});

test("tile titles keep one line at 1280, the tools take no room at rest, and a cut title shows in full on focus and hover", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  // The longest title a spec may have (80 characters).
  const long = "Open pull requests waiting on my review in web, api, mobile, docs and infra repo";
  const signups = EXAMPLE_SPECS.find((s) => s.id === "signups-this-week")!;
  const widgets = [OPEN_PRS_SPEC, signups, { ...OPEN_PRS_SPEC, id: "long-prs", title: long }].map((spec) => ({ id: `w-${spec.id}`, type: "declarative", spec }));
  await openShell(page, { widgets });
  // How many lines the title's text takes, and whether it's cut off.
  const lines = (tile: Locator) =>
    tile.locator(".widget__name").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    });
  const cut = (tile: Locator) => tile.locator(".widget__name").evaluate((el) => el.scrollWidth > el.clientWidth);

  for (const title of ["Open pull requests", "Signups this week", long]) {
    const tile = page.getByRole("region", { name: title, exact: true });
    await tile.getByTestId("declarative-body").waitFor();
    expect(await lines(tile), title).toBe(1);
    // At rest the tools are hidden and reserve nothing, so a title that fits isn't cut.
    if (title !== long) expect(await cut(tile), title).toBe(false);
  }

  const tile = page.getByRole("region", { name: long, exact: true });
  const full = tile.getByTestId("widget-full-title");
  expect(await cut(tile)).toBe(true);
  await expect(full).toBeHidden();
  // Keyboard focus on the tile's tools shows the whole title.
  await tile.getByRole("button", { name: `${long} settings` }).focus();
  await expect(full).toBeVisible();
  await expect(full).toHaveText(long);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(full).toBeHidden();
  // So does hovering the header (its title's start: the revealed tools sit over its end).
  await tile.locator(".widget__name").hover({ position: { x: 8, y: 8 } });
  await expect(full).toBeVisible();
});
