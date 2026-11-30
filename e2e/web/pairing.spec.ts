import { expect, test, type Locator, type Page } from "@playwright/test";
import { openShell, outside } from "./helpers.ts";

// Pairing this device on an unsigned build (the 2026-11-30 decision, option C; rlx #57 part 3's
// wire), in the browser preview. The confirm comes from outside the app: these checks play
// another paired device ("Desk PC"), the user entering the request's code at `rlxd gate approve`
// in a terminal, and rlx's TUI, through the opt-in outside hook (helpers.ts `outside`). Nothing in
// the window confirms this device's own pairing: not the pairing view, and not the demo menus,
// which act on another device's request only.

const CODE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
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

async function pendingMenu(page: Page, item: string) {
  await page.getByRole("button", { name: "More actions for Pending on you" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

async function pendingDemo(page: Page, item: string) {
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await pendingMenu(page, item);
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

test("(a) a first pairing waits for a confirm from outside: the view shows the code and the ways, and nothing in it confirms", async ({ page }) => {
  await openShell(page, { pairing: "new" });
  // The window opens on what's happening.
  await expect(view(page).getByRole("heading", { name: "Confirm this device" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("pairing-device")).toHaveText("Work laptop · unsigned (weaker)");
  // rlxd's two ways in 0.10.3: the request's code at `rlxd gate approve`, or a paired device. On a
  // single computer it's the terminal (rlx #713: a same-code device there can't confirm).
  await expect(page.getByTestId("pairing-ways").getByRole("listitem")).toHaveText([
    /^On this computer: in a terminal, run rlxd gate approve req-\d+ Copy and enter [0-9A-Z]{4}-[0-9A-Z]{4}$/,
    "From another computer: on a paired device, in Pending on you",
  ]);
  await expect(page.getByTestId("pairing-code")).toHaveText(CODE);
  await expect(page.getByRole("button", { name: "Copy the command" })).toBeVisible();
  await expect(state(page)).toHaveAttribute("data-state", "pending");
  await expect(page.getByTestId("read-only-status")).toHaveText(/Read-only until paired/);
  await expectNothingConfirmsItself(page, "pending");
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

  // Even the preview's demo menu can't confirm it: its outsiders act on another device's request.
  for (const item of ["Approve pairing on another device (demo)", "Approve pairing with rlxd gate approve and its code (demo)"]) {
    await pendingDemo(page, item);
    await expect(page.getByText("No other device is waiting to pair.").first()).toBeVisible();
  }
  await page.getByTestId("read-only-status").click();
  await expect(state(page)).toHaveAttribute("data-state", "pending");
});

for (const [way, from] of [
  ["`rlxd gate approve` with the code", "host"],
  ["a paired device", "device"],
] as const) {
  test(`(b) a confirm from ${way} pairs it, labelled 'unsigned (weaker)'`, async ({ page }) => {
    await openShell(page, { pairing: "new" });
    await expect(state(page)).toHaveAttribute("data-state", "pending", { timeout: 15_000 });
    expect(await outside(page).decide(from, "approve")).toEqual({ ok: true });
    await expect(page.getByTestId("read-only-status")).toHaveCount(0);
    expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
    const mine = page.getByTestId("device-row").first();
    await expect(mine).toContainText("This device");
    await mine.getByRole("button", { name: "Why" }).click();
    await expect(mine).toContainText("isn't signed yet");
    await expect(mine).toContainText(/\(cdhash [0-9a-f]{12}\)/);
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
  await expect(page.getByTestId("pairing-code")).toHaveText(CODE);
  await expect(state(page)).toHaveAttribute("data-state", "pending");
  await expectNothingConfirmsItself(page, "pending");

  // It sends nothing: Approve and send and a chat message wait.
  await nav(page).getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeDisabled();
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Slack agent/ }).click();
  await expect(page.getByLabel("Message Slack agent")).toBeDisabled();

  // A wrong code at the host's CLI costs a try and pairs nothing; a paired device's Approve re-pairs it.
  expect(await outside(page).enterCode("0000-0000")).toEqual({ ok: false, error: "wrong_code", triesLeft: 2 });
  await expect(page.getByTestId("read-only-status")).toBeVisible();
  expect(await outside(page).decide("device", "approve")).toEqual({ ok: true });
  await page.getByTestId("read-only-status").waitFor({ state: "detached" });
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
  await page.getByRole("list", { name: "Agent channels" }).getByRole("button", { name: /^Slack agent/ }).click();
  await expect(page.getByLabel("Message Slack agent")).toBeEnabled();
});

test("(d) a signed rlxd's signature_required says this build pairs by its signature, with no hash path", async ({ page }) => {
  await openShell(page, { pairing: "signed" });
  await expect(view(page).getByRole("heading", { name: "This build pairs by its signature" })).toBeVisible({ timeout: 15_000 });
  await expect(state(page)).toHaveAttribute("data-state", "signature_required");
  // No way to pin it by its hash: no ways list, no command, no code, nothing to ask with.
  await expect(page.getByTestId("pairing-ways")).toHaveCount(0);
  await expect(view(page)).not.toContainText("rlxd gate");
  await expect(page.getByTestId("pairing-code")).toHaveCount(0);
  await expect(view(page).getByRole("button")).toHaveCount(0);
  await expectNothingConfirmsItself(page, "signature_required");
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(page.getByText(/wants to pair/)).toHaveCount(0);
});

test("(e) on a paired device the request is owner-only, rlx's TUI gets not_gate, and Deny pairs nothing", async ({ page }) => {
  await openShell(page);
  await pendingDemo(page, "A device asks to pair (demo)");
  const card = page.getByTestId("pending-card").filter({ hasText: "New laptop wants to pair · unsigned (weaker)" });
  await expect(card).toBeVisible();
  await expect(card.getByText("Only you can decide")).toBeVisible();
  await expect(card.getByRole("group").getByRole("button")).toHaveCount(2);
  await expect(card.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  // A pairing is Approve or Deny: no note, no Dismiss, and no code (a device needs none).
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByRole("button", { name: /^More actions/ })).toHaveCount(0);
  await expect(card).not.toContainText(/[0-9A-Z]{4}-[0-9A-Z]{4}/);

  // rlx's TUI can't approve it: not_gate, and the request stays.
  await pendingMenu(page, "Approve pairing in rlx's TUI (demo)");
  await expect(page.getByText("The terminal was told to answer on a paired device. Nothing was paired.")).toBeVisible();
  // Never assumed, however long it waits.
  await pendingMenu(page, "Skip ahead a day (demo)");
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

test("an expired request, or too many wrong codes, pairs nothing; asking again shows a new code", async ({ page }) => {
  await openShell(page, { pairing: "new" });
  await expect(page.getByTestId("pairing-code")).toHaveText(CODE, { timeout: 15_000 });
  const first = await page.getByTestId("pairing-code").textContent();
  expect(await outside(page).expire()).toBe(true);
  await page.getByTestId("read-only-status").click();
  await expect(view(page).getByRole("heading", { name: "The request expired" })).toBeVisible();
  await expect(page.getByTestId("pairing-code")).toHaveCount(0);
  await view(page).getByRole("button", { name: "Ask to pair again" }).click();
  await expect(page.getByTestId("pairing-code")).toHaveText(CODE);
  expect(await page.getByTestId("pairing-code").textContent()).not.toBe(first);
  for (const left of [2, 1]) expect(await outside(page).enterCode("0000-0000")).toEqual({ ok: false, error: "wrong_code", triesLeft: left });
  expect(await outside(page).enterCode("0000-0000")).toEqual({ ok: false, error: "too_many_tries" });
  await page.getByTestId("read-only-status").click();
  await expect(view(page).getByRole("heading", { name: "Too many wrong codes" })).toBeVisible();
});

test("a protected install (root- or admin-owned) pairs 'unsigned (protected install)' with no pin, and an update doesn't re-pair it", async ({ page }) => {
  await openShell(page);
  // rlxd checks its path, owner and mode: it pairs at once, with no request and no code.
  await devicesDemo(page, "Reinstall as a protected install (demo)");
  await expect.poll(() => deviceLines(page)).toEqual(["Work laptop · unsigned (protected install)", "Desk PC · signed"]);
  await expect(page.getByTestId("read-only-status")).toHaveCount(0);
  // An update changes nothing: no pin, so no confirm, and it stays able to send.
  await devicesDemo(page, "Update rlx on this device (demo)");
  await expect(page.getByTestId("read-only-status")).toHaveCount(0);
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (protected install)", "Desk PC · signed"]);
  await nav(page).getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("button", { name: /Approve and send/ }).first()).toBeEnabled();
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

// ---- narrow windows (480 px): nothing the owner must read is cut, nothing overflows its line ----

/** Fails when an element's content is wider than its box (cut by an ellipsis or clipped). */
async function expectNoOverflow(target: Locator) {
  const { scroll, client } = await target.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(scroll, "scrollWidth <= clientWidth").toBeLessThanOrEqual(client);
}

/** Fails when any of a region's controls runs past the right edge of the centre pane. */
async function expectInsideCentre(page: Page, region: Locator) {
  const edge = await page.locator("main#main").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left + el.clientLeft + el.clientWidth;
  });
  const rights = await region.locator("button, summary").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
  for (const right of rights) expect(right).toBeLessThanOrEqual(edge + 0.5);
}

for (const theme of ["dark", "light"] as const) {
  test(`480 px (${theme}): the pairing headline wraps whole, never cut`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    for (const [pairing, title] of [
      ["updated", "rlx was updated · confirm it's still you"],
      ["new", "Confirm this device"],
    ] as const) {
      await openShell(page, { theme, pairing });
      const heading = view(page).getByRole("heading", { level: 1 });
      await expect(heading).toHaveText(title, { timeout: 15_000 });
      await expect(state(page)).toHaveAttribute("data-state", "pending");
      await expectNoOverflow(heading);
      await expectNoOverflow(view(page));
      await expect(heading).toHaveCSS("text-overflow", "clip");
      // The way on a single computer is in full view: the terminal, with the code.
      await expect(page.getByTestId("pairing-ways").getByRole("listitem").first()).toContainText(/^On this computer: in a terminal, run rlxd gate approve req-\d+/);
      await expectInsideCentre(page, view(page));
    }
  });

  test(`480 px (${theme}): Settings › Devices fits; this device's tag, Why and ⋯ wrap under its line`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await openShell(page, { theme });
    await nav(page).getByRole("button", { name: "Settings" }).click();
    const rows = page.getByTestId("device-row");
    await expect(rows).toHaveCount(2);
    for (let i = 0; i < 2; i += 1) {
      const row = rows.nth(i);
      await expectNoOverflow(row);
      await expectNoOverflow(row.locator(".device-row__line"));
      await expectInsideCentre(page, row);
    }
    const mine = rows.first();
    await mine.scrollIntoViewIfNeeded();
    await expect(mine.getByRole("button", { name: "Why" })).toBeInViewport({ ratio: 1 });
    await expect(mine.getByRole("button", { name: "More for Work laptop" })).toBeInViewport({ ratio: 1 });
    // Unpair is still one ⋯ away, in view.
    await mine.getByRole("button", { name: "More for Work laptop" }).click();
    await expect(page.getByRole("menuitem", { name: "Unpair" })).toBeVisible();
    await page.keyboard.press("Escape");
    // Why opens in place, inside the row.
    await mine.getByRole("button", { name: "Why" }).click();
    await expect(mine).toContainText(/\(cdhash [0-9a-f]{12}\)/);
    await expectNoOverflow(mine);
  });
}

test("rlx #713 self_confirm: a copy of rlx on this computer asks; this device's Approve isn't taken and the card says the terminal is the way", async ({ page }) => {
  await openShell(page);
  await pendingDemo(page, "A copy of rlx on this computer asks to pair (demo)");
  const card = page.getByTestId("pending-card").filter({ hasText: "Second copy wants to pair · unsigned (weaker)" });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  // Its calm state: one quiet line with the way, no answers left, no toast, never "denied".
  await expect(card.getByTestId("pairing-self-confirm")).toHaveText(
    /^This device runs the same rlx as Second copy, so it can't confirm it\. On this computer, run rlxd gate approve req-\d+ in a terminal and enter the code Second copy shows\.$/,
  );
  await expect(card.getByRole("button", { name: /^(Approve|Deny)$/ })).toHaveCount(0);
  await expect(page.getByText(/That answer wasn't taken/)).toHaveCount(0);
  await expect(card).not.toContainText(/denied/i);
  // Nothing was paired; the request stays open for the terminal.
  expect(await deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
  await nav(page).getByRole("button", { name: /^Pending on you/ }).click();
  await expect(card).toBeVisible();
  // At 480 px the line wraps inside its card.
  await page.setViewportSize({ width: 480, height: 800 });
  await expectNoOverflow(card);
  await expectNoOverflow(card.getByTestId("pairing-self-confirm"));
  await page.setViewportSize({ width: 1280, height: 800 });
  // The user enters the code at `rlxd gate approve`: it pairs.
  await pendingMenu(page, "Approve pairing with rlxd gate approve and its code (demo)");
  await expect.poll(() => deviceLines(page)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed", "Second copy · unsigned (weaker)"]);
});
