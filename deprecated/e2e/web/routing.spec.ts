import { expect, test, type Locator, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// Routing preferences written elsewhere (the manager agent, the terminal, another device), shown
// with who set them and revertible; and the account every send names (rlx #691 5.4). In the
// browser preview, driven through the demo controls.

async function slackPicker(page: Page): Promise<Locator> {
  const tile = page.getByRole("region", { name: "Slack digest" });
  await tile.getByRole("button", { name: "Slack digest settings" }).click();
  const picker = tile.getByRole("group", { name: "Using account" });
  await expect(picker.getByRole("radio", { name: /^slot 1/ })).toBeVisible();
  return picker;
}

async function pickerMenu(page: Page, picker: Locator, item: string) {
  await picker.getByRole("button", { name: "More for Using account" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test("(a) the manager agent changes Slack's account: one quiet 'Changed …' line, and Undo puts it back", async ({ page }) => {
  await openShell(page);
  const picker = await slackPicker(page);
  await expect(picker.getByTestId("routing-changed")).toHaveCount(0);
  await pickerMenu(page, picker, "The manager agent changes Slack's account (demo)");
  const line = picker.getByTestId("routing-changed");
  await expect(line).toHaveText("Changed in the terminal · “manager agent” · just now · Undo");
  // The saved line names the choice, never the chooser (a self-declared client isn't an identity).
  await expect(picker.getByText("For Slack: Team workspace (slot 2).")).toBeVisible();
  await line.getByRole("button", { name: "Undo the change to Slack" }).click();
  await expect(page.getByText("Put back. Nothing was sent.")).toBeVisible();
  await expect(line).toHaveCount(0);
  await expect(picker.getByText(/chose/)).toHaveCount(0);

  // Another device, then the terminal: each says who, vouched-first.
  await pickerMenu(page, picker, "Desk PC changes Slack's account (demo)");
  await expect(line).toHaveText(/^Changed on Desk PC · just now · Undo$/);
  await pickerMenu(page, picker, "The terminal forgets Slack's choice (demo)");
  await expect(line).toHaveText(/^Changed in the terminal · “rlx TUI” · just now · Undo$/);
});

test("(a) a space's account changed by the manager agent: the same one quiet line, and Undo", async ({ page }) => {
  await openShell(page);
  const picker = await slackPicker(page);
  await pickerMenu(page, picker, "The manager agent sets space acme's account (demo)");
  const line = picker.getByTestId("routing-spaces-changed");
  await expect(line).toHaveText("Space acme changed in the terminal · “manager agent” · just now · Undo");
  await line.getByRole("button", { name: "Undo the change to space acme" }).click();
  await expect(page.getByText("Put back. Nothing was sent.")).toBeVisible();
  await expect(line).toHaveCount(0);
});

test("(b) Routing history lists who, when and from → to, and each entry reverts", async ({ page }) => {
  await openShell(page);
  const picker = await slackPicker(page);
  await pickerMenu(page, picker, "The manager agent changes Slack's account (demo)");
  await pickerMenu(page, picker, "The manager agent sets space acme's account (demo)");
  await pickerMenu(page, picker, "Routing history");
  const dialog = page.getByRole("dialog", { name: "Routing history" });
  const entries = dialog.getByTestId("routing-history-entry");
  await expect(entries).toHaveCount(2);
  await expect(entries.nth(0)).toContainText("In the terminal · “manager agent” · just now");
  await expect(entries.nth(0)).toContainText("Space acme: no choice → slot 1");
  await expect(entries.nth(1)).toContainText("Slack: ask each time → Team workspace (slot 2)");
  // The older entry reverts its own change only.
  await entries.nth(1).getByRole("button", { name: /^Revert: Slack/ }).click();
  await expect(page.getByText("Put back. Nothing was sent.")).toBeVisible();
  await expect(entries).toHaveCount(3);
  await expect(entries.nth(0)).toContainText(/^You · just now/);
  await expect(entries.nth(0)).toContainText("Slack: Team workspace (slot 2) → ask each time");
  await page.keyboard.press("Escape");
  await expect(picker.getByText(/For Slack:/)).toHaveCount(0);
});

test("(b) an entry changed since asks before it reverts", async ({ page }) => {
  await openShell(page);
  const picker = await slackPicker(page);
  await pickerMenu(page, picker, "The manager agent changes Slack's account (demo)");
  await pickerMenu(page, picker, "Desk PC changes Slack's account (demo)");
  await pickerMenu(page, picker, "Routing history");
  const dialog = page.getByRole("dialog", { name: "Routing history" });
  const older = dialog.getByTestId("routing-history-entry").nth(1);
  await older.getByRole("button", { name: /^Revert: Slack/ }).click();
  await expect(older.getByTestId("routing-history-ask")).toContainText("Changed since on Desk PC, just now. Reverting puts this back over that.");
  await older.getByRole("button", { name: "Keep the newer one" }).click();
  await expect(older.getByTestId("routing-history-ask")).toHaveCount(0);
  await older.getByRole("button", { name: /^Revert: Slack/ }).click();
  await older.getByRole("button", { name: "Revert anyway" }).click();
  await expect(page.getByText("Put back. Nothing was sent.")).toBeVisible();
  await expect(dialog.getByTestId("routing-history-entry").nth(0)).toContainText(/^You · just now/);
  await expect(dialog.getByTestId("routing-history-entry").nth(0)).toContainText("Slack: Team workspace (slot 1) → ask each time");
});

test("(c) every send card names its account: Pending, Approvals and the chat draft", async ({ page }) => {
  await openShell(page);
  const nav = page.getByRole("navigation", { name: "Navigation" });
  await nav.getByRole("button", { name: /^Pending on you/ }).click();
  // The held #launch post goes out on the run's own account; the app's draft on Auto's route.
  const launch = page.getByTestId("pending-card").filter({ hasText: "Post in #launch" });
  await expect(launch.getByTestId("send-account")).toHaveText("From slot 1 · Slack (Team workspace)");
  for (const card of await page.getByTestId("pending-card").filter({ has: page.getByTestId("send-account") }).all()) {
    await expect(card.getByTestId("send-account")).toHaveText(/^From slot \d · \S/);
  }
  await nav.getByRole("button", { name: /^Approvals/ }).click();
  const drafts = page.getByTestId("drafts").locator("li");
  await expect(drafts.first().getByTestId("send-account")).toHaveText(/^From slot \d · /);
  await expect(drafts.first().getByRole("button", { name: /Approve and send/ })).toBeEnabled();
  // The chat's draft card names it too: the Start of day agent's drafted reply (Gmail).
  await page.getByRole("button", { name: "Manager, setup assistant" }).click();
  await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("button", { name: "Dashboard" }).click();
  await page.getByRole("region", { name: "Start of day" }).getByRole("button", { name: /Simulate 9:00/ }).click();
  await page.getByRole("alert", { name: "Notification: Start of day" }).getByRole("button", { name: "Open" }).click();
  await expect(page.getByTestId("messages").getByTestId("email-draft-card").first().getByTestId("send-account")).toHaveText(/^From slot \d · Gmail/);
});

/** Gmail on Auto, and the Start of day agent's drafted reply open in its chat. */
async function autoDraft(page: Page): Promise<Locator> {
  const nav = page.getByRole("navigation", { name: "Navigation" });
  await nav.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("group", { name: "Gmail" }).getByRole("radio", { name: "Auto" }).click();
  await page.getByLabel("Type AUTO to confirm").fill("AUTO");
  await page.getByRole("button", { name: "Turn on Auto" }).click();
  await page.getByRole("button", { name: "Manager, setup assistant" }).click();
  await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("button", { name: "Dashboard" }).click();
  await page.getByRole("region", { name: "Start of day" }).getByRole("button", { name: /Simulate 9:00/ }).click();
  await page.getByRole("alert", { name: "Notification: Start of day" }).getByRole("button", { name: "Open" }).click();
  return page.getByTestId("messages").getByTestId("email-draft-card").first();
}

test("(c) the manager agent moves a send's account during Auto's hold: nothing is sent; Send now sends it once, on the new account", async ({ page }) => {
  test.setTimeout(90_000);
  await openShell(page);
  const draft = await autoDraft(page);
  await expect(draft.getByTestId("send-account")).toHaveText("From slot 2 · Gmail");
  await draft.getByRole("button", { name: /Send/ }).click();
  await expect(draft.getByText("Sending in 10 seconds. You can undo.")).toBeVisible();
  // During the hold, the manager agent routes Gmail to slot 1.
  const nav = page.getByRole("navigation", { name: "Navigation" });
  await nav.getByRole("button", { name: /^Pending on you/ }).click();
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: "The manager agent changes a held send's account (demo)" }).click();
  const card = page.getByTestId("pending-card").filter({ has: page.getByTestId("pending-stale").filter({ hasText: "The account changed since you pressed Send" }) });
  await expect(card).toHaveCount(1, { timeout: 20_000 });
  await expect(card.getByTestId("pending-stale")).toHaveText("The account changed since you pressed Send · confirm to send now");
  await expect(card.getByTestId("send-account")).toHaveText("From slot 1 · Gmail");
  // Nothing went out.
  await nav.getByRole("button", { name: /^Approvals/ }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByTestId("activity").locator("li")).toHaveCount(1);

  // The chat's card says the same, and its Send now is the one primary.
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Start of day/ }).click();
  await expect(draft.getByTestId("draft-account-changed")).toHaveText("The account changed since you pressed Send · confirm to send now");
  await expect(draft.getByTestId("send-account")).toHaveText("From slot 1 · Gmail");
  await draft.getByRole("button", { name: "Send now" }).click();
  await expect(draft.getByText("Sent", { exact: true })).toBeVisible();
  await expect(draft.getByTestId("sent-account")).toHaveText("From slot 1 · Gmail");

  // Sent exactly once, on slot 1, and Activity records it.
  await nav.getByRole("button", { name: /^Approvals/ }).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  const activity = page.getByTestId("activity").locator("li");
  await expect(activity).toHaveCount(2);
  await expect(activity.first().getByTestId("activity-meta")).toContainText("From slot 1 · Gmail · approved by owner");
});
