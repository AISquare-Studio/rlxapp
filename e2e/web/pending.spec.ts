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

test("follows a send approval only from another paired app device; the terminal's Approve sends nothing, nor does its Discard", async ({ page }) => {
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

// ---- Auto and standing approvals take the host's claim; a stale approval waits (rlx #691 6.3) ----

const demo = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name }).click();
};
const card = (page: Page, title: string) => page.getByTestId("pending-card").filter({ has: page.locator("strong", { hasText: new RegExp(`^${title}$`) }) });
const sentTo = (page: Page, destination: string) => page.getByTestId("activity").locator("strong", { hasText: new RegExp(`^To ${destination}$`) });

/** Gmail's send safety to Auto, through its risk dialog. */
async function gmailAuto(page: Page) {
  await nav(page).getByRole("button", { name: "Settings" }).click();
  await page.getByRole("group", { name: "Gmail" }).getByRole("radio", { name: "Auto" }).click();
  await page.getByLabel("Type AUTO to confirm").fill("AUTO");
  await page.getByRole("button", { name: "Turn on Auto" }).click();
  await expect(page.getByText("Auto is on: messages to Gmail send after a 10-second hold.")).toBeVisible();
}

/**
 * The Start of day agent's drafted reply to Finance Team (Gmail), in its channel: the manager
 * schedules the agent, and its 9:00 run drafts the reply. Its card's Send goes through the gate.
 */
async function startOfDayDraft(page: Page) {
  await page.getByRole("button", { name: "Manager, setup assistant" }).click();
  await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("button", { name: "Dashboard" }).click();
  await page.getByRole("region", { name: "Start of day" }).getByRole("button", { name: /Simulate 9:00/ }).click();
  await page.getByRole("alert", { name: "Notification: Start of day" }).getByRole("button", { name: "Open" }).click();
  return page.getByTestId("messages").getByTestId("email-draft-card").first();
}

/** Sends a draft card under Auto: it is held 10 seconds, with Undo. */
async function sendHeld(draft: ReturnType<Page["getByTestId"]>) {
  await draft.getByRole("button", { name: /Send/ }).click();
  await expect(draft.getByText("Sending in 10 seconds. You can undo.")).toBeVisible();
}

/** The activity log's sends to Finance Team: the seed has one already. */
const toFinance = (page: Page) => sentTo(page, "Finance Team");

test("(a) Auto claims the send at the host, sends it once by its rule, and the person confirms what it sent", async ({ page }) => {
  test.setTimeout(60_000);
  await openShell(page);
  await gmailAuto(page);
  const draft = await startOfDayDraft(page);
  await expect(count(page)).toHaveText("8");
  await sendHeld(draft);
  // After the 10-second hold: claimed at the host, then sent once.
  await expect(draft.getByText("Sent", { exact: true })).toBeVisible({ timeout: 20_000 });

  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  // Not waiting on a decision any more, so not counted; it stays for the person to see.
  await expect(count(page)).toHaveText("7");
  await expect(card(page, "To Finance Team")).toHaveCount(0);
  const sent = page.getByTestId("pending-sent").getByTestId("sent-card");
  await expect(sent).toHaveCount(1);
  await expect(sent.getByTestId("sent-line")).toHaveText(/^Sent by Auto · (just now|1 min ago)$/);
  await sent.getByRole("button", { name: "OK" }).click();
  await expect(page.getByTestId("pending-sent")).toHaveCount(0);
  await page.getByTestId("pending-answered").locator("summary").click();
  await expect(page.getByTestId("answered-delivery").filter({ hasText: "Sent by Auto" })).toHaveCount(1);

  // Exactly once: the seed's earlier send to Finance Team, and this one.
  await nav(page).getByRole("button", { name: "Approvals" }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(toFinance(page)).toHaveCount(2);
});

test("(b) a Discard on another device during Auto's hold wins: nothing is sent", async ({ page }) => {
  test.setTimeout(60_000);
  await openShell(page);
  await gmailAuto(page);
  // Desk PC decides the two older approvals first, so the new draft is next in line.
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await demo(page, "Approve on another device (demo)");
  await demo(page, "Discard on another device (demo)");
  await expect(count(page)).toHaveText("5");
  const draft = await startOfDayDraft(page);
  await expect(count(page)).toHaveText("6");
  await sendHeld(draft);
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await demo(page, "Discard on another device (demo)");
  await expect(count(page)).toHaveText("5");
  await page.getByTestId("pending-answered").locator("summary").click();
  await expect(page.getByTestId("answered-decided").first()).toHaveText("Discarded on Desk PC");
  // Past the hold: the claim found the item closed, so nothing went to Finance Team.
  await page.waitForTimeout(11_000);
  await expect(page.getByTestId("pending-sent")).toHaveCount(0);
  await nav(page).getByRole("button", { name: "Approvals" }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(toFinance(page)).toHaveCount(1);
});

test("(c) an approval from yesterday isn't sent: it asks for a fresh confirm, which only this app gives", async ({ page }) => {
  await openShell(page);
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  // Desk PC approved the denied post a day and a minute ago, while this app wasn't looking.
  await demo(page, "Approve on another device yesterday (demo)");
  const post = card(page, "Post in #launch");
  await expect(post.getByTestId("pending-stale")).toHaveText("Approved yesterday on Desk PC · confirm to send now");
  await expect(count(page)).toHaveText("7");
  const sendNow = post.getByRole("button", { name: "Send now" });
  await expect(sendNow).toHaveClass(/button--primary/);

  // The terminal can't confirm it: rlxd tells it to approve in rlx.app, and nothing is sent.
  await demo(page, "Approve in the terminal (demo)");
  await expect(page.getByText("The terminal was told to approve in rlx.app. Nothing was sent.")).toBeVisible();
  await expect(post.getByTestId("pending-stale")).toBeVisible();

  await sendNow.click();
  await expect(post).toHaveCount(0);
  await expect(count(page)).toHaveText("6");
  await page.getByTestId("pending-answered").locator("summary").click();
  await expect(page.getByTestId("answered-decided")).toHaveText(["Approved on Work laptop"]);
  await nav(page).getByRole("button", { name: "Approvals" }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(sentTo(page, "#launch")).toHaveCount(1);
});

test("(c) a draft held over a day under Auto isn't sent: its card and Pending say so, and Send now sends it once", async ({ page }) => {
  test.setTimeout(60_000);
  await openShell(page);
  await gmailAuto(page);
  const draft = await startOfDayDraft(page);
  await sendHeld(draft);
  // The app slept through the hold: by the host's clock a day passed before Auto's claim.
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await demo(page, "Skip ahead a day (demo)");
  const finance = card(page, "To Finance Team");
  await expect(finance.getByTestId("pending-stale")).toHaveText("Held over a day under Auto · confirm to send now", { timeout: 20_000 });
  const sendNow = finance.getByRole("button", { name: "Send now" });
  await expect(sendNow).toHaveClass(/button--primary/);

  // The draft's own card says it once, quietly; Send there doesn't hold it again.
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Start of day/ }).click();
  const again = page.getByTestId("messages").getByTestId("email-draft-card").first();
  await expect(again.getByTestId("draft-held-over-a-day")).toHaveText("Held over a day under Auto: confirm it in Pending on you to send it.");
  await again.getByRole("button", { name: /Send/ }).click();
  await expect(page.getByText("This draft waited over a day. Confirm it in Pending on you to send it.")).toBeVisible();
  await expect(again.getByText("Sending in 10 seconds. You can undo.")).toHaveCount(0);

  // Send now is the person's confirm: sent exactly once.
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await sendNow.click();
  await expect(finance).toHaveCount(0);
  await nav(page).getByRole("button", { name: "Approvals" }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(toFinance(page)).toHaveCount(2);
});
