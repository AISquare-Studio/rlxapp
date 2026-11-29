import { expect, test } from "@playwright/test";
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
