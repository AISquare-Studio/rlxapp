import { expect, test } from "@playwright/test";
import { EXAMPLE_SPECS } from "../../src/core/widgetExamples.ts";
import { noOverflow, openDashboard, openShell, toTree, watchErrors } from "./helpers.ts";

// What fleet agents' dashboard tools look like in the app: a widget an agent pushes its data to
// (who made it, and when the data came, revealed), and Settings › Agents with the one command
// that registers the tools. Nothing overflows at 960 and 480 px, dark and light. With GALLERY=1
// it also writes the PR's shots to docs/gallery/.

const gallery = !!process.env.GALLERY;
const iso = (ms: number) => new Date(ms).toISOString();

/** Main with a clock and a pushed widget a fleet agent (the preview fleet's amber-otter coder-1) made and pushed to two minutes ago. */
function seed() {
  const now = Date.now();
  const at = iso(now - 3 * 24 * 60 * 60_000);
  const deploys = EXAMPLE_SPECS.find((s) => s.id === "recent-deploys");
  if (!deploys) throw new Error("the deploys example");
  const { refresh: _refresh, ...rest } = deploys;
  const spec = { ...rest, title: "Deploys", source: { kind: "pushed" } };
  const data = {
    deployments: [
      { service: "api", status: "live", when: "2 min ago", url: "https://example.com/deploys/1" },
      { service: "web", status: "live", when: "1 h ago", url: "https://example.com/deploys/2" },
      { service: "worker", status: "rolled back", when: "yesterday", url: "https://example.com/deploys/3" },
    ],
  };
  return {
    version: 1,
    migrated: true,
    widgets: [
      { id: "w_clock2345ab", kind: "builtin", type: "clock", config: { hour12: false }, created_at: at, created_by: "user" },
      { id: "w_deplo2345ab", kind: "declarative", spec, state: { data, pushedAt: iso(now - 2 * 60_000) }, created_at: at, created_by: "agent:prj_preview_app.coder-1" },
    ],
    dashboards: [
      {
        id: "d_main234567a",
        name: "Main",
        created_at: at,
        updated_at: at,
        placements: [
          { widget_id: "w_clock2345ab", order: 0, size: "s" },
          { widget_id: "w_deplo2345ab", order: 1, size: "m" },
        ],
      },
    ],
    pending: [],
  };
}

/** Where each line of an element's text starts, as laid out: offsets into its text. */
function lineStarts(element: Element): { text: string; starts: number[] } {
  const starts: number[] = [];
  let offset = 0;
  let top = -Infinity;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    for (let i = 0; i < length; i++) {
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      // A space where the line breaks hangs at the end of the line before, or takes no room.
      const rect = range.getClientRects()[0];
      if (rect && rect.width > 0 && rect.top > top + 1) {
        starts.push(offset + i);
        top = rect.top;
      }
    }
    offset += length;
  }
  return { text: element.textContent ?? "", starts };
}

for (const theme of ["dark", "light"] as const) {
  for (const width of [960, 480] as const) {
    test(`a pushed widget and Settings › Agents in ${theme} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      const errors = watchErrors(page);
      await openShell(page, { theme, dashboards: seed() });
      const label = theme === "dark" ? "rlx" : "rlx-light";
      const shot = async (name: string) => {
        if (!gallery) return;
        await page.waitForTimeout(400);
        await page.screenshot({ path: `docs/gallery/${label}-${name}-${width}.png` });
      };
      await page.getByRole("banner").waitFor();
      await toTree(page, width < 720);
      await openDashboard(page);

      const tile = page.getByRole("region", { name: "Deploys" });
      await expect(tile.getByTestId("declarative-widget")).toHaveAttribute("data-source", "pushed");
      await expect(tile.getByTestId("decl-meta")).toContainText("From coder-1 (amber-otter)");
      await expect(tile.getByRole("table")).toContainText("rolled back");
      // When the data came is secondary: revealed on hover or focus.
      const updated = tile.getByTestId("decl-updated");
      await expect(updated).toHaveText("updated 2 min ago");
      await tile.getByTestId("decl-meta").hover();
      await expect(updated).toBeVisible();
      await noOverflow(page, width, "a pushed widget");
      await shot("86-pushed-widget");

      await toTree(page, width < 720);
      await page.getByRole("navigation", { name: "Navigation" }).getByRole("button", { name: "Settings" }).click();
      const agents = page.getByRole("region", { name: "Agents" });
      await agents.scrollIntoViewIfNeeded();
      await expect(agents.getByTestId("mcp-command")).toHaveText(/^claude mcp add --scope user rlx-dashboards -- '.+' mcp$/);
      // A narrow window wraps it between words, or in the path after a '/': every line after the
      // first starts a word or a path's piece. Nothing in it scrolls (the path is wider than the
      // box at 480 px), and its text is the command exactly.
      const { text, starts } = await agents.getByTestId("mcp-command").evaluate(lineStarts);
      if (width === 480) expect(starts.length, "it wraps at 480 px").toBeGreaterThan(1);
      for (const at of starts.slice(1)) expect([" ", "/"], `a line starts inside a word: …${text.slice(at - 6, at)}|${text.slice(at, at + 6)}…`).toContain(text[at - 1]);
      const fits = await agents.getByTestId("mcp-command").evaluate((code) => ({ scroll: code.scrollWidth, client: code.clientWidth }));
      expect(fits.scroll, "the command scrolls in its box").toBeLessThanOrEqual(fits.client);
      await expect(agents.getByRole("button", { name: "Copy the command" })).toBeVisible();
      await noOverflow(page, width, "Settings › Agents");
      await shot("87-settings-agents");
      // Copied: a check on the button for a moment, and the command's box keeps its width.
      const box = agents.getByTestId("mcp-command");
      const before = await box.evaluate((code) => code.getBoundingClientRect().width);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await agents.getByRole("button", { name: "Copy the command" }).click();
      await expect(agents.getByRole("button", { name: "Copy the command" })).toHaveAttribute("title", "Copied");
      expect(await box.evaluate((code) => code.getBoundingClientRect().width)).toBe(before);
      await expect(agents.getByRole("button", { name: "Copy the command" })).toHaveAttribute("title", "Copy", { timeout: 4000 });
      expect(errors).toEqual([]);
    });
  }
}
