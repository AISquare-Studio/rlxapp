import { test, type Page } from "@playwright/test";
import { EXAMPLE_SPECS } from "../../src/core/widgetExamples.ts";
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
    await page.getByRole("region", { name: "Open pull requests" }).getByTestId("declarative-body").waitFor();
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
    await tile.getByText("Pricing page: annual toggle").waitFor();
    await page.waitForTimeout(300);
    // The tile itself (an element shot scrolls it into view): now drawn by rlx, no frame.
    await tile.screenshot({ path: `docs/gallery/${label}-28-agent-widget-tile.png` });
  });

  test(`declarative widgets, the Ask flow and Settings › Widgets in ${label}`, async ({ page }) => {
    const widgets = EXAMPLE_SPECS.filter((s) => s.source.kind === "connector").map((spec) => ({ id: `w-${spec.id}`, type: "declarative", spec }));
    await openShell(page, { theme, widgets, os: "macos" });
    // Before Linear is signed in, a preview that reads it waits: its notice has the one primary action.
    await page.getByRole("button", { name: "Add widget" }).click();
    await page.getByRole("dialog", { name: "Add a widget" }).getByRole("button", { name: /^Ask Nova/ }).click();
    const asking = page.getByRole("dialog", { name: "Ask Nova to make a widget" });
    await asking.getByRole("textbox").fill("Today's checklist from Linear");
    await asking.getByRole("button", { name: "Make it" }).click();
    await asking.getByTestId("account-notice").waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-59-ask-widget-held`);
    await asking.getByRole("button", { name: "Close" }).click();
    // Linear needs sign-in on every mock account (task #23): sign it in, so every layout draws.
    await page.getByRole("button", { name: /^Connect Linear on slot/ }).first().click();
    // The pointer leaves the tiles, so no tile's tools show.
    await page.mouse.move(0, 0);
    for (const spec of EXAMPLE_SPECS.filter((s) => s.source.kind === "connector")) {
      const tile = page.getByRole("region", { name: spec.title });
      await tile.getByTestId("declarative-body").waitFor();
      await page.waitForTimeout(150);
      await tile.screenshot({ path: `docs/gallery/${label}-decl-${spec.layout.kind}${spec.layout.kind === "chart" ? `-${spec.layout.chart}` : ""}.png` });
    }
    await page.getByRole("main").evaluate((el) => el.scrollTo(0, 0));
    await page.waitForTimeout(300);
    await shot(page, `${label}-53-home-declarative-widgets`);

    await page.getByRole("button", { name: "Add widget" }).click();
    await page.getByRole("dialog", { name: "Add a widget" }).getByRole("button", { name: /^Ask Nova/ }).click();
    const dialog = page.getByRole("dialog", { name: "Ask Nova to make a widget" });
    await dialog.getByRole("textbox").fill("Today's checklist from Linear");
    await dialog.getByRole("button", { name: "Make it" }).click();
    await dialog.getByTestId("widget-preview").waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-54-ask-widget-preview`);
    await dialog.getByRole("button", { name: "Edit" }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-55-ask-widget-edit`);
    await dialog.getByRole("button", { name: "Close" }).click();

    const nav = page.getByRole("navigation", { name: "Navigation" });
    await nav.getByRole("button", { name: "Settings" }).click();
    await page.locator("#widgets").scrollIntoViewIfNeeded();
    await page.getByTestId("custom-html-why").locator("summary").click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-56-settings-widgets-macos`);
  });

  test(`Custom HTML widgets on Windows and the macOS warning in ${label}`, async ({ page }) => {
    await openShell(page, { theme, os: "windows" });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await nav.getByRole("button", { name: "Settings" }).click();
    await page.locator("#widgets").scrollIntoViewIfNeeded();
    await page.getByRole("switch", { name: "Custom HTML widgets (advanced)" }).check();
    await page.getByTestId("custom-html-explainer").waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-57-settings-widgets-windows-on`);

    await openShell(page, { theme, os: "macos-local" });
    await nav.getByRole("button", { name: "Settings" }).click();
    await page.locator("#widgets").scrollIntoViewIfNeeded();
    await page.getByRole("switch", { name: "Custom HTML widgets (advanced)" }).click();
    await page.getByRole("dialog", { name: "Turn on Custom HTML widgets?" }).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-58-settings-widgets-macos-warning`);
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
    await assumed.getByRole("button", { name: "Cancel" }).click();

    // Who decided: another paired app device approves the denied write, and the
    // terminal discards the held draft. Each decided approval shows one quiet line.
    const demo = async (name: string, left: string) => {
      await page.getByRole("button", { name: "More actions for Pending on you" }).click();
      await page.getByRole("menuitem", { name }).click();
      await page.getByTestId("pending-count").filter({ hasText: left }).waitFor();
    };
    await demo("Approve on another device (demo)", "5");
    await demo("Discard in the terminal (demo)", "4");
    // The earlier answer's toast has gone (they last 4.5 s), as in the before shot.
    await page.locator(".toast").first().waitFor({ state: "detached", timeout: 6000 });
    await page.locator("main").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.waitForTimeout(300);
    await shot(page, `${label}-53-pending-who-decided`);

    await nav.getByRole("button", { name: "Settings" }).click();
    await page.locator("#pending").scrollIntoViewIfNeeded();
    await page.getByRole("switch", { name: /^Pending on you/ }).click();
    await page.waitForTimeout(300);
    await shot(page, `${label}-37-settings-pending-off`);
  });

  test(`a stale approval and a send by Auto in ${label}`, async ({ page }) => {
    test.setTimeout(90_000);
    await openShell(page, { theme });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await nav.getByRole("button", { name: /^Pending on you/ }).click();
    // Desk PC approved the denied post a day and a minute ago: too old to send unseen.
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name: "Approve on another device yesterday (demo)" }).click();
    const stale = page.getByTestId("pending-card").filter({ has: page.getByTestId("pending-stale") });
    await stale.waitFor();
    await stale.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot(page, `${label}-68-pending-stale-approval`);

    // Auto sends the Start of day agent's drafted reply: it waits in Pending for the person to see.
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
    const draft = page.getByTestId("messages").getByTestId("email-draft-card").first();
    await draft.getByRole("button", { name: /Send/ }).click();
    await draft.getByText("Sent", { exact: true }).waitFor({ timeout: 20_000 });
    await nav.getByRole("button", { name: /^Pending on you/ }).click();
    const sent = page.getByTestId("pending-sent");
    await sent.waitFor();
    await page.locator(".toast").first().waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
    await sent.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot(page, `${label}-69-pending-sent-by-auto`);
  });

  test(`a draft held over a day under Auto in ${label}`, async ({ page }) => {
    test.setTimeout(90_000);
    await openShell(page, { theme });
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
    await page.getByTestId("messages").getByTestId("email-draft-card").first().getByRole("button", { name: /Send/ }).click();
    // The app slept through Auto's hold: a day passed by the host's clock.
    await nav.getByRole("button", { name: /^Pending on you/ }).click();
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name: "Skip ahead a day (demo)" }).click();
    await page.getByTestId("pending-stale").filter({ hasText: "under Auto" }).waitFor({ timeout: 20_000 });
    await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Start of day/ }).click();
    const draft = page.getByTestId("messages").getByTestId("email-draft-card").first();
    await draft.getByTestId("draft-held-over-a-day").waitFor();
    await page.locator(".toast").first().waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
    await draft.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await shot(page, `${label}-70-chat-draft-held-over-a-day`);
  });

  // Routing written elsewhere, shown with who set it, revertible; and the account a send names.
  test(`routing changes and the send's account in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const slack = page.getByRole("region", { name: "Slack digest" });
    await slack.getByText(/Priya Shah/).first().waitFor();
    await slack.getByRole("button", { name: "Slack digest settings" }).click();
    const picker = slack.getByRole("group", { name: "Using account" });
    const menu = async (item: string) => {
      await picker.getByRole("button", { name: "More for Using account" }).click();
      await page.getByRole("menuitem", { name: item }).click();
    };
    await menu("The manager agent changes Slack's account (demo)");
    await picker.getByTestId("routing-changed").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-71-slack-changed-by.png` });

    // A space's account, changed by the manager agent: the same one quiet line.
    await menu("The manager agent sets space acme's account (demo)");
    await picker.getByTestId("routing-spaces-changed").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await slack.screenshot({ path: `docs/gallery/${label}-74-slack-space-changed-by.png` });

    await menu("Routing history");
    await page.getByRole("dialog", { name: "Routing history" }).getByTestId("routing-history-entry").nth(1).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-72-routing-history`);
    await page.keyboard.press("Escape");

    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: /^Pending on you/ }).click();
    const launch = page.getByTestId("pending-card").filter({ hasText: "Post in #launch" });
    await launch.getByTestId("send-account").waitFor();
    await launch.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await shot(page, `${label}-73-pending-send-account`);
  });

  test(`a send's account changed during Auto's hold in ${label}`, async ({ page }) => {
    test.setTimeout(90_000);
    await openShell(page, { theme });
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
    const draft = page.getByTestId("messages").getByTestId("email-draft-card").first();
    await draft.getByRole("button", { name: /Send/ }).click();
    // During the hold, the manager agent routes Gmail to another account: nothing is sent.
    await nav.getByRole("button", { name: /^Pending on you/ }).click();
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name: "The manager agent changes a held send's account (demo)" }).click();
    const card = page.getByTestId("pending-card").filter({ has: page.getByTestId("pending-stale").filter({ hasText: "The account changed" }) });
    await card.waitFor({ timeout: 20_000 });
    await page.locator(".toast").first().waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
    await card.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await shot(page, `${label}-75-pending-account-changed`);

    await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Start of day/ }).click();
    await draft.getByTestId("draft-account-changed").waitFor();
    await draft.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await shot(page, `${label}-76-chat-account-changed`);
  });

  test(`the routing history asks before an older revert in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const slack = page.getByRole("region", { name: "Slack digest" });
    await slack.getByText(/Priya Shah/).first().waitFor();
    await slack.getByRole("button", { name: "Slack digest settings" }).click();
    const picker = slack.getByRole("group", { name: "Using account" });
    const menu = async (item: string) => {
      await picker.getByRole("button", { name: "More for Using account" }).click();
      await page.getByRole("menuitem", { name: item }).click();
    };
    await menu("The manager agent changes Slack's account (demo)");
    await menu("Desk PC changes Slack's account (demo)");
    await menu("Routing history");
    const older = page.getByRole("dialog", { name: "Routing history" }).getByTestId("routing-history-entry").nth(1);
    await older.getByRole("button", { name: /^Revert: Slack/ }).click();
    await older.getByTestId("routing-history-ask").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await shot(page, `${label}-77-routing-history-ask`);
  });

  test(`Using account in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const slack = page.getByRole("region", { name: "Slack digest" });
    const settings = slack.getByRole("button", { name: "Slack digest settings" });
    const demo = async (item: string) => {
      await settings.click();
      await slack.getByRole("button", { name: "More for Using account" }).click();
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
    await slack.getByText(/For Slack:/).waitFor();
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
      await slack.getByRole("button", { name: "More for Using account" }).click();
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

  test(`a long tile title in ${label}`, async ({ page }) => {
    // One line at rest; in full while the header is focused (or hovered), the tools over its end.
    const long = "Open pull requests waiting on my review in web, api, mobile, docs and infra repo";
    const specs = [EXAMPLE_SPECS[0]!, EXAMPLE_SPECS.find((s) => s.id === "signups-this-week")!, { ...EXAMPLE_SPECS[0]!, id: "long-prs", title: long }];
    await openShell(page, { theme, widgets: specs.map((spec) => ({ id: `w-${spec.id}`, type: "declarative", spec })) });
    const tile = page.getByRole("region", { name: long, exact: true });
    await tile.getByTestId("declarative-body").waitFor();
    await tile.getByRole("button", { name: `${long} settings` }).focus();
    await page.waitForTimeout(400);
    await shot(page, `${label}-60-tile-title-focus`);
  });

  // Task #21: the window chrome per OS, "+ New session", and every step of an SSH session.
  // Pairing this device on an unsigned build: the wait, the re-pair after an update, the
  // Devices list, and the request as a paired device sees it.
  test(`pairing: waiting for a confirm in ${label}`, async ({ page }) => {
    await openShell(page, { theme, pairing: "new" });
    await page.getByTestId("pairing-view").getByRole("heading", { name: "Confirm this device" }).waitFor();
    await page.waitForTimeout(400);
    await shot(page, `${label}-61-pairing-waiting`);
  });

  test(`pairing: updated, confirm it's still you in ${label}`, async ({ page }) => {
    await openShell(page, { theme, pairing: "updated" });
    await page.getByTestId("pairing-view").getByRole("heading", { name: "rlx was updated · confirm it's still you" }).waitFor();
    await page.waitForTimeout(400);
    await shot(page, `${label}-62-pairing-updated`);
  });

  test(`pairing: Settings › Devices in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    const devices = page.locator("#devices");
    await devices.scrollIntoViewIfNeeded();
    await devices.getByTestId("device-row").first().getByRole("button", { name: "Why" }).click();
    await page.getByRole("main").evaluate((el) => el.scrollBy(0, -120));
    await page.waitForTimeout(300);
    await shot(page, `${label}-63-settings-devices`);
  });

  test(`pairing: a request on a paired device in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: /^Pending on you/ }).click();
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name: "A device asks to pair (demo)" }).click();
    const card = page.getByTestId("pending-card").filter({ hasText: "New laptop wants to pair" });
    await card.waitFor();
    await card.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-64-pending-pair-request`);
  });

  // A narrow window (480 px): the re-pair headline is read whole, and Devices fits its lines.
  test(`pairing: updated at 480 px in ${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await openShell(page, { theme, pairing: "updated" });
    await page.getByTestId("pairing-code").waitFor();
    await page.waitForTimeout(400);
    await shot(page, `${label}-65-pairing-updated-480`);
  });

  test(`pairing: Settings › Devices at 480 px in ${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await openShell(page, { theme });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    const devices = page.locator("#devices");
    await devices.scrollIntoViewIfNeeded();
    await page.getByRole("main").evaluate((el) => el.scrollBy(0, -80));
    await page.waitForTimeout(300);
    await shot(page, `${label}-66-settings-devices-480`);
  });

  // rlx #713: a copy of rlx on this computer asks; this device can't confirm it, and says the way.
  test(`pairing: a same-code request on this computer in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: /^Pending on you/ }).click();
    await page.getByRole("button", { name: "More actions for Pending on you" }).click();
    await page.getByRole("menuitem", { name: "A copy of rlx on this computer asks to pair (demo)" }).click();
    const card = page.getByTestId("pending-card").filter({ hasText: "Second copy wants to pair" });
    await card.getByTestId("pairing-self-confirm").waitFor();
    await card.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await shot(page, `${label}-67-pending-pair-same-code`);
  });

  test(`window chrome in ${label}`, async ({ page }) => {
    for (const [os, n] of [["windows", 32], ["linux", 33], ["macos", 34]] as const) {
      await openShell(page, { theme, chrome: os });
      await page.getByRole("region", { name: "Open pull requests" }).getByTestId("declarative-body").waitFor();
      await page.waitForTimeout(600);
      await shot(page, `${label}-${n}-chrome-${os}`);
    }
    await openShell(page, { theme, chrome: "windows", onboarded: false });
    await page.getByRole("button", { name: "Get started" }).waitFor();
    await shot(page, `${label}-35-chrome-windows-setup`);
  });

  test(`the title bar at the 480 px minimum in ${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 360 });
    for (const os of ["windows", "linux"] as const) {
      await openShell(page, { theme, chrome: os });
      await page.waitForTimeout(400);
      await shot(page, `${label}-${os === "windows" ? 51 : 52}-chrome-480-${os}`);
    }
  });

  test(`sessions in ${label}`, async ({ page }) => {
    test.setTimeout(120_000);
    // Dialogs fade in; shoot them once they're still.
    const settle = () => page.waitForTimeout(350);
    await openShell(page, { theme, chrome: "windows" });
    const group = page.getByRole("group", { name: "New session" });
    await group.getByRole("button", { name: "More kinds of session" }).click();
    await shot(page, `${label}-36-new-session-menu`);
    await page.getByRole("menuitem", { name: "SSH…" }).click();
    const form = page.getByRole("dialog", { name: "SSH session" });
    await form.waitFor();
    await settle();
    await shot(page, `${label}-37-ssh-form`);

    await form.getByLabel("Host").fill("newbox");
    await form.getByLabel("Username").fill("sam");
    await page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("dialog", { name: "New host" }).waitFor();
    await settle();
    await shot(page, `${label}-38-host-key-new`);
    await page.getByRole("button", { name: "Trust and connect" }).click();
    await page.getByRole("dialog", { name: "Password" }).waitFor();
    await page.keyboard.type("wrong");
    await page.keyboard.press("Enter");
    await page.getByText("That password didn't work. Try again.").waitFor();
    await settle();
    await shot(page, `${label}-39-password-retry`);
    await page.keyboard.type("correct horse");
    await page.keyboard.press("Enter");
    await page.getByTestId("session-label").getByText("sam@newbox").waitFor();
    await page.waitForTimeout(400);
    await shot(page, `${label}-40-connected-newbox`);

    const ssh = async () => {
      await group.getByRole("button", { name: "More kinds of session" }).click();
      await page.getByRole("menuitem", { name: "SSH…" }).click();
      return page.getByRole("dialog", { name: "SSH session" });
    };
    const connect = async (host: string) => {
      const dialog = await ssh();
      const more = dialog.getByRole("button", { name: "New connection…" });
      if (await more.isVisible()) await more.click();
      await dialog.getByLabel("Host").fill(host);
      await dialog.getByLabel("Username").fill("sam");
      await dialog.getByLabel("Save as profile").uncheck();
      await page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true }).click();
    };
    await connect("devbox");
    await page.getByTestId("session-label").getByText("sam@devbox").waitFor();
    // devbox keeps its own theme (Catppuccin): the host's settings follow the session.
    await page.waitForTimeout(600);
    await shot(page, `${label}-48-connected-devbox-own-theme`);
    await ssh();
    await page.waitForTimeout(200);
    await shot(page, `${label}-41-ssh-saved-recent`);
    await page.getByRole("button", { name: "Cancel" }).click();

    await connect("rekeyed");
    await page.getByRole("dialog", { name: "Host key changed" }).waitFor();
    await settle();
    await shot(page, `${label}-42-host-key-changed`);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Cancel" }).click();

    await connect("sleepy");
    await page.getByRole("dialog", { name: "Starting rlx" }).waitFor();
    await page.waitForTimeout(700);
    await shot(page, `${label}-43-starting-rlx`);
    await page.getByTestId("session-label").getByText("sam@sleepy").waitFor();

    await connect("legacy");
    await page.getByRole("dialog", { name: "rlx needs an upgrade" }).waitFor();
    await settle();
    await shot(page, `${label}-44-unsupported`);
    await page.getByRole("button", { name: "Upgrade on host" }).click();
    await page.getByRole("dialog", { name: "Upgrade rlx on the host?" }).waitFor();
    await settle();
    await shot(page, `${label}-45-upgrade-confirm`);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("dialog", { name: "rlx needs an upgrade" }).getByRole("button", { name: "Close" }).last().click();
    await page.getByRole("button", { name: "Cancel" }).click();

    await connect("bare");
    await page.getByRole("dialog", { name: "No rlx found" }).waitFor();
    await settle();
    await shot(page, `${label}-46-not-found`);
  });

  test(`the SSH dialog at 960x640 with 2 saved + 5 recent in ${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    const at = Date.UTC(2026, 10, 29, 9, 0);
    await page.addInitScript((sessions) => {
      if (window !== window.parent) return;
      localStorage.setItem("rlx.device.sessions.v1", JSON.stringify(sessions));
    }, {
      profiles: [
        { id: "p-devbox", name: "Dev box", host: "devbox", port: 22, username: "sam" },
        { id: "p-legacy", name: "Old server", host: "legacy", port: 22, username: "sam" },
      ],
      recent: ["alpha", "bravo", "charlie", "delta", "echo"].map((name, i) => ({ host: name, port: 22, username: "sam", label: `sam@${name}`, at: at - i * 60_000 })),
    });
    await openShell(page, { theme, chrome: "linux" });
    await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "More kinds of session" }).click();
    await page.getByRole("menuitem", { name: "SSH…" }).click();
    await page.getByRole("dialog", { name: "SSH session" }).waitFor();
    await page.waitForTimeout(350);
    await shot(page, `${label}-49-ssh-960x640-lists`);
    await page.getByRole("button", { name: "New connection…" }).click();
    await page.waitForTimeout(200);
    await shot(page, `${label}-50-ssh-960x640-new-connection`);
  });

  test(`settings: this device in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    await page.locator("#device").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot(page, `${label}-47-settings-this-device`);
  });

  // The per-space "Let Claude Code keep its own memory" switch (policy.claude_memory, default OFF,
  // gate-only): off, on with its one-line note, and disabled on an unpaired device.
  test(`settings: Claude Code memory in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await nav.getByRole("button", { name: "Settings" }).click();
    const space = page.locator("#space");
    await space.scrollIntoViewIfNeeded();
    const toggle = page.getByRole("switch", { name: "Let Claude Code keep its own memory" });
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await space.screenshot({ path: `docs/gallery/${label}-78-claude-memory-off.png` });

    await toggle.check();
    await page.getByTestId("claude-memory-note").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await space.screenshot({ path: `docs/gallery/${label}-79-claude-memory-on.png` });

    await openShell(page, { theme, pairing: "new" });
    await nav.getByRole("button", { name: "Settings" }).click();
    await space.scrollIntoViewIfNeeded();
    await page.getByTestId("claude-memory-locked").waitFor();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await space.screenshot({ path: `docs/gallery/${label}-80-claude-memory-unpaired.png` });
  });
}
