import { describe, expect, it } from "vitest";
import { countsDown, liveDetail, resetDistance } from "./model.ts";

const NOW = Date.parse("2026-12-13T10:00:00Z");
const MIN = 60_000;

describe("a limit's countdown, counted here (the follow stream prints no line when only the clock moves)", () => {
  it("says the distance as rlx's format_reset does", () => {
    const at = (ms: number) => resetDistance(NOW + ms, NOW);
    expect(at(30_000)).toBe("in 1m");
    expect(at(45 * MIN)).toBe("in 45m");
    expect(at(3 * 60 * MIN)).toBe("in 3h");
    expect(at(125 * MIN)).toBe("in 2h 05m");
    expect(at(130 * MIN)).toBe("in 2h 10m");
    expect(at(2 * 24 * 60 * MIN)).toBe("in 2d");
    expect(at((2 * 24 + 4) * 60 * MIN + 59 * MIN)).toBe("in 2d 4h");
    expect(at(0)).toBe("now");
    expect(at(-MIN)).toBe("now");
  });

  it("replaces only rlx's distance in the detail, from limitResetsAt; the clock time it named stays", () => {
    // Printed half an hour ago, and not again since: the stream had nothing new to say.
    const agent = { detail: "limit resets in 2h 40m (12:10)", limitResetsAt: "2026-12-13T12:10:00Z" };
    expect(countsDown(agent)).toBe(true);
    expect(liveDetail(agent, NOW)).toBe("limit resets in 2h 10m (12:10)");
    expect(liveDetail(agent, NOW + 2 * 60 * MIN)).toBe("limit resets in 10m (12:10)");
    expect(liveDetail(agent, NOW + 3 * 60 * MIN)).toBe("limit resets now");
    expect(liveDetail({ detail: "limit resets in 12m", limitResetsAt: "2026-12-13T10:05:00Z" }, NOW)).toBe("limit resets in 5m");
  });

  it("leaves every other detail as rlx wrote it, and repaints nothing for it", () => {
    for (const agent of [
      { detail: "usage limit", limitResetsAt: null },
      { detail: "limit resets in 2h 10m (12:10)", limitResetsAt: null },
      { detail: "editing src/app.ts", limitResetsAt: "2026-12-13T12:10:00Z" },
      { detail: null, limitResetsAt: "2026-12-13T12:10:00Z" },
      { detail: "limit resets in 2h (12:10)", limitResetsAt: "not a time" },
    ]) {
      expect(liveDetail(agent, NOW)).toBe(agent.detail);
    }
    expect(countsDown({ detail: "usage limit", limitResetsAt: null })).toBe(false);
    expect(countsDown({ detail: "editing src/app.ts", limitResetsAt: "2026-12-13T12:10:00Z" })).toBe(false);
  });
});
