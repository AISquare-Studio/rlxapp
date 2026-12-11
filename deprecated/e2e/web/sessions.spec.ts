import { expect, test, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// Task #21 in the browser preview: "+ New session", the SSH form, Saved and Recent, the auth
// prompts and the four outcomes of connecting, on the fake SSH transport (no network), and
// the window chrome each OS draws.

const PASSWORD = "correct horse battery staple";

async function openSsh(page: Page) {
  await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "More kinds of session" }).click();
  await page.getByRole("menu", { name: "New session" }).getByRole("menuitem", { name: "SSH…" }).click();
  return page.getByRole("dialog", { name: "SSH session" });
}

async function connectNew(page: Page, host: string, options: { name?: string; save?: boolean; open?: boolean } = {}) {
  const dialog = options.open ? page.getByRole("dialog", { name: "SSH session" }) : await openSsh(page);
  // With saved or recent sessions, the form waits behind "New connection…".
  const more = dialog.getByRole("button", { name: "New connection…" });
  if (await more.isVisible()) await more.click();
  await dialog.getByLabel("Host").fill(host);
  await dialog.getByLabel("Username").fill("sam");
  if (options.save === false) await dialog.getByLabel("Save as profile").uncheck();
  if (options.name) await dialog.getByLabel(/Profile name/).fill(options.name);
  await page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true }).click();
}

const sessionLabel = (page: Page) => page.getByTestId("session-label");

test.describe("sessions", () => {
  test("+ New session opens Local, and its menu offers Local and, under Advanced, SSH…", async ({ page }) => {
    await openShell(page);
    await expect(sessionLabel(page)).toHaveText("Local");
    const group = page.getByRole("group", { name: "New session" });
    await group.getByRole("button", { name: "More kinds of session" }).click();
    const menu = page.getByRole("menu", { name: "New session" });
    await expect(menu.getByRole("menuitem")).toHaveText([/^Local/, "SSH…"]);
    await expect(menu.getByRole("group", { name: "Advanced" }).getByRole("menuitem")).toHaveText(["SSH…"]);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await group.getByRole("button", { name: "New session" }).click();
    await expect(page.getByRole("status").filter({ hasText: "already shows your local rlx" })).toBeVisible();
  });

  test("the SSH form's defaults, then Saved and Recent", async ({ page }) => {
    await openShell(page);
    const dialog = await openSsh(page);
    await expect(dialog.getByLabel("Port")).toHaveValue("22");
    await expect(dialog.getByLabel("Save as profile")).toBeChecked();
    await expect(dialog.getByLabel("Host")).toBeFocused();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true })).toBeDisabled();

    await connectNew(page, "devbox", { name: "Dev box", open: true });
    await expect(sessionLabel(page)).toHaveText("Dev box");

    // An unsaved one, so Recent has something of its own.
    await connectNew(page, "sleepy", { save: false });
    await expect(sessionLabel(page)).toHaveText("sam@sleepy");

    // Back to Local. With sessions to pick from, the form waits behind "New connection…", and
    // Recent lists only what isn't saved (Dev box is saved, so only sam@sleepy).
    await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "New session" }).click();
    await expect(sessionLabel(page)).toHaveText("Local");
    const again = await openSsh(page);
    const saved = again.getByRole("region", { name: "Saved" });
    await expect(saved.getByRole("button", { name: /^Dev box/ })).toBeFocused();
    await expect(again.getByRole("region", { name: "Recent" }).getByRole("button")).toHaveText([/^sam@sleepy/]);
    await expect(again.getByLabel("Host")).toHaveCount(0);
    await expect(page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
    // "New connection…" shows the form on its own; Back returns to the lists.
    await again.getByRole("button", { name: "New connection…" }).click();
    await expect(again.getByLabel("Host")).toBeFocused();
    await expect(again.getByLabel("Port")).toHaveValue("22");
    await expect(saved).toHaveCount(0);
    await again.getByRole("button", { name: "Back" }).click();
    await expect(saved.getByRole("button", { name: /^Dev box/ })).toBeFocused();
    await saved.getByRole("button", { name: /^Dev box/ }).click();
    await expect(sessionLabel(page)).toHaveText("Dev box");

    // Forget it.
    const third = await openSsh(page);
    await third.getByRole("button", { name: "More actions for Dev box" }).click();
    await page.getByRole("menuitem", { name: "Forget" }).click();
    await expect(third.getByRole("region", { name: "Saved" })).toHaveCount(0);
  });

  test("a new host key is confirmed, and the password is asked every time and never stored", async ({ page }) => {
    await openShell(page);
    await connectNew(page, "newbox");
    const hostKey = page.getByRole("dialog", { name: "New host" });
    await expect(hostKey.getByText(/first connection to/)).toBeVisible();
    await hostKey.getByRole("button", { name: "Trust and connect" }).click();

    const prompt = page.getByRole("dialog", { name: "Password" });
    await expect(prompt.getByLabel(/Password for/)).toBeFocused();
    await page.keyboard.type("wrong");
    await page.keyboard.press("Enter");
    await expect(prompt.getByRole("alert")).toHaveText("That password didn't work. Try again.");
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press("Enter");
    await expect(sessionLabel(page)).toHaveText("sam@newbox");

    // Again from Saved: the key is known now; the password is asked again.
    await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "New session" }).click();
    const dialog = await openSsh(page);
    await dialog.getByRole("region", { name: "Saved" }).getByRole("button", { name: /^sam@newbox/ }).click();
    await expect(page.getByRole("dialog", { name: "Password" }).getByLabel(/Password for/)).toBeFocused();
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press("Enter");
    await expect(sessionLabel(page)).toHaveText("sam@newbox");

    const kept = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
    expect(kept).toContain("newbox");
    expect(kept).not.toContain(PASSWORD);
  });

  test("the host-key dialog names the host as known_hosts does: [host]:port off port 22", async ({ page }) => {
    await openShell(page);
    const dialog = await openSsh(page);
    await dialog.getByLabel("Host").fill("newbox");
    await dialog.getByLabel("Port").fill("2222");
    await dialog.getByLabel("Username").fill("sam");
    await page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "New host" }).locator("strong")).toHaveText("[newbox]:2222");
  });

  test("a changed host key gets a clear warning", async ({ page }) => {
    await openShell(page);
    await connectNew(page, "rekeyed", { save: false });
    const warning = page.getByRole("dialog", { name: "Host key changed" });
    await expect(warning.getByRole("alert")).toContainText("has changed since you last connected");
    await warning.getByRole("button", { name: "Cancel" }).click();
    await expect(sessionLabel(page)).toHaveText("Local");
  });

  test("the four outcomes: supported, unsupported (upgrade behind a confirm), stopped (started) and not found", async ({ page }) => {
    await openShell(page);

    // 4. Not found.
    await connectNew(page, "bare", { save: false });
    const none = page.getByRole("dialog", { name: "No rlx found" });
    await expect(none.getByRole("alert")).toHaveText("No active rlx instances found on bare.");
    await none.getByRole("button", { name: "Close" }).last().click();
    await page.getByRole("dialog", { name: "SSH session" }).getByRole("button", { name: "Cancel" }).click();
    await expect(sessionLabel(page)).toHaveText("Local");

    // 3. Installed but stopped: started, with progress and no error. Focus stays put while it
    // ticks (the dialog doesn't re-run its focus setup on each progress update).
    await connectNew(page, "sleepy", { save: false });
    const starting = page.getByRole("dialog", { name: "Starting rlx" });
    await expect(starting.getByRole("progressbar")).toBeVisible();
    await expect(starting.getByRole("alert")).toHaveCount(0);
    const cancel = starting.getByRole("button", { name: "Cancel" });
    await cancel.focus();
    await expect(starting.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow", "0");
    await page.waitForTimeout(700);
    await expect(cancel).toBeFocused();
    await expect(sessionLabel(page)).toHaveText("sam@sleepy");

    // 2. Unsupported: the message, then Upgrade on host behind a confirm.
    await connectNew(page, "legacy", { save: false });
    const old = page.getByRole("dialog", { name: "rlx needs an upgrade" });
    await expect(old.getByRole("alert")).toHaveText("This rlx (v0.9.2) isn't supported. Upgrade rlx on the host.");
    await old.getByRole("button", { name: "Upgrade on host" }).click();
    const confirm = page.getByRole("dialog", { name: "Upgrade rlx on the host?" });
    await expect(confirm).toContainText("rlx upgrade");
    await confirm.getByRole("button", { name: "Upgrade", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Upgrading rlx" }).getByRole("progressbar")).toBeVisible();
    await expect(sessionLabel(page)).toHaveText("sam@legacy");

    // 1. Supported: connects straight away.
    await connectNew(page, "devbox", { save: false });
    await expect(sessionLabel(page)).toHaveText("sam@devbox");
  });

  test("host settings follow the session; this device's don't", async ({ page }) => {
    await openShell(page, { devMode: true });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "rlx");
    await connectNew(page, "devbox", { save: false });
    await expect(sessionLabel(page)).toHaveText("sam@devbox");
    // devbox keeps its own theme; Developer mode is this device's, so it stays on.
    await expect(page.locator("html")).toHaveAttribute("data-theme", "catppuccin-mocha");
    await expect(page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Developer" })).toBeVisible();
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    await expect(page.getByTestId("settings-host")).toContainText("sam@devbox");
    await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "New session" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "rlx");
  });

  test("About shows the supported rlx protocol range", async ({ page }) => {
    await openShell(page);
    await page.getByRole("button", { name: "About rlx" }).click();
    await expect(page.getByTestId("about-protocols")).toHaveText(/Works with rlx protocols? \d/);
  });
});

test.describe("the SSH dialog in the default 960x640 window", () => {
  test.use({ viewport: { width: 960, height: 640 } });

  const at = Date.UTC(2026, 10, 29, 9, 0);
  const host = (name: string, i: number) => ({ host: name, port: 22, username: "sam", label: `sam@${name}`, at: at - i * 60_000 });

  /** This device's sessions, as a long-used device would have them. */
  async function seed(page: Page, recent: ReturnType<typeof host>[]) {
    await page.addInitScript((sessions) => {
      if (window !== window.parent) return;
      localStorage.setItem("rlx.device.sessions.v1", JSON.stringify(sessions));
    }, {
      profiles: [
        { id: "p-devbox", name: "Dev box", host: "devbox", port: 22, username: "sam" },
        { id: "p-legacy", name: "Old server", host: "legacy", port: 22, username: "sam" },
      ],
      recent,
    });
  }

  test("2 saved + 5 recent: everything fits, and Connect stays on screen", async ({ page }) => {
    await seed(page, ["alpha", "bravo", "charlie", "delta", "echo"].map(host));
    await openShell(page);
    const dialog = await openSsh(page);
    await expect(dialog.getByRole("region", { name: "Saved" }).getByRole("button", { name: /^(Dev box|Old server)/ })).toHaveCount(2);
    await expect(dialog.getByRole("region", { name: "Recent" }).getByRole("listitem")).toHaveCount(5);
    const more = dialog.getByRole("button", { name: "New connection…" });
    await expect(more).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });

    await more.click();
    const connect = page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true });
    await expect(connect).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByLabel("Host")).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByLabel(/Profile name/)).toBeInViewport({ ratio: 1 });
    const box = (await connect.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(640);
  });

  test("a Recent row whose user@host:port is already Saved is dropped", async ({ page }) => {
    // devbox:22 as sam is saved (Dev box); devbox:2222 and devbox as root are other targets.
    await seed(page, [
      host("devbox", 0),
      { ...host("devbox", 1), port: 2222, label: "sam@devbox:2222" },
      { ...host("devbox", 2), username: "root", label: "root@devbox" },
      host("legacy", 3),
      host("alpha", 4),
    ]);
    await openShell(page);
    const dialog = await openSsh(page);
    await expect(dialog.getByRole("region", { name: "Recent" }).getByRole("listitem")).toHaveText([/^sam@devbox:2222/, /^root@devbox/, /^sam@alpha/]);
  });
});

// Every dialog (the shared Modal) scrolls its body and keeps its header and footer on screen,
// below the title bar, down to the window's minimum size.
async function bodyScrolls(dialog: ReturnType<Page["getByRole"]>) {
  const body = dialog.locator(".modal__body");
  const [scrollHeight, clientHeight] = await body.evaluate((el) => [el.scrollHeight, el.clientHeight]);
  expect(scrollHeight, "the body overflows").toBeGreaterThan(clientHeight);
  return body;
}

async function belowTheBar(page: Page, dialog: ReturnType<Page["getByRole"]>) {
  const bar = (await page.locator("header.titlebar").boundingBox())!;
  const box = (await dialog.boundingBox())!;
  expect(box.y, "the dialog starts below the title bar").toBeGreaterThanOrEqual(bar.y + bar.height);
}

test.describe("dialogs at the minimum window, 480x360", () => {
  test.use({ viewport: { width: 480, height: 360 } });

  test("the SSH form: Connect stays on screen, and the body scrolls to the rest", async ({ page }) => {
    await openShell(page, { chrome: "linux" });
    const dialog = await openSsh(page);
    await belowTheBar(page, dialog);
    await expect(page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    const body = await bodyScrolls(dialog);
    const name = dialog.getByLabel(/Profile name/);
    await name.scrollIntoViewIfNeeded();
    await expect(name).toBeInViewport({ ratio: 1 });
    expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true })).toBeInViewport({ ratio: 1 });
  });

  test("any dialog: the Auto warning's actions stay on screen and its text scrolls", async ({ page }) => {
    await openShell(page, { chrome: "windows" });
    await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
    await page.getByRole("group", { name: "Slack" }).getByText("Auto", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Turn on Auto for Slack?" });
    await belowTheBar(page, dialog);
    await expect(dialog.getByRole("button", { name: "Keep drafts" })).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("button", { name: "Turn on Auto" })).toBeInViewport({ ratio: 1 });
    await bodyScrolls(dialog);
    const field = dialog.getByRole("textbox");
    await field.scrollIntoViewIfNeeded();
    await expect(field).toBeInViewport({ ratio: 1 });
  });
});

test.describe("a long SSH dialog at 960x640: 9 saved + 5 recent", () => {
  test.use({ viewport: { width: 960, height: 640 } });

  test("Cancel stays on screen; the last rows and New connection… are reachable by scrolling", async ({ page }) => {
    const at = Date.UTC(2026, 10, 29, 9, 0);
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india"];
    await page.addInitScript((sessions) => {
      if (window !== window.parent) return;
      localStorage.setItem("rlx.device.sessions.v1", JSON.stringify(sessions));
    }, {
      profiles: names.map((name, i) => ({ id: `p-${i}`, name: `Saved ${name}`, host: name, port: 22, username: "sam" })),
      recent: ["juliett", "kilo", "lima", "mike", "november"].map((name, i) => ({ host: name, port: 22, username: "sam", label: `sam@${name}`, at: at - i * 60_000 })),
    });
    await openShell(page, { chrome: "windows" });
    const dialog = await openSsh(page);
    await belowTheBar(page, dialog);
    await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    await bodyScrolls(dialog);
    for (const target of [dialog.getByRole("region", { name: "Recent" }).getByRole("button", { name: /^sam@november/ }), dialog.getByRole("button", { name: "New connection…" })]) {
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport({ ratio: 1 });
    }
    await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    await dialog.getByRole("button", { name: "New connection…" }).click();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Connect", exact: true })).toBeInViewport({ ratio: 1 });
  });
});

test.describe("the title bar at the minimum width, 480 px", () => {
  test.use({ viewport: { width: 480, height: 360 } });

  async function barFits(page: Page) {
    const [scrollWidth, clientWidth] = await page.locator("header.titlebar").evaluate((el) => [el.scrollWidth, el.clientWidth]);
    expect(scrollWidth, "the bar never overflows").toBeLessThanOrEqual(clientWidth);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "nor does the page").toBeLessThanOrEqual(480);
  }

  async function onScreenAndHittable(page: Page, button: ReturnType<Page["getByRole"]>, name: string) {
    await expect(button).toBeInViewport({ ratio: 1 });
    const b = (await button.boundingBox())!;
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("button")?.getAttribute("aria-label") ?? null, [b.x + b.width / 2, b.y + b.height / 2]);
    expect(hit, `${name} is what a click there hits`).toBe(name);
  }

  for (const os of ["windows", "linux"] as const) {
    test(`${os}: Minimize, Maximize and Close stay fully on screen and hit-testable, with a long session label too`, async ({ page }) => {
      await openShell(page, { chrome: os });
      for (const stage of ["Local", "a long SSH profile name"]) {
        if (stage !== "Local") {
          await connectNew(page, "devbox", { name: "The build server in the basement rack" });
          await expect(sessionLabel(page)).toHaveText("The build server in the basement rack");
        }
        await barFits(page);
        const windowButtons = page.getByRole("group", { name: "Window" });
        for (const name of ["Minimize", "Maximize", "Close"]) await onScreenAndHittable(page, windowButtons.getByRole("button", { name }), name);
        // The middle gave way: "+ New session" is its + alone here, still named, still on screen.
        await onScreenAndHittable(page, page.getByRole("group", { name: "New session" }).getByRole("button", { name: "New session" }), "New session");
        await expect(page.getByRole("group", { name: "New session" }).getByText("New session", { exact: true })).toBeHidden();
      }
      // Maximize still works from there.
      await page.getByRole("group", { name: "Window" }).getByRole("button", { name: "Maximize" }).click();
      await expect(page.getByRole("group", { name: "Window" }).getByRole("button", { name: "Restore" })).toBeInViewport({ ratio: 1 });
    });
  }

  test("macos: the bar fits beside the traffic lights", async ({ page }) => {
    await openShell(page, { chrome: "macos" });
    await barFits(page);
    await expect(page.getByRole("button", { name: "About rlx" })).toBeInViewport({ ratio: 1 });
  });
});

test.describe("window chrome", () => {
  for (const os of ["windows", "linux"] as const) {
    test(`${os}: the app draws minimize, maximize and close at the bar's right end`, async ({ page }) => {
      await openShell(page, { chrome: os });
      const bar = page.locator("header.titlebar");
      await expect(bar).toHaveAttribute("data-tauri-drag-region");
      const buttons = bar.getByRole("group", { name: "Window" }).getByRole("button");
      await expect(buttons).toHaveText(["", "", ""]);
      await expect(buttons.nth(0)).toHaveAccessibleName("Minimize");
      await expect(buttons.nth(2)).toHaveAccessibleName("Close");
      const barBox = (await bar.boundingBox())!;
      const closeBox = (await buttons.nth(2).boundingBox())!;
      expect(barBox.x + barBox.width - (closeBox.x + closeBox.width)).toBeLessThan(16);
      await buttons.nth(1).click();
      await expect(buttons.nth(1)).toHaveAccessibleName("Restore");
      await buttons.nth(1).click();
      await expect(buttons.nth(1)).toHaveAccessibleName("Maximize");
      // Linux draws a 1 px frame; the edges resize through Tauri's own undecorated resizing.
      await expect(page.locator(".window")).toHaveClass(os === "linux" ? /window--framed/ : /^(?!.*window--framed)/);
    });
  }

  test("macos: no drawn controls; the bar keeps the traffic lights' space on the left", async ({ page }) => {
    await openShell(page, { chrome: "macos" });
    const bar = page.locator("header.titlebar");
    await expect(bar).toHaveClass(/titlebar--overlay/);
    await expect(bar.getByRole("group", { name: "Window" })).toHaveCount(0);
    const mark = (await bar.locator("svg").first().boundingBox())!;
    expect(mark.x).toBeGreaterThanOrEqual(72);
  });

  test("a dialog's scrim stays under the bar: the window's buttons and drag work, and a press on the bar doesn't cancel", async ({ page }) => {
    await openShell(page, { chrome: "windows" });
    await connectNew(page, "newbox", { save: false });
    const hostKey = page.getByRole("dialog", { name: "New host" });
    await expect(hostKey).toBeVisible();

    // What's under each window button is that button, not the scrim (the ui-tester's measure).
    for (const name of ["Minimize", "Maximize", "Close"]) {
      const button = page.getByRole("group", { name: "Window" }).getByRole("button", { name });
      const b = (await button.boundingBox())!;
      const under = await page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest("button")?.getAttribute("aria-label") ?? null, [b.x + b.width / 2, b.y + b.height / 2]);
      expect(under, `${name} is above the scrim`).toBe(name);
    }

    // What's under the bar's empty middle is the bar (a drag region), not the scrim.
    const spacer = page.locator("header.titlebar .titlebar__spacer");
    const box = (await spacer.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    expect(await page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest("[data-tauri-drag-region]") !== null, [x, y])).toBe(true);
    await page.mouse.click(x, y);
    await page.mouse.dblclick(x, y);
    await expect(hostKey).toBeVisible();

    // The window's own buttons work; the bar's app controls wait for the dialog.
    const windowButtons = page.getByRole("group", { name: "Window" });
    await windowButtons.getByRole("button", { name: "Maximize" }).click();
    await expect(windowButtons.getByRole("button", { name: "Restore" })).toBeVisible();
    await expect(page.locator("header.titlebar .titlebar__tools")).toHaveAttribute("inert", "");
    await expect(page.locator("header.titlebar .titlebar__nav")).toHaveAttribute("inert", "");
    await expect(page.locator("header.titlebar .session-controls__actions")).toHaveAttribute("inert", "");
    await expect(hostKey).toBeVisible();

    // The connect carries on.
    await hostKey.getByRole("button", { name: "Trust and connect" }).click();
    await page.getByRole("dialog", { name: "Password" }).getByLabel(/Password for/).fill(PASSWORD);
    await page.keyboard.press("Enter");
    await expect(sessionLabel(page)).toHaveText("sam@newbox");
    await expect(page.locator("header.titlebar .titlebar__tools")).not.toHaveAttribute("inert");
  });

  test("setup has the window's controls too", async ({ page }) => {
    await openShell(page, { chrome: "windows", onboarded: false });
    await expect(page.getByRole("group", { name: "Window" }).getByRole("button", { name: "Close" })).toBeVisible();
  });
});
