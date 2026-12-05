import { test, type Page } from "@playwright/test";
import { openDashboard, openShell } from "./helpers.ts";

// The PR's screenshot gallery: the developer app's screens in the rlx theme and in rlx light.
// Runs only with GALLERY=1 (`npm run gallery`); writes docs/gallery/<theme>-<screen>.png. The
// general-user app's gallery spec and shots are in deprecated/.
test.skip(!process.env.GALLERY, "set GALLERY=1 to capture the gallery");

const shot = (page: Page, name: string) => page.screenshot({ path: `docs/gallery/${name}.png` });

for (const theme of ["dark", "light"] as const) {
  const label = theme === "dark" ? "rlx" : "rlx-light";

  test(`Developer, the Dashboard and Settings in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const nav = page.getByRole("navigation", { name: "Navigation" });

    // The app opens on Developer.
    await page.getByRole("region", { name: "Running" }).waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1500);
    await shot(page, `${label}-22-dev-runs`);
    await page.getByRole("region", { name: "Running" }).getByRole("button").first().click();
    await page.waitForTimeout(2500);
    await shot(page, `${label}-23-dev-run-log`);
    for (const [name, file] of [
      ["Fleet", "24-dev-fleet"],
      ["Board", "25-dev-board"],
      ["Panes", "26-dev-panes"],
    ] as const) {
      await page.getByRole("tab", { name }).click();
      await page.waitForTimeout(name === "Panes" ? 3000 : 300);
      await shot(page, `${label}-${file}`);
    }

    await openDashboard(page);
    await page.getByRole("region", { name: "Open pull requests" }).getByTestId("declarative-body").waitFor();
    await page.waitForTimeout(800);
    await shot(page, `${label}-05-home`);

    await nav.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("heading", { level: 2, name: "Appearance" }).waitFor();
    await page.waitForTimeout(300);
    await shot(page, `${label}-20-settings`);
  });
}
