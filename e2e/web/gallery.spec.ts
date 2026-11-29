import { test, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// The PR's screenshot gallery: every screen in the rlx theme and in rlx light.
// Runs only with GALLERY=1 (`npm run gallery`); writes docs/gallery/<theme>-<screen>.png.
test.skip(!process.env.GALLERY, "set GALLERY=1 to capture the gallery");

const shot = (page: Page, name: string) => page.screenshot({ path: `docs/gallery/${name}.png` });

for (const theme of ["dark", "light"] as const) {
  const label = theme === "dark" ? "rlx" : "rlx-light";

  test(`onboarding in ${label}`, async ({ page }) => {
    await openShell(page, { theme, onboarded: false });
    await page.getByRole("button", { name: "Get started" }).waitFor();
    await shot(page, `${label}-01-welcome`);
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByText("Signed out", { exact: true }).click();
    await shot(page, `${label}-02-claude-code`);
    await page.getByText("Signed in", { exact: true }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await shot(page, `${label}-03-name-your-agent`);
    await page.getByRole("button", { name: "Continue" }).click();
    await shot(page, `${label}-04-done`);
  });

  test(`main screens in ${label}`, async ({ page }) => {
    await openShell(page, { theme, devMode: true });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await page.locator('iframe[title="Open pull requests"]').waitFor();
    await page.waitForTimeout(800);
    await shot(page, `${label}-05-home`);
    await nav.getByRole("button", { name: "Agents", exact: true }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-06-agents`);
    await page.getByRole("button", { name: "More actions for Meetings agent" }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await page.getByRole("dialog", { name: "Edit Meetings agent" }).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-07-agent-edit`);
    await page.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Manager, setup assistant" }).click();
    await shot(page, `${label}-08-manager`);
    await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByTestId("proposal-card").waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-09-manager-proposal`);
    await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-10-manager-confirmed`);

    await page.getByRole("button", { name: "Dashboard" }).click();
    await page.getByRole("region", { name: "Start of day" }).getByRole("button", { name: /Simulate 9:00/ }).click();
    await page.getByRole("alert", { name: "Notification: Start of day" }).waitFor();
    await page.waitForTimeout(400);
    await shot(page, `${label}-11-home-briefing-notification`);
    await page.getByRole("alert").getByRole("button", { name: "Open" }).click();
    await page.waitForTimeout(400);
    await page.getByTestId("messages").evaluate((el) => el.scrollTo(0, 0));
    await shot(page, `${label}-12-start-of-day-channel`);
    await page.getByTestId("needs-context-card").scrollIntoViewIfNeeded();
    await shot(page, `${label}-13-draft-and-needs-context`);
    await page.getByTestId("needs-context-card").getByRole("button", { name: "I'm free Tuesday at 11:00 or Wednesday at 15:00" }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-14-needs-context-answered`);

    await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Slack agent/ }).click();
    await page.getByLabel("Message Slack agent").fill("What needs me today?");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForTimeout(1200);
    await shot(page, `${label}-15-agent-channel`);

    await page.getByRole("button", { name: "Dashboard" }).click();
    await page.getByRole("button", { name: /Ask Nova to make a widget/ }).first().click();
    await page.getByRole("button", { name: "Make it" }).click();
    await page.getByRole("button", { name: "Add to Home" }).waitFor();
    await shot(page, `${label}-16-ask-agent-widget`);
    await page.getByRole("button", { name: "Close" }).click();

    await nav.getByRole("button", { name: /^Approvals/ }).click();
    await shot(page, `${label}-17-approvals-drafts`);
    await page.getByRole("tab", { name: /Standing approvals/ }).click();
    await shot(page, `${label}-18-approvals-standing`);
    await page.getByRole("tab", { name: /Activity/ }).click();
    await shot(page, `${label}-19-approvals-activity`);
    await nav.getByRole("button", { name: "Settings" }).click();
    await shot(page, `${label}-20-settings`);
    const slack = page.getByRole("group", { name: "Slack" });
    await slack.getByText("Auto", { exact: true }).click();
    await page.getByRole("dialog", { name: "Turn on Auto for Slack?" }).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-21-settings-auto-risk`);
    await page.getByRole("button", { name: "Keep drafts" }).click();

    await nav.getByRole("button", { name: "Developer" }).click();
    await page.waitForTimeout(1500);
    await shot(page, `${label}-22-dev-runs`);
    await page.getByRole("region", { name: "Running" }).getByRole("button").first().click();
    await page.waitForTimeout(2500);
    await shot(page, `${label}-23-dev-run-log`);
    for (const [name, file] of [
      ["Fleet", "24-dev-fleet"],
      ["Board", "25-dev-board"],
      ["Panes", "26-dev-panes"],
    ] as const) {
      await page.getByRole("tab", { name }).click();
      await page.waitForTimeout(name === "Panes" ? 3000 : 300);
      await shot(page, `${label}-${file}`);
    }
    await page.getByRole("button", { name: "About rlx" }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-27-about`);
    await page.keyboard.press("Escape");

    await nav.getByRole("button", { name: "Dashboard" }).click();
    const tile = page.getByRole("region", { name: "Open pull requests" });
    await page.frameLocator('iframe[title="Open pull requests"]').locator(".row").first().waitFor();
    await page.waitForTimeout(300);
    // The tile itself (an element shot scrolls it into view): the frame must show the theme through it.
    await tile.screenshot({ path: `docs/gallery/${label}-28-agent-widget-tile.png` });
  });

  test(`Slack digest tile in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const tile = page.getByRole("region", { name: "Slack digest" });
    await tile.getByText(/Priya Shah/).first().waitFor();
    await page.waitForTimeout(400);
    await tile.screenshot({ path: `docs/gallery/${label}-30-slack-digest.png` });
    // An item with keyboard focus: its channel, time, reason and Draft reply show.
    await tile.locator(".feed__item--needs-you").first().focus();
    await page.waitForTimeout(300);
    await tile.screenshot({ path: `docs/gallery/${label}-31-slack-digest-focused.png` });
  });

  test(`Pending on you in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await page.getByTestId("pending-count").filter({ hasText: "7" }).waitFor();
    // The entry's right-click menu, with the unread dot and the count.
    await page.getByTestId("pending-link").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Mute" }).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-32-pending-entry-menu`);
    await page.keyboard.press("Escape");

    await nav.getByRole("button", { name: /^Pending on you/ }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-33-pending`);
    // A suggested answer with keyboard focus (Tab from the card's ⋯): its description shows beside the answers.
    const blocked = page.getByTestId("pending-card").filter({ hasText: "Billing export is blocked" });
    await blocked.getByRole("button", { name: "More actions for Billing export is blocked" }).focus();
    await page.keyboard.press("Tab");
    await blocked.getByRole("button", { name: "Semicolon" }).waitFor();
    await page.waitForTimeout(200);
    await shot(page, `${label}-34-pending-focus`);
    await page.keyboard.press("Enter");
    await page.getByTestId("pending-count").filter({ hasText: "6" }).waitFor();

    const assumed = page.getByTestId("pending-assumed");
    await assumed.scrollIntoViewIfNeeded();
    await page.getByTestId("pending-answered").locator("summary").click();
    await page.locator("main").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.waitForTimeout(300);
    await shot(page, `${label}-35-pending-assumed-and-answered`);
    await assumed.getByRole("button", { name: "Change" }).click();
    await page.waitForTimeout(200);
    await shot(page, `${label}-36-pending-change`);

    await nav.getByRole("button", { name: "Settings" }).click();
    await page.locator("#pending").scrollIntoViewIfNeeded();
    await page.getByRole("switch", { name: /^Pending on you/ }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-37-settings-pending-off`);
  });

  test(`Using account in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const slack = page.getByRole("region", { name: "Slack digest" });
    const settings = slack.getByRole("button", { name: "Slack digest settings" });
    const demo = async (item: string) => {
      await settings.click();
      await slack.getByRole("button", { name: "Account demos" }).click();
      await page.getByRole("menuitem", { name: item }).click();
      await settings.click();
    };
    await slack.getByText(/Priya Shah/).first().waitFor();
    await settings.click();
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-32-slack-using-account.png` });
    // A broken account's row with keyboard focus: its label and headroom show.
    await slack.getByRole("button", { name: "Connect Slack on slot 2" }).focus();
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-33-slack-using-account-focused.png` });
    await settings.click();

    const linear = page.getByRole("region", { name: "Linear" });
    await linear.getByTestId("account-notice").waitFor();
    await linear.screenshot({ path: `docs/gallery/${label}-34-linear-no-account.png` });

    await demo("Slot 1 reaches its limit (demo)");
    await slack.getByTestId("account-notice").waitFor();
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-35-slack-limited.png` });

    await demo("Slack on a second workspace (demo)");
    await slack.getByText(/connected on two workspaces/).waitFor();
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-36-slack-two-workspaces.png` });
    await slack.getByRole("button", { name: "Team workspace (slot 1)" }).click();
    await settings.click();
    await slack.getByText(/For Slack, Auto uses/).waitFor();
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-37-slack-saved-preference.png` });

    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Agents", exact: true }).click();
    await page.getByRole("button", { name: "More actions for GTM agent" }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await page.getByRole("dialog", { name: "Edit GTM agent" }).getByText(/^Using account ·/).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-38-agent-edit-using-account`);
  });

  test(`one notice per cause across a screen in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    await page.getByRole("button", { name: "Manager, setup assistant" }).click();
    await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const proposal = page.getByTestId("proposal-card");
    await proposal.getByText(/^Using account ·/).click();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-42-proposal-using-account`);
    await proposal.getByRole("button", { name: "Confirm" }).click();
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await nav.getByRole("button", { name: "Agents", exact: true }).click();
    await page.getByRole("button", { name: "More actions for Start of day" }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const edit = page.getByRole("dialog", { name: "Edit Start of day" });
    await edit.getByText(/^Using account ·/).click();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-41-edit-start-of-day-using-account`);
    await edit.getByRole("button", { name: "Cancel" }).click();
    const slack = page.getByRole("region", { name: "Slack digest" });
    const demo = async (item: string) => {
      await nav.getByRole("button", { name: "Dashboard" }).click();
      await slack.getByRole("button", { name: "Slack digest settings" }).click();
      await slack.getByRole("button", { name: "Account demos" }).click();
      await page.getByRole("menuitem", { name: item }).click();
      await slack.getByRole("button", { name: "Slack digest settings" }).click();
    };
    await demo("Slot 1 reaches its limit (demo)");
    await page.getByRole("region", { name: "Start of day" }).getByTestId("account-notice").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-39-home-limited`);
    await demo("Slack on a second workspace (demo)");
    await nav.getByRole("button", { name: "Agents", exact: true }).click();
    await page.getByTestId("agent-row-slack-agent").getByTestId("account-notice").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-40-agents-two-workspaces`);
    // A saved choice whose account loses its sign-in: Slack's runs wait for it. Start of day has
    // the notice; the digest, the quiet line.
    await page.getByTestId("agent-row-slack-agent").getByRole("button", { name: "Other workspace (slot 3)" }).click();
    await demo("Back to the measured accounts (demo)");
    await slack.getByTestId("account-hold").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-43-home-saved-choice-needs-sign-in`);
  });

  test(`settings with Developer mode off in ${label}`, async ({ page }) => {
    await openShell(page, { theme, devMode: false });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    await page.locator("#service").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot(page, `${label}-29-settings-service-developer-off`);
  });
}
