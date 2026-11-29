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
  await dialog.getByLabel("Host").fill(host);
  await dialog.getByLabel("Username").fill("sam");
  if (options.save === false) await dialog.getByLabel("Save as profile").uncheck();
  if (options.name) await dialog.getByLabel(/Profile name/).fill(options.name);
  await page.getByRole("button", { name: "Connect" }).click();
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
    await expect(page.getByRole("button", { name: "Connect" })).toBeDisabled();

    await connectNew(page, "devbox", { name: "Dev box", open: true });
    await expect(sessionLabel(page)).toHaveText("Dev box");

    // Back to Local, then pick it from Saved; Recent lists it too.
    await page.getByRole("group", { name: "New session" }).getByRole("button", { name: "New session" }).click();
    await expect(sessionLabel(page)).toHaveText("Local");
    const again = await openSsh(page);
    const saved = again.getByRole("region", { name: "Saved" });
    await expect(saved.getByRole("button", { name: /^Dev box/ })).toBeVisible();
    await expect(again.getByRole("region", { name: "Recent" }).getByRole("button", { name: /^Dev box/ })).toBeVisible();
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

    // 3. Installed but stopped: started, with progress and no error.
    await connectNew(page, "sleepy", { save: false });
    const starting = page.getByRole("dialog", { name: "Starting rlx" });
    await expect(starting.getByRole("progressbar")).toBeVisible();
    await expect(starting.getByRole("alert")).toHaveCount(0);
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
      await expect(page.getByTestId("resize-north")).toHaveCount(0);
      await buttons.nth(1).click();
      await expect(buttons.nth(1)).toHaveAccessibleName("Maximize");
      await expect(page.getByTestId("resize-north")).toHaveCount(os === "linux" ? 1 : 0);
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

  test("setup has the window's controls too", async ({ page }) => {
    await openShell(page, { chrome: "windows", onboarded: false });
    await expect(page.getByRole("group", { name: "Window" }).getByRole("button", { name: "Close" })).toBeVisible();
  });
});
