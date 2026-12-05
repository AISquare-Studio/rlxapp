import { expect, test, type Page } from "@playwright/test";
import { openDashboard, openShell } from "./helpers.ts";

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

test("every screen is reachable by clicking from Developer, where the app opens, with no console errors", async ({ page }) => {
  const errors = watchErrors(page);
  await openShell(page);
  const nav = page.getByRole("navigation", { name: "Navigation" });
  // The window is a 2-way split on every screen: the left pane and the centre, one divider.
  const twoPanes = async () => {
    await expect(page.locator("[data-testid=shell-body] > [data-pane]")).toHaveCount(2);
    await expect(page.locator("[role=separator][aria-orientation=vertical]")).toHaveCount(1);
  };
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();
  await expect(nav.getByRole("button")).toHaveText(["Developer", "Dashboard", "Settings"]);
  await twoPanes();
  for (const state of ["Queued", "Running", "Needs you", "Done", "Failed"]) {
    await expect(page.getByRole("region", { name: state })).toBeVisible({ timeout: 10_000 });
  }
  await page.getByRole("region", { name: "Running" }).getByRole("button").first().click();
  await expect(page.getByTestId("task-log")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
  for (const name of ["Fleet", "Board", "Panes"]) {
    await page.getByRole("tab", { name }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await twoPanes();
  }
  await expect(page.getByTestId("pane-output")).toContainText("Build the pricing table");
  await page.getByRole("button", { name: /Open in terminal/ }).click();
  await expect(page.getByText(/Opening rlx in your terminal/)).toBeVisible();

  await nav.getByRole("button", { name: "Dashboard" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible();
  await twoPanes();
  // Declarative by default: rlx draws agent-made widgets itself, with no frame.
  await expect(page.getByRole("region", { name: "Open pull requests" }).getByTestId("declarative-body")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);

  await nav.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await twoPanes();
  await expect(page.locator(".settings__section h2")).toHaveText(["Appearance", "Developer", "About"]);
  await expect(page.getByRole("switch", { name: /Developer mode/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("every control is reachable with Tab and shows a focus ring", async ({ page }) => {
  await openShell(page);
  await openDashboard(page);
  const seen = new Set<string>();
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(async () => {
      // Let React render any focus state (the widget wrapper's ring) before reading styles.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      // A focused iframe's ring is drawn by its wrapper (:focus-within).
      const style = getComputedStyle(el.tagName === "IFRAME" && el.parentElement ? el.parentElement : el);
      return { key: `${el.tagName}:${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30)}`, outline: style.outlineStyle };
    });
    if (!info) continue;
    expect(info.outline, `${info.key} has no visible focus ring`).not.toBe("none");
    seen.add(info.key);
  }
  expect(seen.size).toBeGreaterThan(20);
});

test("prefers-reduced-motion turns animations off", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openShell(page);
  await page.locator(".button").first().waitFor();
  const duration = await page.evaluate(() => getComputedStyle(document.querySelector(".button")!).transitionDuration);
  expect(duration).toBe("0s");
});
