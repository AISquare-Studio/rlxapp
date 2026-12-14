import { expect, test, type Locator, type Page } from "@playwright/test";
import { openShell, type ShellOptions } from "./helpers.ts";

// The per-space "Let Claude Code keep its own memory" switch (the protected policy.claude_memory,
// default OFF, gate-only; hub ruling + rlxd #68). In the browser preview, driven through the demo
// controls. The space is the one host this window shows ("This space" in Settings).

const LABEL = "Let Claude Code keep its own memory";

async function openSpaceSettings(page: Page, options: ShellOptions = {}): Promise<Locator> {
  await openShell(page, options);
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
  await page.locator("#space").scrollIntoViewIfNeeded();
  const toggle = page.getByRole("switch", { name: LABEL });
  await expect(toggle).toBeVisible();
  return toggle;
}

test("(a) defaults OFF, and (b) turning it on gets a one-line note, off removes it", async ({ page }) => {
  const toggle = await openSpaceSettings(page);
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(page.getByTestId("claude-memory-note")).toHaveCount(0);

  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect(page.getByTestId("claude-memory-note")).toHaveText("Erase will then say Claude Code's memory may remain.");

  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId("claude-memory-note")).toHaveCount(0);
});

test("(c) the switch is disabled on an unpaired device, with how to change it", async ({ page }) => {
  const toggle = await openSpaceSettings(page, { pairing: "new" });
  await expect(toggle).toBeDisabled();
  await expect(page.getByTestId("claude-memory-locked")).toHaveText("Pair this device to change it");
});

test("(c) the switch is disabled on an app_changed device too", async ({ page }) => {
  const toggle = await openSpaceSettings(page, { pairing: "updated" });
  await expect(toggle).toBeDisabled();
  await expect(page.getByTestId("claude-memory-locked")).toBeVisible();
});

test("(d) a change on another paired device shows the quiet 'Changed on Desk PC' line, and the switch follows", async ({ page }) => {
  const toggle = await openSpaceSettings(page);
  await expect(page.getByTestId("claude-memory-changed")).toHaveCount(0);
  await page.getByRole("button", { name: "This space demo controls" }).click();
  await page.getByRole("menuitem", { name: "Desk PC turns on Claude Code memory (demo)" }).click();
  await expect(page.getByTestId("claude-memory-changed")).toHaveText("Changed on Desk PC · just now");
  await expect(toggle).toBeChecked();

  // Desk PC turns it off again: the switch follows, and the line still names who.
  await page.getByRole("button", { name: "This space demo controls" }).click();
  await page.getByRole("menuitem", { name: "Desk PC turns off Claude Code memory (demo)" }).click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId("claude-memory-changed")).toHaveText("Changed on Desk PC · just now");
});
