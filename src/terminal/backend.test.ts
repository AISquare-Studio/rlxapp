/**
 * The browser preview's agents (`npm run dev`, the UI and e2e tests): like a mixed rlx 0.11.0
 * fleet, they keep one agent on rlxd, opened by its PTY's id, and every other target is tmux's.
 * The fleet preview (src/fleet/preview.ts) lists the same rlxd agent.
 */
import { describe, expect, it } from "vitest";
import { previewFleetBackend } from "../fleet/preview.ts";
import { PREVIEW_AGENTS, PREVIEW_PTY, previewTerminalBackend } from "./backend.ts";
import type { PaneTarget, TerminalAgent, ViewEvent } from "./types.ts";

describe("the browser preview's agents", () => {
  it("has an agent on rlxd, and opens it by its pty id", async () => {
    const rlxd = PREVIEW_AGENTS.filter((a) => a.host === "rlxd");
    expect(rlxd).toHaveLength(1);
    const [agent] = rlxd as [TerminalAgent];
    expect(agent.target).toEqual({ host: "rlxd", ptyId: PREVIEW_PTY });
    expect(PREVIEW_PTY).toMatch(/^[0-9a-f]{32}$/);
    const preview = previewTerminalBackend();
    const events: ViewEvent[] = [];
    await preview.open(agent.target as PaneTarget, (e) => events.push(e));
    await Promise.resolve();
    expect(events[0]).toMatchObject({ kind: "screen" });
    expect((events[0] as { data: string }).data).toContain(`agent preview: ${agent.label}`);
  });

  it("keeps every agent's target on its own host", () => {
    for (const agent of PREVIEW_AGENTS.filter((a) => a.target)) {
      expect(agent.target?.host).toBe(agent.host);
    }
  });
});

describe("the browser preview's fleet", () => {
  it("lists one agent on rlxd, the same PTY, and every other target on tmux", async () => {
    const read = await previewFleetBackend().read({});
    const agents = read.lines.flatMap((line) => (line.kind === "project" ? line.project.agents : []));
    const rlxd = agents.filter((a) => a.host === "rlxd");
    expect(rlxd.map((a) => [a.label, a.target])).toEqual([["reviewer", { host: "rlxd", ptyId: PREVIEW_PTY }]]);
    for (const agent of agents.filter((a) => a.target)) {
      expect(agent.target?.host).toBe(agent.host);
    }
  });
});
