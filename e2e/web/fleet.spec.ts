import { expect, test, type Page } from "@playwright/test";
import { openShell, type ShellOptions } from "./helpers.ts";

// The fleet shell in the browser preview (its made-up fleet, src/fleet/preview.ts): nothing
// overflows the centre on any screen at 960 and 480 px (the app's minimum width), dark and
// light; below 720 px the window shows one side at a time, as rlx's TUI does below 70 columns.
// Spawn is offered only with its host running, and shows rlx's hint as written. With GALLERY=1
// it also writes the PR's shots to docs/gallery/.

const gallery = !!process.env.GALLERY;

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/**
 * Nothing sticks out: the page never scrolls sideways, the centre never scrolls sideways, and
 * no part of the centre shows past its right edge (what an ancestor clips doesn't show). A pane
 * wider than its view scrolls inside its own frame, by design. An open dialog stays in the window.
 */
async function noOverflow(page: Page, width: number, where: string) {
  const found = await page.evaluate(() => {
    const out: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth}`);
    const main = document.querySelector("main");
    if (!main) return ["no main"];
    if (main.scrollWidth > main.clientWidth + 1) out.push(`centre scrolls sideways: ${main.scrollWidth} > ${main.clientWidth}`);
    const edge = main.getBoundingClientRect().right + 0.5;
    for (const el of main.querySelectorAll<HTMLElement>("*")) {
      if (el.closest(".term-view")) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      let right = rect.right;
      for (let up = el.parentElement; up && up !== main; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX !== "visible") right = Math.min(right, up.getBoundingClientRect().right);
      }
      if (right > edge) out.push(`${el.tagName.toLowerCase()}.${el.className} ${Math.round(right)} > ${Math.round(edge)}`);
    }
    for (const dialog of document.querySelectorAll<HTMLElement>("[role=dialog]")) {
      const rect = dialog.getBoundingClientRect();
      if (rect.left < 0 || rect.right > window.innerWidth + 0.5) out.push(`dialog ${Math.round(rect.left)}–${Math.round(rect.right)} outside the window`);
      if (dialog.scrollWidth > dialog.clientWidth + 1) out.push("dialog scrolls sideways");
    }
    return out;
  });
  expect(found, `${where} at ${width} px`).toEqual([]);
}

const tree = (page: Page) => page.getByRole("navigation", { name: "Navigation" });

/** Back to where the fleet's tree is: the sidebar, or the Fleet screen in a narrow window. */
async function toTree(page: Page, narrow: boolean) {
  if (!narrow || (await tree(page).isVisible())) return;
  await page.getByRole("list", { name: "Where you are" }).getByRole("button", { name: "Fleet" }).click();
  await expect(tree(page)).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [960, 640],
    [480, 640],
  ] as const) {
    const narrow = width < 720;
    test(`every fleet screen in ${theme} at ${width}x${height}: nothing overflows`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const errors = watchErrors(page);
      await openShell(page, { theme });
      const label = theme === "dark" ? "rlx" : "rlx-light";
      // Every screen at 960; at 480, the one-side layout's three telling ones.
      const shot = async (name: string) => {
        if (!gallery || (narrow && !["61-fleet", "65-agent", "66-spawn"].includes(name))) return;
        await page.waitForTimeout(400); // a dialog's fade-in, a view's first frame
        await page.screenshot({ path: `docs/gallery/${label}-${name}-${width}.png` });
      };

      // The Fleet screen: an overview beside the sidebar, or the tree itself when narrow.
      await expect(page.getByRole("heading", { level: 1, name: "Fleet" }).or(tree(page).getByTestId("fleet-tree")).first()).toBeVisible();
      await expect(tree(page).getByTestId("live-count")).toHaveText("4 live");
      await expect(page.locator("[data-pane=left]")).toHaveCount(narrow ? 0 : 1);
      await noOverflow(page, width, "Fleet");
      await shot("61-fleet");

      // A project's three tabs.
      await tree(page).getByRole("button", { name: /^demo-app:/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "demo-app" })).toBeVisible();
      await expect(page.getByTestId("terminal-view").filter({ visible: true })).toBeVisible();
      await noOverflow(page, width, "Manager");
      await shot("62-project-manager");
      await page.getByRole("tab", { name: "Board" }).click();
      await expect(page.getByTestId("board")).toContainText("Fix the flaky login test");
      await page.getByText("Fix the flaky login test", { exact: true }).click();
      await noOverflow(page, width, "Board");
      await shot("63-project-board");
      await page.getByRole("tab", { name: "Settings" }).click();
      await noOverflow(page, width, "Project settings");
      await shot("64-project-settings");

      // Agents: a live one with its terminal and details, a paused one, an exited one.
      await toTree(page, narrow);
      await tree(page).getByRole("button", { name: /^coder-login:/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "coder-login" })).toBeVisible();
      await expect(page.getByTestId("terminal-view").filter({ visible: true }).locator(".xterm-screen")).toBeVisible();
      await page.getByText("Details").click();
      await noOverflow(page, width, "Agent");
      await shot("65-agent");
      await page.getByText("Details").click();
      await page.getByRole("button", { name: "coder-login actions" }).click();
      await noOverflow(page, width, "Agent menu");
      await page.keyboard.press("Escape");
      await toTree(page, narrow);
      await tree(page).getByRole("button", { name: /^reviewer-pricing:/ }).click();
      await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
      await noOverflow(page, width, "Paused agent");
      await toTree(page, narrow);
      await tree(page).getByRole("button", { name: /^coder-rate-limit:/ }).click();
      await expect(page.getByRole("button", { name: "Restart…" })).toBeVisible();
      await page.getByRole("button", { name: "Restart…" }).click();
      await expect(page.getByRole("dialog", { name: "Restart coder-rate-limit?" })).toBeVisible();
      await noOverflow(page, width, "Restart confirm");
      await page.keyboard.press("Escape");

      // Spawn.
      await toTree(page, narrow);
      await tree(page).getByRole("button", { name: "Spawn agent" }).click();
      await expect(page.getByTestId("spawn-dialog")).toBeVisible();
      await noOverflow(page, width, "Spawn");
      await shot("66-spawn");
      await page.keyboard.press("Escape");

      // The Dashboard, Settings and the preview's Runs.
      for (const [name, file] of [
        ["Dashboard", "67-dashboard"],
        ["Settings", "68-settings"],
        ["Runs (preview)", "69-runs"],
      ] as const) {
        await toTree(page, narrow);
        await tree(page).getByRole("button", { name }).click();
        await expect(page.getByRole("heading", { level: 1, name: name.replace(" (preview)", "") })).toBeVisible();
        await noOverflow(page, width, name);
        await shot(file);
      }
      expect(errors).toEqual([]);
    });
  }

  test(`no fleet in ${theme}, at 960 and 480: the words and the command, nothing started`, async ({ page }) => {
    await openShell(page, { theme, fleet: { server: false, empty: true } });
    for (const width of [960, 480]) {
      await page.setViewportSize({ width, height: 640 });
      const none = page.getByTestId("no-fleet");
      await expect(none.getByRole("heading", { name: "No rlx fleet is running" })).toBeVisible();
      await expect(none.getByTestId("start-command")).toHaveText("rlx fleet spawn manager");
      await noOverflow(page, width, "No fleet");
      if (gallery && width === 960) await page.screenshot({ path: `docs/gallery/${theme === "dark" ? "rlx" : "rlx-light"}-70-no-fleet-${width}.png` });
    }
  });
}

async function spawnFrom(page: Page, options: ShellOptions["fleet"]) {
  await openShell(page, { fleet: options });
  await tree(page).getByRole("button", { name: /^demo-app:/ }).waitFor();
  await tree(page).getByRole("button", { name: "Spawn agent" }).click();
  return page.getByTestId("spawn-dialog");
}

test("Spawn is disabled while its host is down, and says how to start the fleet", async ({ page }) => {
  const form = await spawnFrom(page, { server: false });
  await expect(form.getByTestId("spawn-gate")).toHaveText("Start the fleet from a terminal first (rlx fleet spawn …)");
  await expect(page.getByRole("button", { name: "Spawn", exact: true })).toBeDisabled();
  if (gallery) await page.waitForTimeout(400);
  if (gallery) await page.screenshot({ path: "docs/gallery/rlx-71-spawn-host-down-960.png" });
});

test("Spawn shows host_unavailable's hint as rlx wrote it", async ({ page }) => {
  const hint = "rlxd isn't running: start it with `rlx daemon start`, or set fleet.host = tmux.";
  await spawnFrom(page, { spawnHint: hint, host: { state: "set", value: "rlxd" } });
  await page.getByRole("button", { name: "Spawn", exact: true }).click();
  await expect(page.getByTestId("spawn-refusal")).toHaveText(hint);
  if (gallery) await page.waitForTimeout(400);
  if (gallery) await page.screenshot({ path: "docs/gallery/rlx-72-spawn-hint-960.png" });
});

test("New agents start in: tmux, unchangeable, on an rlx before 0.11.0", async ({ page }) => {
  await openShell(page, { fleet: { host: { state: "unsupported" } } });
  await tree(page).getByRole("button", { name: "Settings" }).click();
  const field = page.getByTestId("fleet-host");
  await expect(field.getByLabel("tmux")).toBeChecked();
  await expect(field.getByLabel("tmux")).toBeDisabled();
  await expect(field.getByLabel("rlxd")).toBeDisabled();
  await expect(field.getByTestId("fleet-host-note")).toContainText("needs rlx 0.11.0");
});
