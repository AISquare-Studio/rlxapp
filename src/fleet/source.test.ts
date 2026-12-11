import { describe, expect, it } from "vitest";
import { previewTerminalBackend } from "../terminal/backend.ts";
import { PolledFleetSource, REFRESH, applyLines, merge, type Clock } from "./source.ts";
import type { FleetBackend, FleetLine, FleetProject, ReadRequest, WatchNotice } from "./types.ts";

/** A fake clock: timers run only when the test advances time. */
class FakeClock implements Clock {
  private at = 0;
  private timers = new Map<number, { due: number; fn: () => void }>();
  private next = 1;
  now = () => this.at;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.set(id, { due: this.at + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  /** Runs every timer due within `ms`, in order, letting each read's promise settle. */
  async advance(ms: number) {
    const end = this.at + ms;
    for (;;) {
      await settle();
      const [id, timer] = [...this.timers.entries()].sort((a, b) => a[1].due - b[1].due)[0] ?? [];
      if (id === undefined || !timer || timer.due > end) break;
      this.timers.delete(id);
      this.at = timer.due;
      timer.fn();
    }
    this.at = end;
    await settle();
  }
}

async function settle() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function project(id: string, states: string[]): FleetProject {
  return {
    id,
    name: id,
    codename: id,
    root: null,
    group: null,
    pinned: false,
    captured: false,
    tmuxSession: `asq-${id}`,
    spawnHost: null,
    listed: true,
    ended: 0,
    agents: states.map((state, i) => ({
      id: `${id}-${i}`,
      label: `agent-${i}`,
      role: "coder",
      state,
      detail: null,
      accountSlot: 1,
      taskId: null,
      branch: null,
      cwd: null,
      worktree: false,
      persona: null,
      model: null,
      effort: null,
      createdAt: null,
      endedAt: null,
      exitStatus: null,
      pausedAt: null,
      limitResetsAt: null,
      held: false,
      host: "tmux",
      target: null,
      cols: null,
      rows: null,
    })),
  };
}

/**
 * A backend that counts what rlx would run: a full read is `project list` plus one `fleet ls`
 * per project; a partial read one `fleet ls` per project asked.
 */
function countingBackend(projects: FleetProject[]) {
  const reads: { at: number; request: ReadRequest; rlx: number }[] = [];
  let onNotice: ((n: WatchNotice) => void) | null = null;
  // The last listener the source gave, kept after unwatch: a notice already on its way still lands.
  let lastListener: ((n: WatchNotice) => void) | null = null;
  let watches = 0;
  let unwatches = 0;
  let clock: FakeClock;
  const backend: FleetBackend = {
    read(request) {
      const asked = request.projects ? projects.filter((p) => request.projects!.includes(p.id)) : projects;
      reads.push({ at: clock.now(), request, rlx: (request.projects ? 0 : 1) + asked.length });
      const lines: FleetLine[] = asked.map((p) => ({ kind: "project", project: p }));
      if (!request.projects) lines.push({ kind: "synced", projects: asked.length });
      return Promise.resolve({ status: { state: "ready" }, server: true, problem: null, lines });
    },
    watch(listener) {
      watches += 1;
      onNotice = listener;
      lastListener = listener;
      return Promise.resolve();
    },
    unwatch() {
      unwatches += 1;
      // As the core's: the watcher's end is one last notice (`ended`), after the UI stopped.
      const last = onNotice;
      onNotice = null;
      queueMicrotask(() => last?.({ kind: "ended" }));
      return Promise.resolve();
    },
    act: () => Promise.reject(new Error("not here")),
    board: () => Promise.reject(new Error("not here")),
    host: () => Promise.resolve({ state: "unsupported" }),
    setHost: () => Promise.resolve({ state: "unsupported" }),
    terminals: previewTerminalBackend(),
  };
  return {
    backend,
    reads,
    notice: (n: WatchNotice) => onNotice?.(n),
    /** A notice that reaches the source's listener even after it unwatched (one in flight). */
    lateNotice: (n: WatchNotice) => lastListener?.(n),
    listening: () => onNotice !== null,
    counts: () => ({ watches, unwatches }),
    rlxCalls: () => reads.reduce((sum, r) => sum + r.rlx, 0),
    useClock(c: FakeClock) {
      clock = c;
    },
  };
}

const FLEET = [project("app", ["working", "waiting"]), project("api", ["limited", "exited"]), project("site", []), project("old", ["paused", "exited"])];

function rig(projects = FLEET) {
  const clock = new FakeClock();
  const fake = countingBackend(projects);
  fake.useClock(clock);
  const source = new PolledFleetSource(fake.backend, clock);
  return { clock, fake, source };
}

const MINUTE = 60_000;

describe("PolledFleetSource: no rlx call more often than the rules allow", () => {
  it("starts with one full read, then while focused asks only the projects with a live agent, every 30 s", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(0);
    expect(fake.reads).toHaveLength(1);
    expect(fake.reads[0]!.request).toEqual({});
    expect(fake.rlxCalls()).toBe(1 + 4);
    expect(source.getState().projects.map((p) => p.id)).toEqual(["app", "api", "site", "old"]);

    await clock.advance(10 * MINUTE);
    const timed = fake.reads.slice(1);
    expect(timed).toHaveLength(20);
    for (const read of timed) expect(read.request).toEqual({ projects: ["app", "api"], changed: true, ifActive: true });
    // Never closer than the slow timer, which is never under 15 s.
    expect(REFRESH.focusedMs).toBeGreaterThanOrEqual(15_000);
    for (let i = 1; i < fake.reads.length; i += 1) expect(fake.reads[i]!.at - fake.reads[i - 1]!.at).toBeGreaterThanOrEqual(REFRESH.focusedMs);
    // 10 minutes focused: the first read, then 2 live projects × 2 a minute.
    expect(fake.rlxCalls()).toBe(5 + 40);
    source.dispose();
  });

  it("in the background (shown, not focused) the timer runs every 60 s", async () => {
    const { clock, fake, source } = rig();
    source.start("background");
    await clock.advance(10 * MINUTE);
    expect(fake.reads).toHaveLength(1 + 10);
    expect(REFRESH.backgroundMs).toBeGreaterThanOrEqual(15_000);
    source.dispose();
  });

  it("hidden or minimised: no rlx call at all, and the watcher detaches", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(0);
    expect(fake.listening()).toBe(true);
    source.setPresence("hidden");
    await clock.advance(60 * MINUTE);
    expect(fake.reads).toHaveLength(1);
    expect(fake.listening()).toBe(false);
    expect(fake.counts().unwatches).toBe(1);
    // Notices that arrive anyway change nothing.
    fake.notice({ kind: "windows" });
    await clock.advance(MINUTE);
    expect(fake.reads).toHaveLength(1);
    // Shown again: it listens again and reads what is stale.
    source.setPresence("background");
    await clock.advance(0);
    expect(fake.listening()).toBe(true);
    expect(fake.reads).toHaveLength(2);
    source.dispose();
  });

  it("hidden while a read is in flight: its answer starts no timer, so an hour hidden is that one read", async () => {
    const { clock, fake, source } = rig();
    let asked = 0;
    const answer = fake.backend.read.bind(fake.backend);
    fake.backend.read = (request) => {
      asked += 1;
      return new Promise((resolve) => clock.setTimeout(() => resolve(answer(request)), 800));
    };
    source.start("focused");
    await clock.advance(100);
    expect(asked).toBe(1);
    source.setPresence("hidden");
    await clock.advance(60 * MINUTE);
    expect(asked).toBe(1);
    expect(fake.reads).toHaveLength(1);
    source.dispose();
  });

  it("notices that still reach it while hidden read nothing, 30 of them over a minute", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(0);
    source.setPresence("hidden");
    await clock.advance(MINUTE);
    for (let i = 0; i < 30; i += 1) {
      fake.lateNotice(i % 3 === 0 ? { kind: "sessions" } : { kind: "windows" });
      await clock.advance(2_000);
    }
    await clock.advance(10 * MINUTE);
    expect(fake.reads).toHaveLength(1);
    source.dispose();
  });

  it("showing the window again, or focusing it, is one read even while that read takes a while", async () => {
    const { clock, fake, source } = rig();
    // rlx answers 0.8 s later, as a real fleet ls does.
    const answer = fake.backend.read.bind(fake.backend);
    fake.backend.read = (request) => new Promise((resolve) => clock.setTimeout(() => resolve(answer(request)), 800));
    source.start("focused");
    await clock.advance(1_000);
    expect(fake.reads).toHaveLength(1);
    source.setPresence("hidden");
    await clock.advance(5 * MINUTE);
    source.setPresence("background");
    await clock.advance(10_000);
    expect(fake.reads).toHaveLength(2);
    await clock.advance(45_000);
    source.setPresence("focused");
    await clock.advance(10_000);
    expect(fake.reads).toHaveLength(3);
    source.dispose();
  });

  it("stopped (its window's provider unmounted), it reads and listens no more until it starts again", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(0);
    source.stop();
    expect(fake.listening()).toBe(false);
    // Not even for the watcher's last notice, nor a refresh or an action's project.
    source.refresh();
    source.changed("app");
    await clock.advance(10 * MINUTE);
    expect(fake.reads).toHaveLength(1);
    // React's StrictMode starts it again at once: a fresh start, listening again.
    source.start("focused");
    await clock.advance(0);
    expect(fake.reads).toHaveLength(2);
    expect(fake.listening()).toBe(true);
    source.dispose();
  });

  // Each `started` guard alone (the one in onNotice, the one in read): with either one gone,
  // the test above still passes, as the other stops the same read later on.
  it("stopped, the watcher's last notice asks nothing, so starting again is one read (onNotice's guard)", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(0);
    source.stop();
    // The watcher's last notice lands while it is stopped; then React starts it again.
    await clock.advance(0);
    source.start("focused");
    await clock.advance(REFRESH.focusedMs - 1);
    expect(fake.reads.map((r) => r.at)).toEqual([0, 0]);
    source.dispose();
  });

  it("stopped while a read is in flight, what was asked meanwhile isn't read when it ends (read's guard)", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    // The first read is in flight: an action asks for its project, then the window's provider unmounts.
    source.changed("app");
    source.stop();
    await clock.advance(10 * MINUTE);
    expect(fake.reads).toHaveLength(1);
    source.dispose();
  });

  it("a burst of window notices is one read, and notices never read closer than 5 s apart", async () => {
    const { clock, fake, source } = rig();
    source.start("background");
    await clock.advance(20_000);
    expect(fake.reads).toHaveLength(1);
    for (let i = 0; i < 20; i += 1) {
      fake.notice({ kind: "windows" });
      await clock.advance(100);
    }
    await clock.advance(REFRESH.noticeDebounceMs);
    expect(fake.reads).toHaveLength(2);
    expect(fake.reads[1]!.request).toEqual({ projects: ["app", "api"], changed: true, ifActive: true });

    // A notice every second for a minute.
    const before = fake.reads.length;
    for (let i = 0; i < 60; i += 1) {
      fake.notice({ kind: "windows" });
      await clock.advance(1_000);
    }
    const during = fake.reads.slice(before);
    expect(during.length).toBeLessThanOrEqual(60_000 / REFRESH.minGapMs);
    for (let i = 1; i < during.length; i += 1) expect(during[i]!.at - during[i - 1]!.at).toBeGreaterThanOrEqual(REFRESH.minGapMs);
    source.dispose();
  });

  it("a session notice reads every project (rlx lists its projects again)", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(10_000);
    fake.notice({ kind: "sessions" });
    fake.notice({ kind: "windows" });
    await clock.advance(REFRESH.noticeDebounceMs);
    expect(fake.reads.map((r) => r.request)).toEqual([{}, {}]);
    source.dispose();
  });

  it("focus reads only what is stale, so switching windows back and forth costs nothing", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(1_000);
    for (let i = 0; i < 20; i += 1) {
      source.setPresence(i % 2 ? "focused" : "background");
      await clock.advance(200);
    }
    expect(fake.reads).toHaveLength(1);
    source.setPresence("background");
    await clock.advance(REFRESH.focusStaleMs);
    source.setPresence("focused");
    await clock.advance(0);
    expect(fake.reads).toHaveLength(2);
    expect(fake.reads[1]!.request).toEqual({ projects: ["app", "api"], changed: true, ifActive: true });
    // Shown again long after the last full read, it reads everything (new projects, renamed ones).
    source.setPresence("hidden");
    await clock.advance(REFRESH.fullStaleMs);
    source.setPresence("focused");
    await clock.advance(0);
    expect(fake.reads.at(-1)!.request).toEqual({});
    source.dispose();
  });

  it("with no live agent anywhere the timer asks rlx nothing", async () => {
    const { clock, fake, source } = rig([project("site", []), project("old", ["exited", "paused"])]);
    source.start("focused");
    await clock.advance(30 * MINUTE);
    expect(fake.reads).toHaveLength(1);
    source.dispose();
  });

  it("the app's own action reads its project at once; a manual refresh reads everything", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(1_000);
    source.changed("api");
    await clock.advance(0);
    expect(fake.reads.at(-1)!.request).toEqual({ projects: ["api"], changed: true });
    source.refresh();
    await clock.advance(0);
    expect(fake.reads.at(-1)!.request).toEqual({});
    source.dispose();
  });

  it("an hour shown with two live projects stays within the budget the rules give", async () => {
    const { clock, fake, source } = rig();
    source.start("focused");
    await clock.advance(30 * MINUTE);
    source.setPresence("background");
    await clock.advance(30 * MINUTE);
    // Focused: 2 a minute per live project; background: 1. Plus the first full read.
    expect(fake.rlxCalls()).toBeLessThanOrEqual(5 + 30 * 2 * 2 + 30 * 2 + 2);
    source.dispose();
  });
});

describe("merge (asks that arrive while a read is in flight)", () => {
  it("gates on activity only when every ask did: an action's project is read whatever its panes did", () => {
    const timed = { projects: ["app"], changed: true, ifActive: true };
    expect(merge(timed, { projects: ["api"], changed: true, ifActive: true })).toEqual({ projects: ["app", "api"], changed: true, ifActive: true });
    expect(merge(timed, { projects: ["api"], changed: true })).toEqual({ projects: ["app", "api"], changed: true });
    expect(merge(timed, {})).toEqual({});
    expect(merge(null, timed)).toBe(timed);
  });
});

describe("applyLines (what the follow stream will merge too)", () => {
  const a = project("a", ["working"]);
  const b = project("b", []);
  const c = project("c", []);

  it("a synced batch is the whole fleet, in rlx's order", () => {
    const lines: FleetLine[] = [
      { kind: "project", project: c },
      { kind: "project", project: a },
      { kind: "synced", projects: 2 },
    ];
    expect(applyLines([a, b], lines).map((p) => p.id)).toEqual(["c", "a"]);
  });

  it("a snapshot rlx didn't answer for keeps the agents it had: unknown, not gone", () => {
    const unanswered: FleetProject = { ...a, listed: false, agents: [], ended: 0, tmuxSession: null };
    for (const lines of [[{ kind: "project", project: unanswered }], [{ kind: "project", project: unanswered }, { kind: "synced", projects: 1 }]] as FleetLine[][]) {
      const [kept] = applyLines([a, b], lines);
      expect(kept!.listed).toBe(false);
      expect(kept!.agents).toEqual(a.agents);
      expect(kept!.tmuxSession).toBe(a.tmuxSession);
    }
    // A project never answered for has nothing to keep; the next answer is taken whole.
    expect(applyLines([], [{ kind: "project", project: unanswered }])[0]!.agents).toEqual([]);
    expect(applyLines([unanswered], [{ kind: "project", project: { ...a, agents: [] } }])[0]!.agents).toEqual([]);
  });

  it("a snapshot replaces its project in place, keyed on project.id; removed drops one", () => {
    const renamed = { ...a, codename: "new-codename", name: "renamed" };
    const out = applyLines([a, b], [{ kind: "project", project: renamed }, { kind: "project", project: c }, { kind: "removed", id: "b" }]);
    expect(out.map((p) => [p.id, p.name])).toEqual([
      ["a", "renamed"],
      ["c", "c"],
    ]);
  });
});
