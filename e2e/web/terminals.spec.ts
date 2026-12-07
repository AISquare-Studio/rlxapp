import { expect, test, type Page } from "@playwright/test";
import { openShell } from "./helpers.ts";

// Developer › Terminals in the browser preview: its made-up agents (src/terminal/backend.ts),
// a real xterm.js view, F12, and no overflow at 960 and 480 px (the app's minimum width). The native app on a private tmux
// server is scripts/mac-terminal-check.sh.

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function openTerminals(page: Page, theme: "dark" | "light") {
  await openShell(page, { theme });
  await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Developer" }).click();
  await page.getByRole("tab", { name: "Terminals", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Developer" })).toHaveAttribute("aria-current", "page");
}

/**
 * Nothing of the screen's own sticks out: the page never scrolls sideways, and every part of the
 * agent list and the view's head stays inside the screen. A pane wider than the box at the
 * smallest font scrolls inside its own frame, by design. (The Developer bar above is shared by
 * every Developer tab and isn't checked here.)
 */
async function noOverflow(page: Page, width: number) {
  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(pageWidth, "the page never scrolls sideways").toBeLessThanOrEqual(width);
  const out = await page.evaluate(() => {
    const terms = document.querySelector(".terms");
    if (!terms) return ["no .terms"];
    const right = terms.getBoundingClientRect().right + 0.5;
    return [...terms.querySelectorAll("*")]
      .filter((el) => !el.closest(".term-view") && el.getBoundingClientRect().right > right)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
  });
  expect(out, "parts sticking out of the screen").toEqual([]);
}

const gallery = !!process.env.GALLERY;

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [960, 640],
    [480, 360],
  ] as const) {
    test(`Terminals in ${theme} at ${width}x${height}: agents, a live view, F12, nothing overflows`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const errors = watchErrors(page);
      await openTerminals(page, theme);

      // An agent with no pane can't be opened.
      await expect(page.getByRole("button", { name: /coder-old/ })).toBeDisabled();
      await page.getByRole("button", { name: /^manager/ }).click();
      const view = page.getByTestId("terminal-view");
      await expect(view).toBeVisible();
      await expect(view.locator(".xterm-screen")).toBeVisible();
      await expect(view.getByText("Connecting…")).toHaveCount(0);

      // Focus is in the terminal: Tab stays there (it is the agent's), F12 hands focus back.
      const input = view.locator("textarea");
      await expect(input).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(input).toBeFocused();
      await page.keyboard.press("F12");
      await expect(view).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(input).toBeFocused();

      await noOverflow(page, width);
      if (gallery) await page.screenshot({ path: `docs/gallery/terminals-${theme}-${width}.png` });
      expect(errors).toEqual([]);
    });
  }
}

test("closing a view detaches it; the agent stays listed", async ({ page }) => {
  await openTerminals(page, "dark");
  await page.getByRole("button", { name: /^manager/ }).click();
  await expect(page.getByTestId("terminal-view")).toBeVisible();
  await page.getByRole("button", { name: "manager terminal actions" }).click();
  await page.getByRole("menuitem", { name: "Close this view" }).click();
  await expect(page.getByTestId("terminal-view")).toHaveCount(0);
  await expect(page.getByText("Pick an agent to see its terminal.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^manager/ })).toBeEnabled();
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
