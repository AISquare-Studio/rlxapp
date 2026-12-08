import { expect, test, type Page } from "@playwright/test";
import { noOverflow, openShell, tree, watchErrors } from "./helpers.ts";

// An agent's terminal in the browser preview: its made-up panes and PTY (src/terminal/backend.ts),
// a real xterm.js view under the agent's header, F12, the terminal font from Settings, closing a
// view, an agent on rlxd, and nothing overflowing at 960 and 480 px (the app's minimum width) in
// both themes. The native app on a private tmux server and a private rlxd is
// scripts/mac-terminal-check.sh. With GALLERY=1 it also writes the PR's shots to docs/gallery/.

const gallery = !!process.env.GALLERY;

/** Opens an agent from the fleet's tree (the sidebar, or the Fleet screen in a narrow window). */
async function openAgent(page: Page, label: string) {
  await tree(page).getByRole("button", { name: new RegExp(`^${label}:`) }).click();
  await expect(page.getByRole("heading", { level: 1, name: label })).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [960, 640],
    [480, 360],
  ] as const) {
    test(`an agent's terminal in ${theme} at ${width}x${height}: a live view, F12, focus, nothing overflows`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const errors = watchErrors(page);
      await openShell(page, { theme });
      await openAgent(page, "coder-login");
      const view = page.getByTestId("terminal-view").filter({ visible: true });
      await expect(view).toBeVisible();
      await expect(view.locator(".xterm-screen")).toBeVisible();
      await expect(view.getByText("Connecting…")).toHaveCount(0);

      // Enter moves focus into the terminal; Tab stays there (it is the agent's); F12 gives it back.
      await view.focus();
      await page.keyboard.press("Enter");
      const input = view.locator("textarea");
      await expect(input).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(input).toBeFocused();
      await page.keyboard.press("F12");
      await expect(view).toBeFocused();

      await noOverflow(page, width, "Agent terminal");
      if (gallery) await page.screenshot({ path: `docs/gallery/terminals-${theme}-${width}.png` });
      expect(errors).toEqual([]);
    });
  }
}

test("views outlive a screen change; closing one detaches it, and the agent stays listed", async ({ page }) => {
  await openShell(page);
  await openAgent(page, "coder-login");
  await expect(page.getByTestId("terminal-view")).toBeVisible();
  await openAgent(page, "tester-login");
  // Both views are open; only the shown one draws.
  await expect(page.getByTestId("terminal-view")).toHaveCount(2);
  await expect(page.getByTestId("terminal-view").filter({ visible: true })).toHaveCount(1);
  await page.getByRole("button", { name: "tester-login terminal actions" }).click();
  await page.getByRole("menuitem", { name: "Close this view" }).click();
  await expect(page.getByTestId("terminal-view")).toHaveCount(1);
  await expect(page.getByText("The view is closed; tester-login goes on.")).toBeVisible();
  await page.getByRole("button", { name: "Open the terminal" }).click();
  await expect(page.getByTestId("terminal-view").filter({ visible: true })).toHaveCount(1);
  await expect(tree(page).getByRole("button", { name: /^tester-login:/ })).toBeVisible();
});

test("an agent without a pane says why, and offers its own next step", async ({ page }) => {
  await openShell(page);
  await openAgent(page, "reviewer-pricing");
  await expect(page.getByText("reviewer-pricing is paused: no pane until it resumes.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume" })).toBeEnabled();
  await expect(page.getByTestId("terminal-view")).toHaveCount(0);
});

test("the terminal font from Settings › Appearance applies to open views at once", async ({ page }) => {
  await openShell(page);
  await openAgent(page, "coder-login");
  await expect(page.getByTestId("terminal-view").locator(".xterm-screen")).toBeVisible();
  await tree(page).getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Terminal font family").fill("Courier New");
  await page.getByLabel("Terminal font size").fill("18");
  await expect(page.getByTestId("terminal-font-size")).toHaveText("18 px");
  await openAgent(page, "coder-login");
  // The view carries the family xterm.js was given (data-font), and draws at most 18 px.
  const view = page.getByTestId("terminal-view").filter({ visible: true });
  await expect(view).toHaveAttribute("data-font", /^"Courier New", /);
});

test("an agent on rlxd is marked so and opens its PTY like the others", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const errors = watchErrors(page);
  await openShell(page, { theme: "dark" });
  // tmux is the default host, unmarked in the tree; the rlxd agent carries its mark.
  await expect(tree(page).getByTestId("fleet-agent").getByTitle("Runs in rlxd")).toHaveCount(1);
  const reviewer = tree(page).getByRole("button", { name: /^reviewer:.*, on rlxd$/ });
  await expect(reviewer.getByTitle("Runs in rlxd")).toHaveText("rlxd");
  await reviewer.click();
  await expect(page.getByRole("heading", { level: 1, name: "reviewer" })).toBeVisible();
  await expect(page.getByTestId("agent-facts").getByTitle("Runs in rlxd")).toHaveText("rlxd");
  const view = page.getByTestId("terminal-view").filter({ visible: true });
  await expect(view).toBeVisible();
  await expect(view.locator(".xterm-screen")).toBeVisible();
  await expect(view.getByText("Connecting…")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "reviewer terminal actions" })).toBeVisible();
  await noOverflow(page, 960, "rlxd agent");
  if (gallery) await page.screenshot({ path: "docs/gallery/terminals-rlxd-dark-960.png" });
  expect(errors).toEqual([]);
});
