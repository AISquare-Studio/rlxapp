/**
 * Where the fleet shell's picture of the fleet comes from: ONE interface, `FleetSource`.
 *
 * `FollowFleetSource` (the app's) follows rlx 0.11.0's `rlx --json fleet ls --all
 * --every-project --follow` (rlx fdd9fbcee): ONE long-lived child the Rust core owns
 * (src-tauri/src/rlx/follow.rs), whose lines come as events, built as a read's lines are
 * (FleetLine: a snapshot per project keyed on project.id, `removed`, `synced`) and merged by
 * `applyLines`. While it follows there is no timer and no notice-driven read: the stream says
 * what changed, the app's own actions included.
 * - It follows only while the window shows: hidden or minimised ends the child (the core ends
 *   it too when the window closes to hidden or is minimised, and at exit). Showing again starts
 *   it again; its start batch ends in `synced`, and a project it didn't name is gone.
 * - rlx without follow (0.10.x refuses `--every-project`: exit 2 before any line): the polled
 *   source below, per run (rlx is resolved once per run), under today's REFRESH rules. Follow is
 *   asked again only on Refresh; once a stream proves itself (its `synced`), that is forgotten.
 * - Any other end: the stream dying after it worked, or a start that failed for now (another
 *   exit before the first line, a spawn or a core call that failed, or no `synced` within a
 *   read's 15 s): polled reads at once, and follow again after the core's backoff (2 s, 5 s,
 *   15 s, then every 60 s). While a new stream starts the reads pause; they resume if it ends
 *   before its start batch.
 * - Refresh while following starts the stream again: its start batch is a fresh full read. So
 *   does a change only a full read shows (`reread`: the spawn host after a set; rlx prints a
 *   project again only when its agents change), without Refresh's retry.
 *
 * `PolledFleetSource` (the fallback, and the browser preview's source) reads on cause, because
 * one `rlx --json fleet ls --all` costs ~0.34 s of CPU (a 2 s poll would burn ~17% of a core):
 * - a window added, closed or renamed on the fleet's tmux server (the core's listen-only watcher),
 *   and a session created or closed;
 * - the window gaining focus or showing again, when the last read is stale;
 * - the app's own actions;
 * - a slow timer while the window shows (REFRESH), paused while it is hidden or minimised.
 * A timed read asks only the projects with a live agent, and the core skips those whose panes
 * printed nothing since their last read (tmux's window_activity); it adds any project whose
 * panes changed. A full read (`project list` too) happens at start, on a session change, on a stale
 * focus, and when the user asks.
 */
import { failureText, type TerminalStatus } from "../terminal/types.ts";
import { PROCESS_STATES, type FleetBackend, type FleetLine, type FleetProject, type FollowEvent, type FollowStart, type ReadRequest, type Unsubscribe, type WatchNotice } from "./types.ts";

/** Whether the window shows, and has focus. */
export type Presence = "focused" | "background" | "hidden";

export interface FleetState {
  /** null before rlx first answered. */
  status: TerminalStatus | null;
  /** The fleet's tmux server is running. */
  server: boolean;
  /** In rlx's order. */
  projects: FleetProject[];
  problem: string | null;
  /** When rlx last answered, on the source's clock. */
  readAt: number | null;
  reading: boolean;
}

/** The fleet as the shell shows it, kept current. */
export interface FleetSource {
  getState(): FleetState;
  subscribe(listener: () => void): Unsubscribe;
  /** Starts: a first read, and listening while the window shows. */
  start(presence: Presence): void;
  setPresence(presence: Presence): void;
  /** The app changed the fleet (an action): read that project again now. */
  changed(project?: string): void;
  /** The user asked: read everything now. */
  refresh(): void;
  /** Something only a full read shows changed (the spawn host, after a set): read it again. No
   *  user Refresh: a backoff, or an rlx without follow, stands. */
  reread(): void;
  /** Stops reading and listening until start() again (the window's provider unmounts). */
  stop(): void;
  dispose(): void;
}

/** The timers a source runs on: the real ones, or a test's fake clock. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The refresh rules (binding: no short fixed polling; the slow timer is ≥15 s and only while shown). */
export const REFRESH = {
  /** The slow timer while the window has focus. */
  focusedMs: 30_000,
  /** The slow timer while the window shows without focus. */
  backgroundMs: 60_000,
  /** A burst of notices settles this long before its one read. */
  noticeDebounceMs: 1_500,
  /** At least this long between reads notices cause. */
  minGapMs: 5_000,
  /** Focus, or showing again, reads only when the last read is older than this. */
  focusStaleMs: 10_000,
  /** A focus read is a full one (project list too) when the last full read is older than this. */
  fullStaleMs: 5 * 60_000,
} as const;

export type RefreshRules = { [K in keyof typeof REFRESH]: number };

export const EMPTY_FLEET: FleetState = { status: null, server: false, projects: [], problem: null, readAt: null, reading: false };

/**
 * Merges fleet lines into the projects, keyed on project.id. A batch ending in `synced` is
 * complete: its order is rlx's, and a project it didn't name is gone. Otherwise each snapshot
 * replaces its project in place (a new one goes last), and `removed` drops one. A snapshot rlx
 * didn't answer for (`listed: false`) keeps the agents it had: they are unknown now, not gone,
 * so the sidebar keeps them and their open views stay.
 */
export function applyLines(projects: FleetProject[], lines: FleetLine[]): FleetProject[] {
  const before = new Map(projects.map((p) => [p.id, p]));
  const next = (project: FleetProject): FleetProject => {
    const old = before.get(project.id);
    if (project.listed || !old) return project;
    return { ...project, agents: old.agents, ended: old.ended, tmuxSession: project.tmuxSession ?? old.tmuxSession, spawnHost: project.spawnHost ?? old.spawnHost };
  };
  const synced = lines.some((l) => l.kind === "synced");
  if (synced) {
    const seen = new Map<string, FleetProject>();
    for (const line of lines) {
      if (line.kind === "project") seen.set(line.project.id, next(line.project));
      if (line.kind === "removed") seen.delete(line.id);
    }
    return [...seen.values()];
  }
  let out = projects;
  for (const line of lines) {
    if (line.kind === "project") {
      const project = next(line.project);
      const at = out.findIndex((p) => p.id === project.id);
      out = at < 0 ? [...out, project] : out.map((p, i) => (i === at ? project : p));
    } else if (line.kind === "removed") {
      out = out.filter((p) => p.id !== line.id);
    }
  }
  return out;
}

/** A full read wins; otherwise the projects asked are joined. */
/** Two asks as one read: everything if either asks everything. */
export function merge(a: ReadRequest | null, b: ReadRequest): ReadRequest {
  if (!a) return b;
  if (!a.projects || !b.projects) return {};
  const merged: ReadRequest = { projects: [...new Set([...a.projects, ...b.projects])], changed: Boolean(a.changed || b.changed) };
  // Gated only if both were: an action's project is read whatever its panes did.
  if (a.ifActive && b.ifActive) merged.ifActive = true;
  return merged;
}

/** The projects with a live agent: the ones whose chips can change by themselves. */
export function activeProjects(projects: FleetProject[]): string[] {
  return projects.filter((p) => p.agents.some((a) => PROCESS_STATES.has(a.state))).map((p) => p.id);
}

/** Today's source: reads through the backend on cause (see the top of this file). */
export class PolledFleetSource implements FleetSource {
  private state: FleetState = EMPTY_FLEET;
  private readonly listeners = new Set<() => void>();
  private presence: Presence = "hidden";
  private started = false;
  private disposed = false;
  private timer: unknown = null;
  private noticeTimer: unknown = null;
  private noticeWants: ReadRequest | null = null;
  private pending: ReadRequest | null = null;
  private inFlight = false;
  private lastRead = Number.NEGATIVE_INFINITY;
  private lastFull = Number.NEGATIVE_INFINITY;
  private lastTick = Number.NEGATIVE_INFINITY;
  private listening = false;

  private readonly backend: FleetBackend;
  private readonly clock: Clock;
  private readonly rules: RefreshRules;

  constructor(backend: FleetBackend, clock: Clock = realClock, rules: RefreshRules = REFRESH) {
    this.backend = backend;
    this.clock = clock;
    this.rules = rules;
  }

  getState = (): FleetState => this.state;

  subscribe = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Starts from what another source showed (the follow source falling back): reads merge into it. */
  seed(state: FleetState): void {
    this.state = { ...state, reading: false };
  }

  start(presence: Presence): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.presence = presence;
    if (presence !== "hidden") this.listen();
    this.read({});
  }

  setPresence(next: Presence): void {
    const was = this.presence;
    this.presence = next;
    if (!this.started || this.disposed || was === next) return;
    if (next === "hidden") {
      this.clearTimers();
      this.stopListening();
      return;
    }
    if (was === "hidden") this.listen();
    // Focus, or showing again: read when what is shown is stale.
    if ((next === "focused" || was === "hidden") && this.clock.now() - this.lastRead >= this.rules.focusStaleMs) {
      this.read(this.clock.now() - this.lastFull >= this.rules.fullStaleMs ? {} : this.timedRequest());
    }
    this.schedule();
  }

  changed(project?: string): void {
    if (!this.started || this.disposed) return;
    this.read(project ? { projects: [project], changed: true } : {});
  }

  refresh(): void {
    if (!this.started || this.disposed) return;
    this.read({});
  }

  reread(): void {
    this.refresh();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.stopListening();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.stopListening();
    this.listeners.clear();
  }

  private set(patch: Partial<FleetState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private timedRequest(): ReadRequest {
    return { projects: activeProjects(this.state.projects), changed: true, ifActive: true };
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    void this.backend.watch((notice) => this.onNotice(notice)).catch(() => undefined);
  }

  private stopListening(): void {
    if (!this.listening) return;
    this.listening = false;
    void this.backend.unwatch().catch(() => undefined);
  }

  private clearTimers(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    if (this.noticeTimer !== null) this.clock.clearTimeout(this.noticeTimer);
    this.timer = null;
    this.noticeTimer = null;
    this.noticeWants = null;
  }

  /** The slow timer: while the window shows, every focusedMs or backgroundMs after the last read. */
  private schedule(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    // A read in flight schedules the next tick when it ends, from its own end.
    if (this.disposed || !this.started || this.presence === "hidden" || this.inFlight) return;
    const every = this.presence === "focused" ? this.rules.focusedMs : this.rules.backgroundMs;
    const due = Math.max(this.lastRead, this.lastTick) + every - this.clock.now();
    this.timer = this.clock.setTimeout(() => this.tick(), Math.max(0, due));
  }

  private tick(): void {
    this.timer = null;
    this.lastTick = this.clock.now();
    const request = this.timedRequest();
    // No live agent anywhere: nothing changes by itself, and notices cover what moves.
    if (request.projects?.length) this.read(request);
    else this.schedule();
  }

  private onNotice(notice: WatchNotice): void {
    // Stopped: unwatching fires one last notice, which asks for nothing.
    if (this.disposed || !this.started || this.presence === "hidden") return;
    // A session came or went, or the watcher lost its session: every project, then.
    this.noticeWants = merge(this.noticeWants, notice.kind === "windows" ? this.timedRequest() : {});
    if (this.noticeTimer !== null) return;
    const now = this.clock.now();
    const at = Math.max(now + this.rules.noticeDebounceMs, this.lastRead + this.rules.minGapMs);
    this.noticeTimer = this.clock.setTimeout(() => {
      this.noticeTimer = null;
      const wants = this.noticeWants;
      this.noticeWants = null;
      if (wants) this.read(wants);
    }, at - now);
  }

  /** One read at a time; what is asked meanwhile is merged and read right after. */
  private read(request: ReadRequest): void {
    if (this.disposed || !this.started) return;
    if (this.inFlight) {
      this.pending = merge(this.pending, request);
      return;
    }
    this.inFlight = true;
    this.set({ reading: true });
    const full = !request.projects;
    this.backend
      .read(request)
      .then((read) => {
        if (this.disposed) return;
        this.set({ status: read.status, server: read.server, problem: read.problem, projects: applyLines(this.state.projects, read.lines), readAt: this.clock.now() });
      })
      .catch((error: unknown) => {
        if (!this.disposed) this.set({ problem: failureText(error) });
      })
      .finally(() => {
        this.inFlight = false;
        this.lastRead = this.clock.now();
        if (full) this.lastFull = this.lastRead;
        if (this.disposed) return;
        this.set({ reading: false });
        const next = this.pending;
        this.pending = null;
        if (next) this.read(next);
        else this.schedule();
      });
  }
}

/** A death's wait when the core didn't say one. */
const RETRY_MS = 2_000;

/** The waits after core follow calls that failed in a row (no answer, an IPC error). */
const CALL_RETRY_MS = [2_000, 5_000, 15_000, 60_000];

/** The app's source: the follow stream, with PolledFleetSource as its fallback (see the top of this file). */
export class FollowFleetSource implements FleetSource {
  private state: FleetState = EMPTY_FLEET;
  private readonly listeners = new Set<() => void>();
  private presence: Presence = "hidden";
  private started = false;
  private disposed = false;
  /** rlx has no follow, for the app's run: only Refresh asks again, and a stream that syncs clears it. */
  private unsupported = false;
  /** The current stream's number: events of another are dropped. */
  private stream = 0;
  /** A stream is asked for or runs. */
  private following = false;
  private retryTimer: unknown = null;
  /** The fallback, while it reads. */
  private readonly polled: PolledFleetSource;
  private polledOff: Unsubscribe | null = null;
  /** The fallback's reads wait while a new stream starts (kept: its subscription and state). */
  private polledPaused = false;
  /** The core's follow and unfollow, in the order they were asked. */
  private calls: Promise<unknown> = Promise.resolve();
  /** Follow calls that failed in a row: the next waits longer. */
  private failedCalls = 0;

  private readonly backend: FleetBackend;
  private readonly clock: Clock;

  constructor(backend: FleetBackend, clock: Clock = realClock, rules: RefreshRules = REFRESH) {
    this.backend = backend;
    this.clock = clock;
    this.polled = new PolledFleetSource(backend, clock, rules);
  }

  getState = (): FleetState => this.state;

  subscribe = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Whether the fallback reads (tests, and the docs' cost check). */
  get polling(): boolean {
    return this.polledOff !== null;
  }

  start(presence: Presence): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.presence = presence;
    if (presence !== "hidden") this.begin(false);
    // As the polled source always did: a first read even while hidden.
    else if (this.unsupported) this.fallBack(false);
  }

  setPresence(next: Presence): void {
    this.presence = next;
    if (!this.started || this.disposed) return;
    if (this.polling) this.polled.setPresence(next);
    if (next === "hidden") {
      this.clearRetry();
      this.endStream();
      return;
    }
    // Shown (again), or focus moved after the core ended the stream for the window: follow.
    if (!this.unsupported) this.begin(false);
  }

  changed(project?: string): void {
    // While following, the stream shows what the action did.
    if (this.started && !this.disposed && this.polling) this.polled.changed(project);
  }

  refresh(): void {
    if (!this.started || this.disposed) return;
    if (this.presence === "hidden") {
      if (this.polling) this.polled.refresh();
      return;
    }
    // The user asked: follow again now (a fresh start batch), rlx without it and a backoff
    // notwithstanding. The core ends the stream there is first.
    this.following = false;
    this.begin(true);
  }

  reread(): void {
    if (!this.started || this.disposed) return;
    if (this.polling && !this.polledPaused) this.polled.refresh();
    // rlx prints a project again only when its agents change: start the stream again (a fresh
    // start batch), as Refresh does but without its retry.
    if (this.following) {
      this.following = false;
      this.begin(false);
    }
  }

  stop(): void {
    this.started = false;
    this.clearRetry();
    this.endStream();
    this.stopPolled();
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    this.listeners.clear();
    this.polled.dispose();
  }

  private set(patch: Partial<FleetState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** The core's follow and unfollow run one after another, so an end never overtakes a start. */
  private queue<T>(call: () => Promise<T>): Promise<T> {
    const next = this.calls.then(call, call);
    this.calls = next.catch(() => undefined);
    return next;
  }

  private begin(retry: boolean): void {
    if (!this.started || this.disposed || this.presence === "hidden" || this.following) return;
    this.clearRetry();
    const follow = this.backend.follow?.bind(this.backend);
    if (!follow || (this.unsupported && !retry)) {
      this.unsupported = true;
      this.fallBack(false);
      return;
    }
    const stream = ++this.stream;
    this.following = true;
    if (!this.polling) this.set({ reading: true });
    this.queue(() => follow((event) => this.onEvent(stream, event), retry))
      .then((start: FollowStart) => {
        if (stream !== this.stream) {
          // Ended (hidden, stopped) while it started: end it again, after its start. Not when a
          // newer stream is asked for (Refresh, shown again): that start already ended this one.
          if (start.state === "following" && !this.following) this.unfollow();
          return;
        }
        this.failedCalls = 0;
        if (start.state === "following") {
          // The reads wait for its start batch (or its end, which resumes them). Not when its end
          // came first (the answer and the events take separate paths): the reads go on.
          if (this.following) this.pausePolled();
          return;
        }
        this.following = false;
        if (start.state === "unsupported") this.unsupported = true;
        this.fallBack(false);
        if (start.state === "wait") this.retryIn(start.ms);
      })
      .catch(() => {
        // The core call failed (no answer, an IPC error): a start that failed for now.
        if (stream !== this.stream) return;
        this.following = false;
        this.fallBack(false);
        this.failedCalls += 1;
        this.retryIn(CALL_RETRY_MS[Math.min(this.failedCalls, CALL_RETRY_MS.length) - 1]!);
      });
  }

  private onEvent(stream: number, event: FollowEvent): void {
    if (stream !== this.stream || this.disposed || !this.started) return;
    if (event.kind === "lines") {
      const synced = event.lines.some((line) => line.kind === "synced");
      // A stream that syncs proves rlx follows: an earlier "unsupported" is forgotten.
      if (synced) this.unsupported = false;
      if (this.polling) {
        // Back from the fallback once a whole batch came: the reads stop.
        if (!synced) return;
        this.stopPolled();
      }
      this.set({ status: event.status, server: event.server, problem: event.problem, projects: applyLines(this.state.projects, event.lines), readAt: this.clock.now(), reading: false });
      return;
    }
    this.following = false;
    // The core ended it for the window: follow again when it shows.
    if (event.why === "window") {
      if (!this.polling) this.set({ reading: false });
      return;
    }
    if (event.unsupported) {
      this.unsupported = true;
      this.fallBack(true);
      return;
    }
    // A death, or a start that failed for now: read now, and follow again after the backoff.
    this.fallBack(true);
    this.retryIn(event.retryMs ?? RETRY_MS);
  }

  /** Reads instead: the polled source starts from what is shown and reads at once. */
  private fallBack(readNow: boolean): void {
    if (this.polling) {
      if (this.polledPaused) {
        // Its start reads at once.
        this.polledPaused = false;
        this.polled.start(this.presence);
      } else if (readNow) this.polled.refresh();
      return;
    }
    this.polled.seed(this.state);
    this.polledOff = this.polled.subscribe(() => this.set(this.polled.getState()));
    this.polled.start(this.presence);
  }

  private stopPolled(): void {
    if (!this.polledOff) return;
    this.polledOff();
    this.polledOff = null;
    this.polledPaused = false;
    this.polled.stop();
  }

  private pausePolled(): void {
    if (!this.polling || this.polledPaused) return;
    this.polledPaused = true;
    this.polled.stop();
  }

  private retryIn(ms: number): void {
    this.clearRetry();
    if (!this.started || this.disposed || this.presence === "hidden") return;
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      this.begin(false);
    }, ms);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private endStream(): void {
    if (!this.following) return;
    this.following = false;
    this.stream += 1;
    this.unfollow();
  }

  private unfollow(): void {
    // Assumes one FollowFleetSource per backend: unfollow names no stream, so two would end each other's child.
    const unfollow = this.backend.unfollow?.bind(this.backend);
    if (unfollow) void this.queue(unfollow).catch(() => undefined);
  }
}
