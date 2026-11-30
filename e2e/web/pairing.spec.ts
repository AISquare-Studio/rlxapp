import { expect, test, type Locator, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// Pairing this device on an unsigned build (the 2026-11-30 decision, option C), in the browser
// preview. The confirm comes from outside the app: the preview's demo menus play another paired
// device ("Desk PC"), `rlxd gate pair` in a terminal with the attempt's code, rlxd's tray (only
// once rlxd has one) and rlx's TUI. The pairing view never has a control that confirms this
// device's own pairing.

const nav = (page: Page) => page.getByRole("navigation", { name: "Navigation" });
const view = (page: Page) => page.getByTestId("pairing-view");
const state = (page: Page) => page.getByTestId("pairing-body");

/** Anything a person could press, type in or pick inside a region. */
const controls = (region: Locator) => region.locator("button, a[href], input, select, textarea, summary, [role=button], [role=menuitem], [role=switch], [role=checkbox], [role=radio], [role=link]");

/** Words a control that confirms or vouches for this device would use. */
const CONFIRMING = /confirm|approve|accept|allow|trust|verify|vouch|it'?s me|\byes\b|pair (it|now|this)/i;

/**
 * No element in the pairing view confirms this device's own pairing: none is named like one,
 * and pressing every control there leaves it unpaired.
 */
async function expectNothingConfirmsItself(page: Page, waiting: string) {
  const found = controls(view(page));
  const names = await found.evaluateAll((els) => els.map((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim()));
  for (const name of names) expect(name).not.toMatch(CONFIRMING);
  for (let i = 0; i < (await found.count()); i += 1) {
    const control = found.nth(i);
    if (await control.isEnabled()) await control.click();
  }
  await page.waitForTimeout(300);
  await expect(state(page)).toHaveAttribute("data-state", waiting);
}

async function pendingDemo(page: Page, item: string) {
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

async function devicesDemo(page: Page, item: string) {
  await nav(page).getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "More for Devices" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

async function deviceLines(page: Page): Promise<string[]> {
  await nav(page).getByRole("button", { name: "Settings" }).click();
  return page.getByTestId("device-line").allTextContents();
}

test("(a) a first pairing waits for a confirm from outside: the view shows the three ways, and nothing in it confirms", async ({ page }) => {
  await openShell(page, { pairing: "new" });
  // The window opens on what's happening.
  await expect(view(page).getByRole("heading", { name: "Confirm this device" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("pairing-device")).toHaveText("Work laptop · unsigned (weaker)");
  // rlxd's tray can't confirm in 0.10.3, so it isn't offered; the terminal needs this attempt's code.
  await expect(page.getByTestId("pairing-ways").getByRole("listitem")).toHaveText([
    "On a device that's already paired, in Pending on you",
    /^In a terminal, run rlxd gate pair and type [A-Z2-9]{3}-[A-Z2-9]{3}$/,
  ]);
  await expect(page.getByTestId("pairing-code")).toHaveText(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  await expect(state(page)).toHaveAttribute("data-state", "confirm_pending");
  await expect(page.getByTestId("read-only-status")).toHaveText(/Read-only until paired/);
  await expectNothingConfirmsItself(page, "confirm_pending");
  await expect(view(page)).not.toContainText(/dev mode/i);

  // Read-only: it sends nothing, and its own request never shows here.
  await nav(page).getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeDisabled();
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(page.getByText("Work laptop wants to pair")).toHaveCount(0);
  await expect(page.getByTestId("pending-card").first().getByRole("group").getByRole("button").first()).toBeDisabled();
  // Settings › Devices: this device's line, waiting, and no Unpair anywhere while it waits.
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
  await expect(page.getByTestId("device-list")).toContainText("Waiting for your confirm");
  await expect(page.getByRole("button", { name: /^More for (Work laptop|Desk PC)/ })).toHaveCount(0);
});

for (const [way, item] of [
  ["rlxd's tray, once rlxd has one", "Confirm pairing in rlx's notification (demo)"],
  ["`rlxd gate pair` with the code", "Confirm pairing with rlxd gate pair (demo)"],
  ["a paired device", "Approve pairing on another device (demo)"],
] as const) {
  test(`(b) a confirm from ${way} pairs it, labelled 'unsigned (weaker)'`, async ({ page }) => {
    await openShell(page, { pairing: "new" });
    await expect(state(page)).toHaveAttribute("data-state", "confirm_pending", { timeout: 15_000 });
    if (item.includes("notification")) {
      // Off by default: Pending's demo menu doesn't offer it, and the view doesn't list it.
      await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
      await page.getByRole("button", { name: "More actions for Pending on you" }).click();
      await expect(page.getByRole("menuitem", { name: item })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await devicesDemo(page, "rlx's tray can confirm (demo)");
    }
    await pendingDemo(page, item);
    await expect(page.getByTestId("read-only-status")).toHaveCount(0);
    expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
    const mine = page.getByTestId("device-row").first();
    await expect(mine).toContainText("This device");
    await mine.getByRole("button", { name: "Why" }).click();
    await expect(mine).toContainText("isn't signed yet");
    await expect(mine).not.toContainText(/dev mode/i);
    // Paired: it sends again.
    await nav(page).getByRole("button", { name: /^Approvals/ }).click();
    await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeEnabled();
  });
}

test("(c) after an update it's unconfirmed and read-only, and re-pairs only through an outside confirm", async ({ page }) => {
  await openShell(page);
  await devicesDemo(page, "Update rlx on this device (demo)");
  await expect(view(page).getByRole("heading", { name: "rlx was updated · confirm it's still you" })).toBeVisible();
  await expect(page.getByTestId("pairing-device")).toHaveText("Work laptop · unsigned (weaker)");
  await expect(state(page)).toHaveAttribute("data-state", "pin_changed");
  await expectNothingConfirmsItself(page, "pin_changed");

  // It sends nothing: Approve and send and a chat message wait.
  await nav(page).getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeDisabled();
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Slack agent/ }).click();
  await expect(page.getByLabel("Message Slack agent")).toBeDisabled();

  // A paired device's Deny would pair nothing; its Approve re-pairs it.
  await pendingDemo(page, "Approve pairing on another device (demo)");
  await page.getByTestId("read-only-status").waitFor({ state: "detached" });
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Slack agent/ }).click();
  await expect(page.getByLabel("Message Slack agent")).toBeEnabled();
});

test("a protected install (root- or admin-owned) pairs 'unsigned (protected install)', and an update doesn't re-pair it", async ({ page }) => {
  await openShell(page);
  await devicesDemo(page, "Reinstall as a protected install (demo)");
  await expect(view(page).getByRole("heading", { name: "Confirm this device" })).toBeVisible();
  await expect(page.getByTestId("pairing-device")).toHaveText("Work laptop · unsigned (protected install)");
  await expectNothingConfirmsItself(page, "confirm_pending");
  await pendingDemo(page, "Approve pairing on another device (demo)");
  await page.getByTestId("read-only-status").waitFor({ state: "detached" });
  // An update changes nothing: no pin, so no confirm, and it stays able to send.
  await devicesDemo(page, "Update rlx on this device (demo)");
  await expect(page.getByTestId("read-only-status")).toHaveCount(0);
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (protected install)", "Desk PC · signed"]);
  await nav(page).getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeEnabled();
});

test("(d) a signed build's refusal says it pairs by its signature, with no hash path", async ({ page }) => {
  await openShell(page, { pairing: "signed" });
  await expect(view(page).getByRole("heading", { name: "This build pairs by its signature" })).toBeVisible({ timeout: 15_000 });
  await expect(state(page)).toHaveAttribute("data-state", "pin_refused_signed");
  // No way to pin it by its hash: no ways list, no rlxd gate pair, nothing to ask with.
  await expect(page.getByTestId("pairing-ways")).toHaveCount(0);
  await expect(view(page)).not.toContainText("rlxd gate pair");
  await expect(view(page).getByRole("button")).toHaveCount(0);
  await expectNothingConfirmsItself(page, "pin_refused_signed");
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(page.getByText(/wants to pair/)).toHaveCount(0);
});

test("(e) on a paired device the request is owner-only, the terminal's Approve gets not_gate, and Deny pairs nothing", async ({ page }) => {
  await openShell(page);
  await pendingDemo(page, "A device asks to pair (demo)");
  const card = page.getByTestId("pending-card").filter({ hasText: "New laptop wants to pair · unsigned (weaker)" });
  await expect(card).toBeVisible();
  await expect(card.getByText("Only you can decide")).toBeVisible();
  await expect(card.getByRole("group").getByRole("button")).toHaveCount(2);
  await expect(card.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  // A pairing is Approve or Deny: no note, no Dismiss.
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByRole("button", { name: /^More actions/ })).toHaveCount(0);

  // The terminal (rlx's TUI) can't approve it: not_gate, and the request stays.
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: "Approve pairing in the terminal (demo)" }).click();
  await expect(page.getByText("The terminal was told to answer on a paired device. Nothing was paired.")).toBeVisible();
  // Never assumed, however long it waits.
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: "Skip ahead a day (demo)" }).click();
  await expect(card).toBeVisible();
  await expect(page.getByTestId("assumed-card").filter({ hasText: "New laptop" })).toHaveCount(0);

  await card.getByRole("button", { name: "Deny" }).click();
  await expect(card).toHaveCount(0);
  const fold = page.getByTestId("pending-answered");
  await fold.getByText(/^Answered ·/).click();
  await expect(fold.getByTestId("answered-row").filter({ hasText: "A device wants to pair" }).first()).toContainText("Denied on Work laptop");
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);

  // Asked again, and approved here: it's paired, the weaker way.
  await pendingDemo(page, "A device asks to pair (demo)");
  await page.getByTestId("pending-card").filter({ hasText: "New laptop wants to pair" }).getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed", "New laptop · unsigned (weaker)"]);
});

test("Devices: Unpair is in each line's ⋯ and asks first; Why is behind a reveal", async ({ page }) => {
  await openShell(page);
  await nav(page).getByRole("button", { name: "Settings" }).click();
  const desk = page.getByTestId("device-row").filter({ hasText: "Desk PC · signed" });
  await expect(desk.getByText("checks this app's code signature")).toBeHidden();
  await desk.getByRole("button", { name: "Why" }).click();
  await expect(desk.getByText("checks this app's code signature")).toBeVisible();
  await desk.getByRole("button", { name: "More for Desk PC" }).click();
  await page.getByRole("menuitem", { name: "Unpair" }).click();
  await page.getByRole("dialog", { name: "Unpair Desk PC?" }).getByRole("button", { name: "Unpair" }).click();
  await expect(page.getByTestId("device-line")).toHaveText(["Work laptop · unsigned (weaker)"]);
});
