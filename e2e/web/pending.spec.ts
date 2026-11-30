import { expect, test, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// "Pending on you" in the browser preview, on the FakeEngine's seed: 7 open items.

const nav = (page: Page) => page.getByRole("navigation", { name: "Navigation" });
const count = (page: Page) => page.getByTestId("pending-count");
const dot = (page: Page) => page.getByTestId("pending-dot");

test("answers cards by keyboard alone, with a visible focus ring", async ({ page }) => {
  await openShell(page);
  await expect(count(page)).toHaveText("7");
  await nav(page).getByRole("button", { name: /^Pending on you/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Pending on you" })).toBeVisible();

  // Tab from the section's heading into the first card, to a suggested answer.
  await page.getByRole("heading", { level: 2, name: "Waiting on you" }).focus();
  const first = page.getByTestId("pending-card").first();
  const title = await first.locator("strong").first().textContent();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    if (await first.getByRole("group").getByRole("button").first().evaluate((el) => el === document.activeElement)) break;
  }
  const answer = first.getByRole("group").getByRole("button").first();
  await expect(answer).toBeFocused();
  const ring = await answer.evaluate((el) => getComputedStyle(el));
  expect(ring.outlineStyle).toBe("solid");
  expect(parseFloat(ring.outlineWidth)).toBeGreaterThanOrEqual(2);

  await page.keyboard.press("Enter");
  await expect(count(page)).toHaveText("6");
  await expect(page.getByTestId("pending-card").filter({ hasText: title ?? "" })).toHaveCount(0);
  // The keyboard moves on to the next card's first answer, not back to the page (nor to its ⋯).
  await expect(page.getByTestId("pending-card").first().locator(".pending-answers button, .pending-answers input").first()).toBeFocused();

  // Free text, typed and sent with Enter.
  const next = page.getByTestId("pending-card").first();
  await next.getByRole("textbox").focus();
  await page.keyboard.type("Let's talk about it tomorrow");
  await page.keyboard.press("Enter");
  await expect(count(page)).toHaveText("5");
});

test("the dot: closed-section arrivals light it, opening clears it, another device clears it, Mute hides it", async ({ page }) => {
  await openShell(page);
  await expect(dot(page)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-os-badge", "dot");

  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(dot(page)).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-os-badge", "none");

  // A new item while the section is open: no dot.
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: "A new item arrives (demo)" }).click();
  await expect(count(page)).toHaveText("8");
  await expect(dot(page)).toHaveCount(0);

  // Closed: the dot; opened on another device: cleared.
  await nav(page).getByRole("button", { name: "Dashboard" }).click();
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "A new item arrives (demo)" }).click();
  await expect(dot(page)).toBeVisible();
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Opened on another device (demo)" }).click();
  await expect(dot(page)).toHaveCount(0);

  // Muted: no dot for what arrives, and the list still has it.
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mute" }).click();
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "A new item arrives (demo)" }).click();
  await expect(count(page)).toHaveText("10");
  await expect(dot(page)).toHaveCount(0);
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unmute" }).click();
  await page.getByTestId("pending-link").click({ button: "right" });
  await page.getByRole("menuitem", { name: "A new item arrives (demo)" }).click();
  await expect(dot(page)).toBeVisible();
});

test("the off switch hides the badge, the section and the cards, and brings them back; the window never scrolls", async ({ page }) => {
  await openShell(page);
  await expect(count(page)).toHaveText("7");
  await nav(page).getByRole("button", { name: "Settings" }).click();
  await page.locator("#pending").scrollIntoViewIfNeeded();
  const toggle = page.getByRole("switch", { name: /^Pending on you/ });
  await toggle.click();
  await expect(nav(page).getByRole("button", { name: /^Pending on you/ })).toHaveCount(0);
  await expect(count(page)).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-os-badge", "none");
  // A switch's hidden checkbox sits in its label: focusing it scrolls the settings, not the window.
  expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(0);
  await expect(page.getByRole("navigation", { name: "Navigation" })).toBeInViewport();

  // Home has no Pending line: with Pending off it keeps its own fold, as before Pending existed.
  await nav(page).getByRole("button", { name: "Dashboard" }).click();
  await expect(page.getByRole("button", { name: /waiting on you$/ })).toHaveCount(0);
  await expect(page.getByTestId("needs-you")).toContainText(/^Needs you ·/);
  await nav(page).getByRole("button", { name: "Settings" }).click();
  await page.getByRole("switch", { name: /^Pending on you/ }).click();
  await expect(count(page)).toHaveText("7");
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(page.getByTestId("pending-card")).toHaveCount(7);
});

test("follows a send approval only from another paired app device; the terminal's Approve sends nothing, nor does its Discard (hub ruling 3)", async ({ page }) => {
  await openShell(page);
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(count(page)).toHaveText("7");
  const demo = async (name: string) => {
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name }).click();
  };
  const card = (title: string) => page.getByTestId("pending-card").filter({ has: page.locator("strong", { hasText: new RegExp(`^${title}$`) }) });
  const sentTo = (destination: string) => page.getByTestId("activity").locator("strong", { hasText: new RegExp(`^To ${destination}$`) });

  // (b) The terminal's Approve gets rlxd's not_gate: the card stays, and nothing is sent.
  await demo("Approve in the terminal (demo)");
  await expect(page.getByText("The terminal was told to approve in rlx.app. Nothing was sent.")).toBeVisible();
  await expect(count(page)).toHaveText("7");
  await expect(card("Post in #launch")).toHaveCount(1);

  // (a) Another paired app device approves it: this app sends it.
  await demo("Approve on another device (demo)");
  await expect(count(page)).toHaveText("6");
  await expect(card("Post in #launch")).toHaveCount(0);

  // (c) The terminal discards the held draft: it goes, unsent.
  await demo("Discard in the terminal (demo)");
  await expect(count(page)).toHaveText("5");
  await expect(card("To #launch")).toHaveCount(0);

  // Who decided: one quiet line on each decided approval.
  await page.getByTestId("pending-answered").locator("summary").click();
  await expect(page.getByTestId("answered-decided")).toHaveText(["Discarded in the terminal", "Approved on Desk PC"]);

  // Sent exactly once: the approved post, and never the discarded draft.
  await nav(page).getByRole("button", { name: "Approvals" }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(sentTo("#launch")).toHaveCount(1);
  await expect(page.getByTestId("activity")).toContainText("launch checklist");
  await page.getByRole("tab", { name: "Drafts" }).click();
  await expect(page.getByTestId("drafts").getByText("#launch")).toHaveCount(0);
});
