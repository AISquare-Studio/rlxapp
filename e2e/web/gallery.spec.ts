import { test, type Page } from "@playwright/test";
import { openDashboard, openShell } from "./helpers.ts";

// The PR's screenshot gallery: the developer app's screens in the rlx theme and in rlx light
// (the fleet shell's are fleet.spec.ts's, at 960 and 480 px).
// Runs only with GALLERY=1 (`npm run gallery`); writes docs/gallery/<theme>-<screen>.png. The
// general-user app's gallery spec and shots are in deprecated/.
test.skip(!process.env.GALLERY, "set GALLERY=1 to capture the gallery");

const shot = (page: Page, name: string) => page.screenshot({ path: `docs/gallery/${name}.png` });

for (const theme of ["dark", "light"] as const) {
  const label = theme === "dark" ? "rlx" : "rlx-light";

  // The fleet shell's screens are fleet.spec.ts's (docs/gallery/<theme>-6x-…-<width>.png).
  test(`the dashboard Main and Settings in ${label}`, async ({ page }) => {
    await openShell(page, { theme });
    const nav = page.getByRole("navigation", { name: "Navigation" });
    await page.getByRole("heading", { level: 1, name: "Fleet" }).waitFor();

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
