import { expect, test } from "@playwright/test";
import { OPEN_PRS_SPEC } from "../../src/core/widgetExamples.ts";
import { openDashboard, openShell } from "./helpers.ts";
import { readPng } from "./png.ts";

// A widget tile must show the theme, never an opaque white canvas (ui-tester #1752 found labels
// at 1.1:1 in every dark theme, in the Custom HTML frames that are now deprecated). The
// declarative tiles rlx draws itself are checked the same way. Sampled from real screenshots.

const cases = [
  { name: "rlx (dark)", theme: "dark", family: "rlx", panel: [0x1a, 0x1b, 0x20] },
  { name: "Catppuccin Mocha", theme: "dark", family: "catppuccin", panel: [0x31, 0x32, 0x44] },
  { name: "Solarized Dark", theme: "dark", family: "solarized", panel: null },
  { name: "rlx light", theme: "light", family: "rlx", panel: [0xec, 0xee, 0xf2] },
] as const;

for (const c of cases) {
  test(`a declarative widget tile shows the theme in ${c.name}`, async ({ page }) => {
    await openShell(page, { theme: c.theme, family: c.family, widgets: [{ id: "w-prs", type: "declarative", spec: OPEN_PRS_SPEC }] });
    await openDashboard(page);
    const tile = page.getByRole("region", { name: "Open pull requests" });
    await expect(tile.getByTestId("declarative-body")).toBeVisible();
    const shot = readPng(await tile.screenshot());
    // The bottom-right corner, inside the tile's padding: whatever the tile paints behind its content.
    const [r, g, b] = shot.at(shot.width - 8, shot.height - 8);
    expect([r, g, b], "the tile painted an opaque white canvas").not.toEqual([255, 255, 255]);
    if (c.theme === "dark") expect(Math.max(r, g, b), `background ${[r, g, b]} is not dark`).toBeLessThan(110);
    if (c.panel) {
      for (const [i, channel] of [r, g, b].entries()) expect(Math.abs(channel - (c.panel[i] ?? 0))).toBeLessThanOrEqual(6);
    }
  });
}
