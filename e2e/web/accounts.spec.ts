import { expect, test, type Locator, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// "Using account" on widgets and agents (task #23), in the browser preview on the FakeEngine's
// measured accounts. The numbers are the task's acceptance criteria.

async function widgetPicker(page: Page, title: string): Promise<{ tile: Locator; picker: Locator }> {
  const tile = page.getByRole("region", { name: title });
  await tile.getByRole("button", { name: `${title} settings` }).click();
  const picker = tile.getByRole("group", { name: "Using account" });
  await expect(picker.getByRole("radio", { name: /^slot 1/ })).toBeVisible();
  return { tile, picker };
}

test("1-3: widgets get a Using account picker on Auto, with each account's status; Connect flips slot 2 and Auto uses it", async ({ page }) => {
  await openShell(page);
  for (const title of ["Slack digest", "Gmail", "Linear", "Open pull requests"]) {
    const { tile, picker } = await widgetPicker(page, title);
    await expect(picker.getByRole("radio", { name: /^Auto/ })).toBeChecked();
    await tile.getByRole("button", { name: `${title} settings` }).click();
  }

  const { picker } = await widgetPicker(page, "Slack digest");
  await expect(picker.getByRole("radio", { name: "Auto · uses slot 1" })).toBeVisible();
  await expect(picker.getByRole("radio", { name: /^slot 2 · Slack needs sign-in/ })).toBeVisible();
  await expect(picker.getByRole("radio", { name: /^slot 4 · no Slack/ })).toBeDisabled();
  await expect(picker.getByTestId("accounts-checked")).toHaveText(/^Checked \d+ min ago$/);

  // A broken account offers Connect; its label and headroom show on keyboard focus.
  const connect = picker.getByRole("button", { name: "Connect Slack on slot 2" });
  await expect(connect).toBeVisible();
  await connect.focus();
  await expect(picker.getByText("slot 2 (work) · 86% of its week left")).toBeVisible();
  await connect.click();
  await expect(picker.getByRole("radio", { name: /^slot 2 · Slack ✓/ })).toBeVisible();
  await expect(picker.getByRole("radio", { name: "Auto · uses slot 2" })).toBeVisible();

  const gmail = await widgetPicker(page, "Gmail");
  await expect(gmail.picker.getByRole("radio", { name: "Auto · uses slot 2" })).toBeVisible();
});

test("2: a Linear widget says no account has Linear connected, with Connect actions", async ({ page }) => {
  await openShell(page);
  const linear = page.getByRole("region", { name: "Linear" });
  const notice = linear.getByTestId("account-notice");
  await expect(notice).toContainText("No account has Linear connected.");
  await notice.getByRole("button", { name: "Connect Linear on slot 2" }).click();
  await expect(linear.getByTestId("generic-widget")).toBeVisible();
});

test("4: a limited account holds Slack with Wait and Connect; nothing moves silently", async ({ page }) => {
  await openShell(page);
  const { tile, picker } = await widgetPicker(page, "Slack digest");
  await picker.getByRole("button", { name: "More for Using account" }).click();
  await page.getByRole("menuitem", { name: "Slot 1 reaches its limit (demo)" }).click();
  const notice = tile.getByTestId("account-notice");
  await expect(notice).toContainText(/Slack is only connected on slot 1, limited until (tomorrow )?17:00\. Connect Slack on another account to avoid waiting\./);
  await expect(notice.getByRole("button", { name: "Wait" })).toBeVisible();
  await notice.getByRole("button", { name: "Connect Slack on slot 2" }).click();
  await expect(tile.getByTestId("slack-meta")).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("5: two Slack workspaces: Auto asks once, and the saved preference shows in the picker", async ({ page }) => {
  await openShell(page);
  const { tile, picker } = await widgetPicker(page, "Slack digest");
  await picker.getByRole("button", { name: "More for Using account" }).click();
  await page.getByRole("menuitem", { name: "Slack on a second workspace (demo)" }).click();
  const notice = tile.getByTestId("account-notice");
  await expect(notice).toContainText("Slack is connected on two workspaces. Which should Auto use for Slack digest?");
  await notice.getByRole("button", { name: "Team workspace (slot 1)" }).click();
  await expect(notice).toHaveCount(0);
  await expect(picker.getByRole("radio", { name: "Auto · uses slot 1, as you chose" })).toBeVisible();
  await expect(picker.getByText("For Slack, you chose Team workspace (slot 1).")).toBeVisible();
  // Asked once: the agents that read Slack follow the same answer.
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByTestId("agent-row-slack-agent")).toBeVisible();
  await expect(page.getByTestId("account-notice")).toHaveCount(0);
});

test("1: every agent, Start of day included, has a Using account picker in Edit, on Auto", async ({ page }) => {
  await openShell(page);
  await page.getByRole("button", { name: "Manager, setup assistant" }).click();
  await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Agents", exact: true }).click();
  for (const name of ["Slack agent", "Gmail agent", "Meetings agent", "GTM agent", "Start of day"]) {
    await page.getByRole("button", { name: `More actions for ${name}` }).first().click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const dialog = page.getByRole("dialog", { name: `Edit ${name}` });
    await dialog.getByText(/^Using account · Auto/).click();
    await expect(dialog.getByRole("radio", { name: /^Auto/ })).toBeChecked();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});

/** Each cause has at most one actionable notice on the screen; the rest are quiet lines. */
async function oneNoticePerCause(page: Page): Promise<{ notices: number; quiet: number }> {
  const causes = await page.getByTestId("account-notice").evaluateAll((els) => els.map((el) => el.getAttribute("data-cause")));
  expect(causes.length).toBeGreaterThan(0);
  expect(new Set(causes).size, `actionable notices per cause: ${causes.join(", ")}`).toBe(causes.length);
  const quiet = await page.getByTestId("account-hold").evaluateAll((els) => els.map((el) => el.getAttribute("data-cause")));
  return { notices: causes.length, quiet: quiet.length };
}

test("calm: one actionable notice per cause per screen, a quiet line elsewhere (Home limited, Agents two workspaces)", async ({ page }) => {
  await openShell(page);
  await page.getByRole("button", { name: "Manager, setup assistant" }).click();
  await page.getByLabel("Message Manager").fill("Every weekday at 9 give me a start of day briefing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByTestId("proposal-card").getByRole("button", { name: "Confirm" }).click();
  const nav = page.getByRole("navigation", { name: "Navigation" });
  const scenario = async (item: string) => {
    await nav.getByRole("button", { name: "Dashboard" }).click();
    const { tile, picker } = await widgetPicker(page, "Slack digest");
    await picker.getByRole("button", { name: "More for Using account" }).click();
    await page.getByRole("menuitem", { name: item }).click();
    await tile.getByRole("button", { name: "Slack digest settings" }).click();
  };

  await scenario("Slot 1 reaches its limit (demo)");
  await expect(page.getByRole("region", { name: "Start of day" }).getByTestId("account-notice")).toBeVisible();
  expect(await oneNoticePerCause(page)).toMatchObject({ quiet: 1 });
  await expect(page.getByRole("button", { name: "Wait", exact: true })).toHaveCount(1);
  await nav.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByTestId("agent-row-slack-agent").getByTestId("account-notice")).toBeVisible();
  await oneNoticePerCause(page);
  await expect(page.getByRole("button", { name: "Wait", exact: true })).toHaveCount(1);

  await scenario("Slack on a second workspace (demo)");
  await expect(page.getByText(/Which should Auto use/)).toHaveCount(1);
  await oneNoticePerCause(page);
  await nav.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByTestId("agent-row-slack-agent").getByTestId("account-notice")).toBeVisible();
  await expect(page.getByText(/Which should Auto use/)).toHaveCount(1);
  await expect(page.getByTestId("agent-row-start-of-day").getByTestId("account-hold")).toHaveText("Waiting for your Slack choice");
  await oneNoticePerCause(page);
});
