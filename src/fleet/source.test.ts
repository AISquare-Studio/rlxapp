import { describe, expect, it } from "vitest";
import { previewTerminalBackend } from "../terminal/backend.ts";
import { FollowFleetSource, PolledFleetSource, REFRESH, applyLines, merge, type Clock } from "./source.ts";
import type { FleetBackend, FleetLine, FleetProject, FollowEvent, FollowStart, ReadRequest, WatchNotice } from "./types.ts";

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
    startsTmux: false,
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
    checked: () => Promise.reject(new Error("not here")),
    canPause: () => Promise.resolve(false),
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

describe("applyLines (what reads and the follow stream merge)", () => {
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

/**
 * The core's follow stream, faked: `follow` answers as `answer` says (by default it runs), and
 * the test plays what rlx prints. Like the core, it never has two streams: a start ends the one
 * there is. `deaths` gives each death the core's backoff (2 s, 5 s, 15 s, then 60 s).
 */
function followRig(projects = FLEET) {
  const clock = new FakeClock();
  const fake = countingBackend(projects);
  fake.useClock(clock);
  const starts: { at: number; retry: boolean }[] = [];
  let unfollows = 0;
  let listener: ((event: FollowEvent) => void) | null = null;
  let answer: (retry: boolean) => FollowStart = () => ({ state: "following" });
  let delay = 0;
  let deaths = 0;
  let endsFirst: Omit<Extract<FollowEvent, { kind: "ended" }>, "kind"> | null = null;
  fake.backend.follow = (onEvent, retry) => {
    starts.push({ at: clock.now(), retry });
    const start = answer(retry);
    if (endsFirst) {
      // The stream's end comes before the answer: Tauri orders a Channel's events and an
      // invoke's answer on separate paths.
      const ended = endsFirst;
      endsFirst = null;
      onEvent({ kind: "ended", ...ended });
      return Promise.resolve(start);
    }
    const answered = () => {
      if (start.state === "following") listener = onEvent;
      return start;
    };
    if (delay === 0) return Promise.resolve(answered());
    return new Promise((resolve) => clock.setTimeout(() => resolve(answered()), delay));
  };
  fake.backend.unfollow = () => {
    unfollows += 1;
    listener = null;
    return Promise.resolve();
  };
  const linesEvent = (lines: FleetLine[]): FollowEvent => ({ kind: "lines", status: { state: "ready" }, server: true, problem: null, lines, skipped: 0 });
  const source = new FollowFleetSource(fake.backend, clock);
  return {
    clock,
    fake,
    source,
    starts,
    unfollows: () => unfollows,
    following: () => listener !== null,
    answer(next: (retry: boolean) => FollowStart) {
      answer = next;
    },
    /** The core's start takes this long to answer. */
    slowStart(ms: number) {
      delay = ms;
    },
    /** The next stream ends before its `following` answer arrives. */
    endsFirst(event: Omit<Extract<FollowEvent, { kind: "ended" }>, "kind">) {
      endsFirst = event;
    },
    /** The start batch: a snapshot per project, then `synced`. */
    batch(ps: FleetProject[]) {
      listener?.(linesEvent([...ps.map((p) => ({ kind: "project" as const, project: p })), { kind: "synced", projects: ps.length }]));
    },
    line(line: FleetLine) {
      listener?.(linesEvent([line]));
    },
    /** rlx's stream ends by itself after it worked: a death, with the core's backoff. */
    die() {
      deaths += 1;
      const retryMs = [2_000, 5_000, 15_000][deaths - 1] ?? 60_000;
      const last = listener;
      listener = null;
      last?.({ kind: "ended", why: "exited", worked: true, unsupported: false, code: 1, retryMs, detail: null });
    },
    end(event: Omit<Extract<FollowEvent, { kind: "ended" }>, "kind">) {
      const last = listener;
      listener = null;
      last?.({ kind: "ended", ...event });
    },
  };
}

const ids = (source: { getState(): { projects: FleetProject[] } }) => source.getState().projects.map((p) => p.id);

describe("FollowFleetSource: the follow stream, with the polled reads as its fallback", () => {
  it("follows while shown: the start batch and each later line merge through applyLines, with no read at all", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.starts).toEqual([{ at: 0, retry: false }]);
    expect(r.source.getState().reading).toBe(true);
    r.batch(FLEET);
    expect(ids(r.source)).toEqual(["app", "api", "site", "old"]);
    expect(r.source.getState()).toMatchObject({ status: { state: "ready" }, server: true, reading: false });
    // A change in one project replaces it in place; a new one goes last; removed drops one.
    r.line({ kind: "project", project: project("api", ["working", "exited"]) });
    r.line({ kind: "project", project: project("new", ["working"]) });
    r.line({ kind: "removed", id: "site" });
    expect(ids(r.source)).toEqual(["app", "api", "old", "new"]);
    expect(r.source.getState().projects[1]!.agents[0]!.state).toBe("working");
    expect(r.fake.reads).toHaveLength(0);
    expect(r.source.polling).toBe(false);
    r.source.dispose();
  });

  it("no timer reads while following: an hour focused, notices and the app's own actions are no read", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    // The watcher isn't asked for: nothing listens for notices.
    expect(r.fake.counts().watches).toBe(0);
    r.fake.notice({ kind: "windows" });
    r.source.changed("app");
    for (let i = 0; i < 6; i += 1) {
      r.source.setPresence(i % 2 ? "focused" : "background");
      await r.clock.advance(10 * MINUTE);
    }
    expect(r.fake.reads).toHaveLength(0);
    expect(r.starts).toHaveLength(1);
    r.source.dispose();
  });

  it("hidden ends the stream; shown follows again, and the new start batch drops what it didn't name (synced-drop)", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.source.setPresence("hidden");
    await r.clock.advance(0);
    expect(r.unfollows()).toBe(1);
    expect(r.following()).toBe(false);
    await r.clock.advance(60 * MINUTE);
    expect(r.starts).toHaveLength(1);
    r.source.setPresence("background");
    await r.clock.advance(0);
    expect(r.starts).toHaveLength(2);
    // While hidden "api" and "old" went: the restart's batch doesn't name them.
    r.batch([project("app", ["working"]), project("site", [])]);
    expect(ids(r.source)).toEqual(["app", "site"]);
    expect(r.fake.reads).toHaveLength(0);
    r.source.dispose();
  });

  it("hidden while the core is still starting the stream: it is ended after its start, never left running", async () => {
    const r = followRig();
    r.slowStart(500);
    r.source.start("focused");
    await r.clock.advance(100);
    r.source.setPresence("hidden");
    await r.clock.advance(1_000);
    expect(r.following()).toBe(false);
    // The core saw the start, then the end, in that order.
    expect(r.unfollows()).toBeGreaterThanOrEqual(1);
    r.source.dispose();
  });

  it("Refresh, or hidden and shown again, while the core is still starting: the newer stream is the one left running", async () => {
    const r = followRig();
    r.slowStart(500);
    r.source.start("focused");
    await r.clock.advance(100);
    r.source.refresh();
    await r.clock.advance(2_000);
    expect(r.starts).toHaveLength(2);
    expect(r.unfollows()).toBe(0);
    expect(r.following()).toBe(true);
    r.batch(FLEET);
    expect(ids(r.source)).toEqual(["app", "api", "site", "old"]);
    r.source.setPresence("hidden");
    await r.clock.advance(0);
    r.source.setPresence("focused");
    await r.clock.advance(100);
    r.source.setPresence("background");
    r.source.setPresence("hidden");
    r.source.setPresence("focused");
    await r.clock.advance(5_000);
    expect(r.following()).toBe(true);
    r.source.dispose();
  });

  it("the core ending it for the window (minimised): no read, and it follows again on the next presence change", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.end({ why: "window", worked: true, unsupported: false, code: null, retryMs: null, detail: null });
    await r.clock.advance(10 * MINUTE);
    expect(r.fake.reads).toHaveLength(0);
    expect(r.starts).toHaveLength(1);
    r.source.setPresence("focused");
    await r.clock.advance(0);
    expect(r.starts).toHaveLength(2);
    r.source.dispose();
  });

  it("rlx without follow: the polled source for the app's run, under today's REFRESH rules; Refresh asks again", async () => {
    const r = followRig();
    r.answer(() => ({ state: "unsupported", reason: "This rlx has no fleet ls --follow." }));
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads.map((x) => x.request)).toEqual([{}]);
    expect(ids(r.source)).toEqual(["app", "api", "site", "old"]);
    expect(r.fake.counts().watches).toBe(1);
    // As PolledFleetSource: a timed read of the live projects every 30 s focused.
    await r.clock.advance(10 * MINUTE);
    expect(r.fake.reads).toHaveLength(1 + 20);
    // Hidden and shown again: still no follow asked (the core would answer the same).
    r.source.setPresence("hidden");
    await r.clock.advance(MINUTE);
    r.source.setPresence("focused");
    await r.clock.advance(0);
    expect(r.starts).toHaveLength(1);
    // The user asks: follow is tried again; it works now (an updated rlx), and the reads stop.
    r.answer(() => ({ state: "following" }));
    r.source.refresh();
    await r.clock.advance(0);
    expect(r.starts.at(-1)).toMatchObject({ retry: true });
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    const reads = r.fake.reads.length;
    await r.clock.advance(10 * MINUTE);
    expect(r.fake.reads).toHaveLength(reads);
    r.source.dispose();
  });

  it("an end before any line (rlx 0.10.x's exit 2) falls back to reads at once, and is not retried on its own", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.end({ why: "exited", worked: false, unsupported: true, code: 2, retryMs: null, detail: "No such option: --every-project" });
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads.map((x) => x.request)).toEqual([{}]);
    await r.clock.advance(60 * MINUTE);
    expect(r.starts).toHaveLength(1);
    r.source.dispose();
  });

  it("another end before any line (a start that failed for now): reads at once, then follow again after the backoff", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.end({ why: "exited", worked: false, unsupported: false, code: 1, retryMs: 2_000, detail: "the store is busy" });
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads.map((x) => x.request)).toEqual([{}]);
    await r.clock.advance(1_999);
    expect(r.starts).toHaveLength(1);
    await r.clock.advance(1);
    expect(r.starts).toEqual([
      { at: 0, retry: false },
      { at: 2_000, retry: false },
    ]);
    // It works this time: once its whole batch is in, the reads stop.
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    const reads = r.fake.reads.length;
    await r.clock.advance(10 * MINUTE);
    expect(r.fake.reads).toHaveLength(reads);
    r.source.dispose();
  });

  it("no start batch within the core's limit (it stalled): reads at once, then follow again after the backoff", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.getState().reading).toBe(true);
    await r.clock.advance(15_000);
    expect(r.fake.reads).toHaveLength(0);
    r.end({ why: "stalled", worked: true, unsupported: false, code: null, retryMs: 2_000, detail: null });
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads.map((x) => x.request)).toEqual([{}]);
    expect(r.source.getState().reading).toBe(false);
    expect(ids(r.source)).toEqual(FLEET.map((p) => p.id));
    await r.clock.advance(2_000);
    expect(r.starts.map((x) => x.retry)).toEqual([false, false]);
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    r.source.dispose();
  });

  it("rlx said unsupported, then a Refresh that syncs: that is forgotten, so hidden and shown follows again, and a later death retries", async () => {
    const r = followRig();
    r.answer(() => ({ state: "unsupported", reason: "no follow" }));
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    r.answer(() => ({ state: "following" }));
    r.source.refresh();
    await r.clock.advance(0);
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    r.source.setPresence("hidden");
    await r.clock.advance(0);
    r.source.setPresence("focused");
    await r.clock.advance(0);
    expect(r.starts.map((x) => x.retry)).toEqual([false, true, false]);
    expect(r.following()).toBe(true);
    r.batch(FLEET);
    r.die();
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    await r.clock.advance(2_000);
    expect(r.starts).toHaveLength(4);
    expect(r.following()).toBe(true);
    r.source.dispose();
  });

  it("the core's follow call failing (an IPC error) is a start that failed for now: reads at once, follow again after 2 s, 5 s, 15 s, then every 60 s", async () => {
    const r = followRig();
    const fail = () => {
      throw new Error("the core didn't answer");
    };
    r.answer(fail);
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads[0]!.request).toEqual({});
    await r.clock.advance(2_000 + 5_000 + 15_000 + 60_000 + 60_000);
    expect(r.starts.map((x) => x.at)).toEqual([0, 2_000, 7_000, 22_000, 82_000, 142_000]);
    expect(r.starts.some((x) => x.retry)).toBe(false);
    // It answers again: following, and the waits start over.
    r.answer(() => ({ state: "following" }));
    await r.clock.advance(60_000);
    expect(r.starts).toHaveLength(7);
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    r.answer(fail);
    r.die();
    await r.clock.advance(2_000);
    expect(r.starts).toHaveLength(8);
    await r.clock.advance(2_000);
    expect(r.starts).toHaveLength(9);
    r.source.dispose();
  });

  it("rlx's exit 2 arriving before the core's `following` answer: the reads go on (timer at 30 s and 60 s, actions), with no Refresh", async () => {
    const r = followRig();
    r.endsFirst({ why: "exited", worked: false, unsupported: true, code: 2, retryMs: null, detail: "Error: No such option: --every-project" });
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads).toHaveLength(1);
    await r.clock.advance(30_000);
    expect(r.fake.reads).toHaveLength(2);
    await r.clock.advance(30_000);
    expect(r.fake.reads).toHaveLength(3);
    r.source.setPresence("background");
    await r.clock.advance(60_000);
    expect(r.fake.reads).toHaveLength(4);
    r.source.changed("app");
    await r.clock.advance(0);
    expect(r.fake.reads).toHaveLength(5);
    expect(r.fake.reads.at(-1)!.request).toEqual({ projects: ["app"], changed: true });
    expect(r.starts).toHaveLength(1);
    r.source.dispose();
  });

  it("a death arriving before the core's `following` answer: the reads go on (timer, actions) until the retry follows, with no Refresh", async () => {
    const r = followRig();
    // Its 60 s: a fourth death in a row, say.
    r.endsFirst({ why: "exited", worked: false, unsupported: false, code: 1, retryMs: 60_000, detail: null });
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.source.polling).toBe(true);
    expect(r.fake.reads).toHaveLength(1);
    await r.clock.advance(30_000);
    expect(r.fake.reads).toHaveLength(2);
    r.source.changed("app");
    await r.clock.advance(0);
    expect(r.fake.reads).toHaveLength(3);
    expect(r.starts).toHaveLength(1);
    await r.clock.advance(30_000);
    expect(r.starts.map((x) => x.retry)).toEqual([false, false]);
    r.batch(FLEET);
    expect(r.source.polling).toBe(false);
    r.source.dispose();
  });

  it("a change only a full read shows (the spawn host, after a set): the stream starts again, without Refresh's retry; while reading, a read", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.source.reread();
    await r.clock.advance(0);
    expect(r.starts.map((x) => x.retry)).toEqual([false, false]);
    expect(r.fake.reads).toHaveLength(0);
    r.batch(FLEET);
    r.die();
    await r.clock.advance(0);
    const reads = r.fake.reads.length;
    r.source.reread();
    await r.clock.advance(0);
    expect(r.fake.reads).toHaveLength(reads + 1);
    expect(r.starts).toHaveLength(2);
    r.source.dispose();
  });

  it("a death mid-stream: reads at once, then follow again after 2 s, 5 s, 15 s, then every 60 s; a whole batch stops the reads", async () => {
    const r = followRig();
    r.source.start("background");
    await r.clock.advance(0);
    r.batch(FLEET);
    const at: number[] = [];
    for (let death = 0; death < 5; death += 1) {
      const reads = r.fake.reads.length;
      r.die();
      await r.clock.advance(0);
      expect(r.source.polling).toBe(true);
      // Reads at once: a full read the first time, a refresh after.
      expect(r.fake.reads.length).toBe(reads + 1);
      const started = r.starts.length;
      await r.clock.advance(60_000);
      expect(r.starts.length).toBe(started + 1);
      at.push(r.starts.at(-1)!.at);
    }
    // Each follow again came the core's backoff after its death.
    const deathsAt = [0, 60_000, 120_000, 180_000, 240_000];
    expect(at.map((t, i) => t - deathsAt[i]!)).toEqual([2_000, 5_000, 15_000, 60_000, 60_000]);
    // Between a retry's `following` and its start batch the reads wait: no timer, notice or action reads.
    const waiting = r.fake.reads.length;
    await r.clock.advance(10 * MINUTE);
    expect(r.fake.listening()).toBe(false);
    r.fake.lateNotice({ kind: "sessions" });
    r.source.changed("app");
    await r.clock.advance(MINUTE);
    expect(r.fake.reads).toHaveLength(waiting);
    // The last one works: once its whole batch is in, no more reads.
    r.batch(FLEET.slice(0, 2));
    expect(r.source.polling).toBe(false);
    expect(ids(r.source)).toEqual(["app", "api"]);
    const reads = r.fake.reads.length;
    await r.clock.advance(30 * MINUTE);
    expect(r.fake.reads).toHaveLength(reads);
    expect(r.starts).toHaveLength(6);
    r.source.dispose();
  });

  it("shown again within a death's backoff: the core says wait, and it follows when that is up", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.die();
    r.source.setPresence("hidden");
    await r.clock.advance(1_000);
    r.answer(() => ({ state: "wait", ms: 1_000 }));
    r.source.setPresence("focused");
    await r.clock.advance(0);
    expect(r.starts).toHaveLength(2);
    r.answer(() => ({ state: "following" }));
    await r.clock.advance(1_000);
    expect(r.starts).toHaveLength(3);
    r.source.dispose();
  });

  it("Refresh while following starts the stream again (a fresh start batch), with no read", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.source.refresh();
    await r.clock.advance(0);
    expect(r.starts.map((s) => s.retry)).toEqual([false, true]);
    r.batch(FLEET.slice(1));
    expect(ids(r.source)).toEqual(["api", "site", "old"]);
    expect(r.fake.reads).toHaveLength(0);
    r.source.dispose();
  });

  it("stopped (its window's provider unmounted): the stream ends and nothing reads until it starts again", async () => {
    const r = followRig();
    r.source.start("focused");
    await r.clock.advance(0);
    r.batch(FLEET);
    r.source.stop();
    await r.clock.advance(0);
    expect(r.unfollows()).toBe(1);
    r.source.refresh();
    r.source.changed("app");
    await r.clock.advance(10 * MINUTE);
    expect(r.starts).toHaveLength(1);
    expect(r.fake.reads).toHaveLength(0);
    r.source.start("focused");
    await r.clock.advance(0);
    expect(r.starts).toHaveLength(2);
    r.source.dispose();
  });

  it("a backend without follow (the browser preview) reads as the polled source does", async () => {
    const clock = new FakeClock();
    const fake = countingBackend(FLEET);
    fake.useClock(clock);
    const source = new FollowFleetSource(fake.backend, clock);
    source.start("focused");
    await clock.advance(0);
    expect(source.polling).toBe(true);
    expect(fake.reads.map((x) => x.request)).toEqual([{}]);
    expect(ids(source)).toEqual(["app", "api", "site", "old"]);
    source.dispose();
  });
});
