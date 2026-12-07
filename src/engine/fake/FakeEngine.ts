/**
 * FakeEngine: the Engine interface on scripted, mock data. It drives the UI shell and its tests
 * until RlxEngine (rlx 0.11.0's rlxd) exists. Nothing here touches the network, Claude Code,
 * rlx or a connector. The general-user app's parts (the host's Pending list, gate, routing and
 * policy keys, accounts, service settings, agents' and chat runs) are in
 * deprecated/src/engine/fake/FakeEngine.ts.
 */
import { GMAIL, SLACK } from "../../core/connectors.ts";
import type { DemoControls } from "../demo.ts";
import type {
  BoardTask,
  Connector,
  DeveloperEngine,
  Engine,
  EngineInfo,
  EngineStatus,
  FleetAgent,
  RunEvent,
  RunFilter,
  RunId,
  RunResult,
  RunRequest,
  RunState,
  RunSummary,
  Seq,
  SignInStep,
  Unsubscribe,
} from "../types.ts";
import { BOARD, CONNECTORS, FLEET, MOCK_ACCOUNT, PANE_LINES, TASK_SCRIPTS } from "./data.ts";
import { PIPELINE_NOTES, exampleFor, pinnedResult } from "./widgetData.ts";

/** The mock Claude Code states `status()` reports. */
export type ClaudeMock = "not-installed" | "signed-out" | "signed-in";

interface RunRecord {
  req: RunRequest;
  state: RunState;
  title: string;
  startedAt: number;
  events: Seq<RunEvent>[];
  listeners: Set<(event: Seq<RunEvent>) => void>;
  timers: ReturnType<typeof setTimeout>[];
  /** Steps still to stream, for tasks. */
  pending: string[];
  /** Milliseconds between this run's steps, if not the engine's. */
  stepMs?: number;
  finishedAt?: number;
  /**
   * Finishes on its own timer (agent runs, chat turns, widget refreshes…). The task scheduler
   * must never pick it up: it would finish it with a scripted task's output instead.
   */
  instant?: boolean;
  failureReason?: string;
}

export interface FakeEngineOptions {
  /** Milliseconds between scripted steps of a task. */
  stepMs?: number;
  /** Seed the task list with one run in each state. */
  seed?: boolean;
  /** The mock Claude Code state to start in (tests); signed in by default. */
  claude?: ClaudeMock;
  now?: () => number;
}

const MAX_RUNNING_TASKS = 2;

export class FakeEngine implements Engine, DeveloperEngine, DemoControls {
  private readonly records = new Map<RunId, RunRecord>();
  private readonly changeListeners = new Set<() => void>();
  private claude: ClaudeMock;
  private readonly stepMs: number;
  private readonly now: () => number;
  /** "New data arrives" demos so far: declarative widgets' pinned reads change with each. */
  private widgetRound = 0;
  private readonly links: string[] = [];

  constructor(options: FakeEngineOptions = {}) {
    this.stepMs = options.stepMs ?? 1400;
    this.now = options.now ?? Date.now;
    this.claude = options.claude ?? "signed-in";
    if (options.seed ?? true) this.seed();
  }

  // ---- DemoControls ----------------------------------------------------------------------

  /** Makes every declarative widget's next read find new data. */
  simulateNewWidgetData(): void {
    this.widgetRound += 1;
  }

  // ---- Engine --------------------------------------------------------------------------

  hello(): Promise<EngineInfo> {
    return Promise.resolve({ protocolVersion: 1, engineVersion: "fake-0.11.0", capabilities: ["fake"] });
  }

  status(): Promise<EngineStatus> {
    if (this.claude === "not-installed") return Promise.resolve({ kind: "not-installed" });
    if (this.claude === "signed-out") return Promise.resolve({ kind: "signed-out" });
    return Promise.resolve({ kind: "ready", account: MOCK_ACCOUNT, plan: "Max" });
  }

  /** A mock install: not installed → signed out, with progress. */
  install(onProgress: (pct: number) => void): Promise<void> {
    return new Promise((resolve) => {
      let pct = 0;
      const tick = () => {
        pct = Math.min(100, pct + 20);
        onProgress(pct);
        if (pct >= 100) {
          this.claude = "signed-out";
          resolve();
        } else {
          setTimeout(tick, this.stepMs / 4);
        }
      };
      setTimeout(tick, this.stepMs / 4);
    });
  }

  signIn(onStep: (step: SignInStep) => void): Promise<void> {
    return new Promise((resolve) => {
      onStep({ kind: "open-url", url: "https://claude.ai/oauth/authorize?mock=1" });
      setTimeout(() => {
        onStep({ kind: "waiting" });
        setTimeout(() => {
          this.claude = "signed-in";
          onStep({ kind: "signed-in", account: MOCK_ACCOUNT });
          resolve();
        }, this.stepMs);
      }, this.stepMs / 2);
    });
  }

  connectors(): Promise<Connector[]> {
    return Promise.resolve(structuredClone(CONNECTORS));
  }

  run(req: RunRequest): Promise<RunId> {
    if (this.records.has(req.id)) return Promise.reject(new Error(`run_exists: ${req.id}`));
    const record = this.create(req, "queued", this.now());
    if (req.kind === "task" && req.agentId === undefined) {
      // The owner's task: the mock model follows a script for its prompt.
      record.pending = [...(TASK_SCRIPTS[record.title] ?? TASK_SCRIPTS.default ?? [])];
      this.schedule();
    } else {
      record.instant = true;
      // A job's run takes a moment, so its "running" state shows.
      const delay = req.jobId === undefined ? 300 : this.stepMs;
      this.later(record, delay, () => this.finishInstant(record));
    }
    this.changed();
    return Promise.resolve(req.id);
  }

  runs(filter: RunFilter = {}): Promise<RunSummary[]> {
    const all = [...this.records.entries()]
      .filter(([, r]) => filter.jobId === undefined || r.req.jobId === filter.jobId)
      .map(([id, r]) => this.summary(id, r))
      .sort((a, b) => b.startedAt - a.startedAt);
    return Promise.resolve(filter.limit === undefined ? all : all.slice(0, filter.limit));
  }

  getRun(run: RunId): Promise<RunResult | null> {
    const record = this.records.get(run);
    if (!record) return Promise.resolve(null);
    const finished = [...record.events].reverse().find((e) => e.event.type === "finished")?.event;
    const ended = finished?.type === "finished" ? { status: finished.status, output: finished.output, finishedAt: record.finishedAt } : {};
    return Promise.resolve({ ...this.summary(run, record), ...ended });
  }

  private summary(id: RunId, r: RunRecord): RunSummary {
    return {
      id,
      kind: r.req.kind,
      state: r.state,
      title: r.title,
      startedAt: r.startedAt,
      lastSeq: r.events.length,
      failureReason: r.failureReason,
      jobId: r.req.jobId,
      agentId: r.req.agentId,
      loud: r.req.loud,
      account: r.req.account,
    };
  }

  attach(run: RunId, fromSeq: number, onEvent: (event: Seq<RunEvent>) => void): Unsubscribe {
    const record = this.records.get(run);
    if (!record) return () => {};
    for (const event of record.events) {
      if (event.seq >= fromSeq) onEvent(event);
    }
    record.listeners.add(onEvent);
    return () => record.listeners.delete(onEvent);
  }

  resume(run: RunId, reply?: string): Promise<void> {
    const record = this.records.get(run);
    if (!record) return Promise.reject(new Error(`unknown run ${run}`));
    if (record.state !== "needs-you" && record.state !== "failed") {
      return Promise.reject(new Error("run_alive"));
    }
    record.state = "queued";
    record.failureReason = undefined;
    if (reply) this.emit(record, { type: "text", delta: `Got it: “${reply}”. Continuing.` });
    record.pending = ["Picking up where I left off.", "Applying your answer.", "Done."];
    this.schedule();
    this.changed();
    return Promise.resolve();
  }

  cancel(run: RunId): Promise<void> {
    const record = this.records.get(run);
    if (!record) return Promise.resolve();
    if (record.state === "done" || record.state === "failed") return Promise.resolve();
    this.clearTimers(record);
    record.pending = [];
    record.state = "failed";
    record.failureReason = "cancelled";
    this.emit(record, { type: "finished", status: "cancelled", reason: "cancelled" });
    this.schedule();
    this.changed();
    return Promise.resolve();
  }

  onRunsChanged(listener: () => void): Unsubscribe {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** The mock opens nothing (it never touches the network); it records what the core asked for. */
  openLink(url: string): Promise<void> {
    this.links.push(url);
    return Promise.resolve();
  }

  /** The links the core asked this engine to open, oldest first (tests, the preview's toast). */
  openedLinks(): string[] {
    return [...this.links];
  }

  // ---- DeveloperEngine -----------------------------------------------------------------

  fleet(): Promise<FleetAgent[]> {
    return Promise.resolve(structuredClone(FLEET));
  }

  board(): Promise<BoardTask[]> {
    return Promise.resolve(structuredClone(BOARD));
  }

  watchPane(agentId: string, onFrame: (text: string) => void): Unsubscribe {
    const lines = PANE_LINES[agentId] ?? PANE_LINES.default ?? [];
    let shown = 1;
    onFrame(lines.slice(0, shown).join("\n"));
    const timer = setInterval(() => {
      if (shown < lines.length) {
        shown += 1;
        onFrame(lines.slice(0, shown).join("\n"));
      }
    }, this.stepMs);
    return () => clearInterval(timer);
  }

  openInTerminal(): Promise<void> {
    return Promise.resolve();
  }

  // ---- internals -----------------------------------------------------------------------

  private create(req: RunRequest, state: RunState, startedAt: number): RunRecord {
    const record: RunRecord = {
      req,
      state,
      title: req.prompt.split("\n")[0]?.trim() || req.kind,
      startedAt,
      events: [],
      listeners: new Set(),
      timers: [],
      pending: [],
    };
    this.records.set(req.id, record);
    return record;
  }

  private emit(record: RunRecord, event: RunEvent): void {
    if (event.type === "finished") record.finishedAt = this.now();
    const seq: Seq<RunEvent> = { seq: record.events.length + 1, event };
    record.events.push(seq);
    for (const listener of record.listeners) listener(seq);
  }

  private later(record: RunRecord, ms: number, fn: () => void): void {
    record.timers.push(setTimeout(fn, ms));
  }

  private clearTimers(record: RunRecord): void {
    for (const timer of record.timers) clearTimeout(timer);
    record.timers = [];
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  private mountedConnectors(record: RunRecord): [string, "connected"][] {
    return record.req.mount.kind === "connectors"
      ? record.req.mount.connectors.map((c) => [c, "connected"] as [string, "connected"])
      : [];
  }

  /** Starts queued tasks while fewer than two run. */
  private schedule(): void {
    const tasks = [...this.records.values()].filter((r) => r.req.kind === "task" && !r.instant);
    let running = tasks.filter((r) => r.state === "running").length;
    for (const record of tasks.sort((a, b) => a.startedAt - b.startedAt)) {
      if (running >= MAX_RUNNING_TASKS) break;
      if (record.state !== "queued") continue;
      record.state = "running";
      running += 1;
      if (!record.events.some((e) => e.event.type === "started")) {
        this.emit(record, { type: "started", connectors: this.mountedConnectors(record) });
      }
      this.later(record, record.stepMs ?? this.stepMs, () => this.step(record));
    }
    this.changed();
  }

  private step(record: RunRecord): void {
    if (record.state !== "running") return;
    const next = record.pending.shift();
    if (next === undefined) {
      record.state = "done";
      const output = record.req.agentId !== undefined
        ? { outcome: "Posted this week's pipeline notes", modelTurn: true, notes: PIPELINE_NOTES }
        : { status: "done", summary: record.title };
      this.emit(record, { type: "finished", status: "done", output });
      this.schedule();
      return;
    }
    this.emit(record, { type: "text", delta: next });
    this.later(record, record.stepMs ?? this.stepMs, () => this.step(record));
  }

  private finishInstant(record: RunRecord): void {
    record.state = "running";
    this.emit(record, { type: "started", connectors: this.mountedConnectors(record) });
    let output: unknown = { status: "done" };
    if (record.req.kind === "widget_author") {
      // The agent describes the widget: a declarative spec, never code.
      output = { spec: exampleFor(record.req.prompt) };
    } else if (record.req.call) {
      // A declarative widget's pinned read: the call's raw result, and no model turn.
      output = pinnedResult(record.req.call.tool, this.widgetRound);
    }
    record.state = "done";
    this.emit(record, { type: "finished", status: "done", output });
    this.changed();
  }

  private seed(): void {
    const minute = 60_000;
    const base = this.now();
    const mk = (title: string, state: RunState, agoMin: number, extra: Partial<RunRequest> = {}) => {
      const req: RunRequest = {
        id: `seed-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`,
        kind: "task",
        prompt: title,
        mount: { kind: "connectors", connectors: [SLACK] },
        needsConnectors: [],
        persist: true,
        ...extra,
      };
      const record = this.create(req, state, base - agoMin * minute);
      return record;
    };
    const done = mk("Summarize the #launch thread", "done", 50);
    this.emit(done, { type: "started", connectors: this.mountedConnectors(done) });
    for (const line of ["Read 48 messages in #launch.", "Grouped them into 5 decisions and 3 open questions.", "Done: summary posted to your notes."]) {
      this.emit(done, { type: "text", delta: line });
    }
    this.emit(done, { type: "finished", status: "done", output: { status: "done" } });

    const failed = mk("Update CRM notes from yesterday's calls", "failed", 35);
    this.emit(failed, { type: "started", connectors: this.mountedConnectors(failed) });
    this.emit(failed, { type: "text", delta: "Looking for yesterday's call notes…" });
    this.emit(failed, { type: "finished", status: "failed", reason: "The CRM connector isn't connected." });
    failed.failureReason = "The CRM connector isn't connected.";

    const needs = mk("Triage my inbox and draft replies", "needs-you", 20);
    this.emit(needs, { type: "started", connectors: this.mountedConnectors(needs) });
    this.emit(needs, { type: "text", delta: "Sorted 21 emails: 2 need replies." });
    this.emit(needs, { type: "question", text: "Tom asks about clause 7. Should I accept it as written, or ask for a 30-day notice period?" });

    // The GTM agent is mid-run when the app opens, so the Agents section shows one running.
    const gtm = mk("GTM agent", "queued", 6, {
      prompt: "GTM agent\nReviews the pipeline and drafts the weekly go-to-market notes.",
      jobId: "job-gtm-agent",
      agentId: "gtm-agent",
      loud: false,
      mount: { kind: "connectors", connectors: [SLACK, GMAIL] },
      persist: false,
    });
    gtm.stepMs = this.stepMs * 8;
    gtm.pending = [
      "Reading #sales and #gtm since Friday.",
      "Matching 6 open deals to their email threads.",
      "Northwind: intro call today; Aiko's intro is unanswered.",
      "Two deals have no reply in 5 days.",
      "Drafting this week's pipeline notes.",
      "Checking the notes against last week's.",
      "Done.",
    ];

    const running = mk("Weekly status report", "queued", 5);
    running.pending = [...(TASK_SCRIPTS["Weekly status report"] ?? [])];
    mk("Prepare the Q4 deck outline", "queued", 2).pending = [...(TASK_SCRIPTS.default ?? [])];
    mk("Find a slot for the Northwind call", "queued", 1).pending = [...(TASK_SCRIPTS.default ?? [])];
    this.schedule();
  }
}
