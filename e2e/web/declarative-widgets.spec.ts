import { expect, test, type Locator } from "@playwright/test";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../../src/core/widgetExamples.ts";
import { openAsk, openDashboard, openShell } from "./helpers.ts";

// Declarative agent-made widgets in the browser preview: Ask → spec → preview → Add puts one on
// a dashboard, drawn by rlx with no frame. (Custom HTML widgets are deprecated.)

test("Ask → preview → Add puts a declarative widget on the dashboard, with no iframe anywhere", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await openShell(page);
  await openDashboard(page);
  await openAsk(page);
  const dialog = page.getByRole("dialog", { name: "Ask an agent to make a widget" });
  await dialog.getByRole("textbox").fill("Unread email by sender");
  await dialog.getByRole("button", { name: "Make it" }).click();
  const preview = dialog.getByTestId("widget-preview");
  await expect(preview.getByRole("heading", { name: "Unread by sender" })).toBeVisible();
  await expect(preview.locator("[data-layout='chart']")).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "Custom HTML" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add to Main" }).click();
  const tile = page.getByRole("region", { name: "Unread by sender" });
  await expect(tile.getByText("Tom Okafor")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("tile titles keep one line at 1280, the tools take no room at rest, and a cut title shows in full on focus and hover", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  // The longest title a spec may have (80 characters).
  const long = "Open pull requests waiting on my review in web, api, mobile, docs and infra repo";
  const signups = EXAMPLE_SPECS.find((s) => s.id === "signups-this-week")!;
  // Small tiles (one column), where a long title is cut.
  const at = "2026-12-01T09:00:00.000Z";
  const widgets = [OPEN_PRS_SPEC, signups, { ...OPEN_PRS_SPEC, id: "long-prs", title: long }].map((spec) => ({ id: `w_${spec.id.replace(/-/g, "")}`, kind: "declarative", spec, created_at: at, created_by: "user" }));
  const main = { id: "d_main234567a", name: "Main", created_at: at, updated_at: at, placements: widgets.map((w, order) => ({ widget_id: w.id, order, size: "s" })) };
  await openShell(page, { dashboards: { version: 1, migrated: true, widgets, dashboards: [main], pending: [] } });
  await openDashboard(page);
  // How many lines the title's text takes, and whether it's cut off.
  const lines = (tile: Locator) =>
    tile.locator(".widget__name").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    });
  const cut = (tile: Locator) => tile.locator(".widget__name").evaluate((el) => el.scrollWidth > el.clientWidth);

  for (const title of ["Open pull requests", "Signups this week", long]) {
    const tile = page.getByRole("region", { name: title, exact: true });
    await tile.getByTestId("declarative-body").waitFor();
    expect(await lines(tile), title).toBe(1);
    // At rest the tools are hidden and reserve nothing, so a title that fits isn't cut.
    if (title !== long) expect(await cut(tile), title).toBe(false);
  }

  const tile = page.getByRole("region", { name: long, exact: true });
  const full = tile.getByTestId("widget-full-title");
  expect(await cut(tile)).toBe(true);
  await expect(full).toBeHidden();
  // Keyboard focus on the tile's tools shows the whole title.
  await tile.getByRole("button", { name: `${long} options` }).focus();
  await expect(full).toBeVisible();
  await expect(full).toHaveText(long);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(full).toBeHidden();
  // So does hovering the header (its title's start: the revealed tools sit over its end).
  await tile.locator(".widget__name").hover({ position: { x: 8, y: 8 } });
  await expect(full).toBeVisible();
});
