import { expect, test, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// An agent's terminal in the browser preview: its made-up panes (src/terminal/backend.ts), a
// real xterm.js view under the agent's header, F12, the terminal font from Settings, and closing
// a view. The native app on a private tmux server is scripts/mac-terminal-check.sh. Overflow at
// 480 and 960 px is fleet.spec.ts's, on every screen.

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/** Opens an agent from the fleet's tree (the sidebar, or the Fleet screen in a narrow window). */
async function openAgent(page: Page, label: string) {
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: new RegExp(`^${label}:`) }).click();
  await expect(page.getByRole("heading", { level: 1, name: label })).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test(`an agent's terminal in ${theme}: a live view, F12, focus`, async ({ page }) => {
    const errors = watchErrors(page);
    await openShell(page, { theme });
    await openAgent(page, "coder-login");
    const view = page.getByTestId("terminal-view");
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
    expect(errors).toEqual([]);
  });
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
  await expect(page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: /^tester-login:/ })).toBeVisible();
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
  const nav = page.getByRole("navigation", { name: "Navigation" });
  await nav.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Terminal font family").fill("Courier New");
  await page.getByLabel("Terminal font size").fill("18");
  await expect(page.getByTestId("terminal-font-size")).toHaveText("18 px");
  await openAgent(page, "coder-login");
  // The view carries the family xterm.js was given (data-font), and draws at most 18 px.
  const view = page.getByTestId("terminal-view").filter({ visible: true });
  await expect(view).toHaveAttribute("data-font", /^"Courier New", /);
});

test("an agent on rlxd is marked so and opens like the others", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const errors = watchErrors(page);
  await openTerminals(page, "dark");
  const agents = page.getByRole("region", { name: "Agents" });
  await expect(agents.getByRole("button", { name: /^manager/ }).getByTitle("Runs in tmux")).toHaveText("tmux");
  const reviewer = agents.getByRole("button", { name: /^reviewer/ });
  await expect(reviewer.getByTitle("Runs in rlxd")).toHaveText("rlxd");
  await reviewer.click();
  const view = page.getByTestId("terminal-view");
  await expect(view).toBeVisible();
  await expect(view.locator(".xterm-screen")).toBeVisible();
  await expect(view.getByText("Connecting…")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Terminal" }).getByRole("heading", { name: "reviewer" })).toBeVisible();
  await expect(page.getByRole("button", { name: "reviewer terminal actions" })).toBeVisible();
  await noOverflow(page, 960);
  if (gallery) await page.screenshot({ path: "docs/gallery/terminals-rlxd-dark-960.png" });
  expect(errors).toEqual([]);
});
