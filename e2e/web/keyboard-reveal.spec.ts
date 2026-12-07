import { expect, test, type Locator, type Page } from "@playwright/test";
import { openDashboard, openShell } from "./helpers.ts";

// Secondary text hidden behind hover must appear on keyboard focus too (rule-calm-design;
// reviewer #1417 item 4). Each check reaches its target by pressing Tab, never by clicking.

async function tabTo(page: Page, target: Locator, max = 200): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press("Tab");
    const there = await target.evaluate((el) => el === document.activeElement || el.contains(document.activeElement));
    if (there) return;
  }
  throw new Error("Tab never reached the target");
}

test("Dashboard: a declarative widget's interval and mode, and a link's host, show on keyboard focus", async ({ page }) => {
  await openShell(page);
  await openDashboard(page);
  const prs = page.getByRole("region", { name: "Open pull requests" });
  await expect(prs.getByTestId("declarative-body")).toBeVisible();

  // The status line keeps its interval and mode behind a reveal.
  const meta = prs.getByTestId("decl-meta");
  const more = meta.locator(".reveal");
  await expect(more).toHaveCSS("opacity", "0");
  await tabTo(page, meta);
  await expect(more).toHaveCSS("opacity", "1");
  await expect(more).toContainText("silent");

  // Each item is one line; its link's host shows on focus.
  const link = prs.locator(".decl-link").first();
  const host = link.locator(".reveal");
  await expect(host).toHaveCSS("opacity", "0");
  await tabTo(page, link);
  await expect(host).toHaveCSS("opacity", "1");
  await expect(host).toContainText("github.com");
});

test("Ask an agent: the preview's interval and cost show on keyboard focus", async ({ page }) => {
  await openShell(page);
  await openDashboard(page);
  await page.getByRole("button", { name: /Ask an agent to make a widget/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Ask an agent to make a widget" });
  await dialog.getByRole("button", { name: "Make it" }).click();
  const line = dialog.locator(".decl-preview__line");
  await expect(line).toContainText("Drawn by rlx from GitHub");
  // The pointer is still where Make it was: move it off, so only focus can reveal.
  await page.mouse.move(1, 1);
  await expect(line.locator(".reveal")).toHaveCSS("opacity", "0");
  await tabTo(page, line);
  await expect(line.locator(".reveal")).toHaveCSS("opacity", "1");
  await expect(line.locator(".reveal")).toContainText("no Claude usage per refresh");
});
