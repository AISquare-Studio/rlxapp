/**
 * FakeCore: the Core interface over any Engine, with the host's data in an injected HostStore.
 * It plays the app core's parts the developer app keeps (architecture §2): the kept settings
 * (through ../settings.ts) and the Dashboard, whose widgets' data jobs, timers and notifications
 * it runs.
 *
 * It applies each change before its promise resolves; the real core applies them when the host
 * confirms, and screens follow the snapshot either way. The general-user app's parts (the agent
 * scheduler's follow-up, the send gate, Pending, pairing, accounts and routing) are in
 * deprecated/src/core/fake/FakeCore.ts.
 */
import { widgetAuthorSchema } from "../../engine/runs.ts";
import type { Engine, RunEvent, RunId, Seq, Unsubscribe } from "../../engine/types.ts";
import type { Settings, WidgetInstance } from "../../state/model.ts";
import type { DeviceStore } from "../device.ts";
import { MemoryHostStore, type HostStore } from "../host.ts";
import { newRunId, nextId } from "../ids.ts";
import { SettingsStore } from "../settings.ts";
import { BREAK_SEC, NEW_POMODORO, NEW_TIMER, nextPomodoro, nextTimer, type PomodoroAction, type TimerAction } from "../timers.ts";
import type { Core, CoreSnapshot, SettingsPatch, WidgetData, WidgetProposal, WidgetSource } from "../types.ts";
import { dataJob, jobConnectors, specJob, type DataJob } from "../widgets.ts";
import { WidgetSpecError, linksIn, safeLink, validateSpec, type WidgetSpec } from "../widgetSpec.ts";

export interface FakeCoreOptions {
  engine: Engine;
  /** This window's device settings; the composition root owns it. */
  device: DeviceStore;
  /** Where the host's app settings persist; memory when absent. */
  host?: HostStore;
  /** Seeds the host's app settings over what it stored (tests; the preview's browser checks). */
  settings?: Partial<Settings>;
  now?: () => number;
}

/** JSON with sorted keys, so two refreshes compare equal whatever order their keys came in. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

type Finished = Extract<RunEvent, { type: "finished" }>;

/** A widget's data job while anyone watches it. */
interface WidgetJob {
  widget: WidgetInstance;
  watchers: number;
  /** The job's spec as last started, to restart it when it changes. */
  key: string;
  timer?: ReturnType<typeof setInterval>;
  /** Stops the refresh in flight, cancelling its run if it hasn't finished. */
  stop: () => void;
}

export class FakeCore implements Core {
  private state: CoreSnapshot;
  private readonly engine: Engine;
  private readonly settings: SettingsStore;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly jobs = new Map<string, WidgetJob>();
  private readonly offs: Unsubscribe[] = [];
  private disposed = false;
  /** Running timers' and pomodoros' end timeouts, by "timer:<id>" / "pomodoro:<id>". */
  private readonly countdowns = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: FakeCoreOptions) {
    this.engine = options.engine;
    this.now = options.now ?? Date.now;
    this.settings = new SettingsStore({ host: options.host ?? new MemoryHostStore(), device: options.device, seed: options.settings });
    this.state = {
      settings: this.settings.get(),
      notices: [],
      widgetData: {},
      widgetProblems: {},
      timers: {},
      pomodoros: {},
    };
    this.offs.push(this.settings.subscribe((settings) => this.set({ settings })));
    // The host's stored widgets get the same gate as new ones (a changed blob, a tool that is no
    // longer read-only): one that fails is never run, and its tile says why.
    for (const widget of this.state.settings.widgets) if (widget.spec) void this.checkWidget(widget);
  }

  // ---- the store -----------------------------------------------------------------------------

  readonly snapshot = (): CoreSnapshot => this.state;

  readonly subscribe = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<CoreSnapshot>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  dispose(): void {
    for (const off of this.offs) off();
    for (const job of this.jobs.values()) this.stopJob(job);
    for (const timer of this.countdowns.values()) clearTimeout(timer);
    this.settings.dispose();
    this.jobs.clear();
    this.countdowns.clear();
    this.disposed = true;
  }

  // ---- settings ------------------------------------------------------------------------------

  async updateSettings(patch: SettingsPatch): Promise<void> {
    this.settings.update(patch);
    this.restartChangedJobs();
  }

  // ---- widgets and their data jobs -----------------------------------------------------------

  private setWidgets(widgets: WidgetInstance[]): void {
    this.settings.update({ widgets });
  }

  async addWidget(widget: WidgetInstance): Promise<void> {
    let next = widget;
    if (widget.type === "declarative") {
      // A spec that names an account makes it the widget's: the owner's choice wins from then on.
      const spec = await this.checkSpec(widget.spec);
      const account = widget.account ?? spec.account;
      next = account ? { ...widget, spec, account } : { ...widget, spec };
    }
    this.setWidgets([...this.state.settings.widgets, next]);
  }

  async removeWidget(id: string): Promise<void> {
    this.setWidgets(this.state.settings.widgets.filter((w) => w.id !== id));
    for (const key of [`timer:${id}`, `pomodoro:${id}`]) this.clearCountdown(key);
    if (this.state.timers[id] || this.state.pomodoros[id]) {
      const { [id]: _timer, ...timers } = this.state.timers;
      const { [id]: _pomodoro, ...pomodoros } = this.state.pomodoros;
      this.set({ timers, pomodoros });
    }
  }

  async moveWidget(id: string, to: number): Promise<void> {
    const widgets = [...this.state.settings.widgets];
    const from = widgets.findIndex((w) => w.id === id);
    if (from < 0) return;
    const [moved] = widgets.splice(from, 1);
    if (moved) widgets.splice(Math.max(0, Math.min(widgets.length, to)), 0, moved);
    this.setWidgets(widgets);
  }

  watchWidget(widget: WidgetInstance): Unsubscribe {
    const spec = dataJob(widget);
    if (!spec || this.disposed) return () => {};
    let job = this.jobs.get(widget.id);
    if (!job) {
      job = { widget, watchers: 0, key: "", stop: () => {} };
      this.jobs.set(widget.id, job);
    }
    job.widget = widget;
    job.watchers += 1;
    if (job.watchers === 1 || JSON.stringify(spec) !== job.key) this.startJob(job, true);
    const watched = job;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      watched.watchers -= 1;
      if (watched.watchers > 0) return;
      this.stopJob(watched);
      if (this.jobs.get(watched.widget.id) !== watched) return;
      this.jobs.delete(watched.widget.id);
      // Off screen, its data goes too: the next visit refreshes from scratch, as it always has.
      const { [watched.widget.id]: _dropped, ...rest } = this.state.widgetData;
      this.set({ widgetData: rest });
    };
  }

  async refreshWidget(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (job) this.refresh(job, true);
  }

  /** Refreshes now, then on the job's interval. */
  private startJob(job: WidgetJob, announce: boolean): void {
    const spec = dataJob(job.widget);
    if (!spec) return;
    this.stopJob(job);
    job.key = JSON.stringify(spec);
    this.refresh(job, announce);
    if (spec.everyMin) job.timer = setInterval(() => this.refresh(job, false), spec.everyMin * 60_000);
  }

  private stopJob(job: WidgetJob): void {
    if (job.timer) clearInterval(job.timer);
    job.timer = undefined;
    job.stop();
    job.stop = () => {};
  }

  /** A watched widget's job changed (its interval, its spec): start it again. */
  private restartChangedJobs(): void {
    for (const job of this.jobs.values()) {
      const spec = dataJob(job.widget);
      if (job.watchers > 0 && spec && JSON.stringify(spec) !== job.key) this.startJob(job, false);
    }
  }

  private setWidgetData(id: string, patch: Partial<WidgetData>): void {
    const current: WidgetData = this.state.widgetData[id] ?? { data: null, status: "refreshing", fetchedAt: null };
    this.set({ widgetData: { ...this.state.widgetData, [id]: { ...current, ...patch } } });
  }

  /**
   * One refresh: one engine run whose finished output is the data (a spec's pinned read). The
   * spec passes the core's gate first, every time: the validator and the read-only tool check. A
   * failed or empty refresh keeps the last good data and reports `error`. `announce` shows
   * "refreshing" (first load and Refresh now); interval refreshes stay quiet.
   */
  private refresh(job: WidgetJob, announce: boolean): void {
    const spec = dataJob(job.widget);
    if (!spec) return;
    job.stop();
    const widget = job.widget;
    if (announce || !this.state.widgetData[widget.id]) this.setWidgetData(widget.id, { status: "refreshing" });
    let active = true;
    job.stop = () => {
      active = false;
    };
    this.checkWidget(widget).then((ok) => {
      if (!active) return;
      if (ok) this.fetch(job, spec);
      else this.setWidgetData(widget.id, { status: "error" });
    });
  }

  /** Runs one refresh's fetch; `job.stop` then stops it, cancelling a run that hasn't finished. */
  private fetch(job: WidgetJob, spec: DataJob): void {
    const widget = job.widget;
    const widgetId = widget.id;
    const id = newRunId();
    let active = true;
    let finished = false;
    let off: Unsubscribe = () => {};
    job.stop = () => {
      active = false;
      off();
      // A refresh nobody waits for any more is cancelled, not left to spend a turn.
      if (!finished) void this.engine.cancel(id).catch(() => {});
    };
    this.engine
      .run({ id, kind: spec.kind, prompt: spec.prompt, mount: spec.mount, call: spec.call, needsConnectors: jobConnectors(spec), persist: false, account: spec.account })
      .then(() => {
        if (!active) return;
        off = this.follow(id, ({ event }) => {
          if (event.type !== "finished") return;
          finished = true;
          if (!active) return;
          if (event.status === "done" && event.output !== undefined && event.output !== null) this.landSpecData(widget, event.output);
          else this.setWidgetData(widgetId, { status: "error" });
        });
      })
      .catch(() => {
        if (active) this.setWidgetData(widgetId, { status: "error" });
      });
  }

  /** The gate for a stored widget's spec; records why it fails, so its tile can say. */
  private async checkWidget(widget: WidgetInstance): Promise<boolean> {
    try {
      await this.checkSpec(widget.spec);
      if (this.state.widgetProblems[widget.id]) {
        const { [widget.id]: _cleared, ...rest } = this.state.widgetProblems;
        this.set({ widgetProblems: rest });
      }
      return true;
    } catch (error) {
      const message = error instanceof WidgetSpecError ? error.errors.map((e) => `${e.path} ${e.message}`).join("; ") : String(error);
      if (this.state.widgetProblems[widget.id] !== message) this.set({ widgetProblems: { ...this.state.widgetProblems, [widget.id]: message } });
      return false;
    }
  }

  /**
   * A spec's refresh landed: new data, or the same as last time ("nothing new", and no Claude
   * usage either way: it was a pinned read). A loud widget notifies when a later refresh finds
   * new data; a silent one never does.
   */
  private landSpecData(widget: WidgetInstance, output: unknown): void {
    const previous = this.state.widgetData[widget.id]?.data;
    const had = previous !== null && previous !== undefined;
    const same = had && stableJson(previous) === stableJson(output);
    this.setWidgetData(widget.id, { data: output ?? null, status: "ok", fetchedAt: this.now(), lastRefresh: same ? "same" : "new" });
    if (had && !same && widget.spec?.mode === "loud") this.notify(widget.id, widget.spec.title, "New data on the Dashboard.");
  }

  /**
   * The core's gate for a spec: the strict validator, then its source, which must use one of that
   * connector's read tools. A spec that shows an agent's output is refused: rlx.app has no agents
   * of its own now (deprecated/README.md).
   */
  private async checkSpec(raw: unknown): Promise<WidgetSpec> {
    const result = validateSpec(raw);
    if (!result.ok) throw new WidgetSpecError(result.errors);
    const spec = result.spec;
    const source = spec.source;
    if (source.kind !== "connector") throw new WidgetSpecError([{ path: "source", message: "must read a connector: widgets that show an agent's output aren't available" }]);
    const connectors = await this.engine.connectors();
    const tool = connectors.find((c) => c.id === source.connector)?.tools.find((t) => t.name === source.tool);
    if (tool?.access !== "read") throw new WidgetSpecError([{ path: "source.tool", message: "must be one of that connector's read tools" }]);
    return spec;
  }

  async proposeWidget(request: string): Promise<WidgetProposal> {
    const id = newRunId();
    await this.engine.run({ id, kind: "widget_author", prompt: request, mount: { kind: "no_tools" }, needsConnectors: [], persist: false, outputSchema: widgetAuthorSchema() });
    const finished = await this.untilFinished(id);
    if (finished.status !== "done") throw new Error(finished.reason ?? "The agent couldn't make that widget");
    const output = (finished.output ?? {}) as { spec?: unknown };
    const spec = await this.checkSpec(output.spec);
    const sample = await this.previewWidget(spec);
    return { spec, sample };
  }

  async previewWidget(raw: WidgetSpec): Promise<unknown> {
    const spec = await this.checkSpec(raw);
    const job = specJob(spec);
    const id = newRunId();
    await this.engine.run({ id, kind: job.kind, prompt: job.prompt, mount: job.mount, call: job.call, needsConnectors: jobConnectors(job), persist: false, account: job.account });
    const finished = await this.untilFinished(id);
    if (finished.status !== "done") throw new Error(finished.reason ?? "The preview refresh failed");
    return finished.output ?? null;
  }

  async widgetSources(): Promise<WidgetSource[]> {
    const connectors = await this.engine.connectors();
    return connectors
      .filter((c) => c.status === "connected")
      .map((c) => ({ connector: c.id, tools: c.tools.filter((t) => t.access === "read").map((t) => t.name) }))
      .filter((c) => c.tools.length > 0);
  }

  async openLink(widgetId: string, url: string): Promise<boolean> {
    const link = safeLink(url);
    const widget = this.state.settings.widgets.find((w) => w.id === widgetId);
    if (!link || widget?.type !== "declarative" || !widget.spec) return false;
    const checked = validateSpec(widget.spec);
    if (!checked.ok) return false;
    // A click can't be verified, so only a link the widget is showing now opens (§5.2).
    if (!linksIn(checked.spec, this.state.widgetData[widgetId]?.data).includes(link)) return false;
    // The engine hands it to the system browser; main never opens a window itself.
    await this.engine.openLink(link);
    return true;
  }

  // ---- timer and pomodoro ----------------------------------------------------------------------

  private clearCountdown(key: string): void {
    const timer = this.countdowns.get(key);
    if (timer) clearTimeout(timer);
    this.countdowns.delete(key);
  }

  private countdown(key: string, endsAt: number | null, fire: () => void): void {
    this.clearCountdown(key);
    if (endsAt === null || this.disposed) return;
    this.countdowns.set(
      key,
      setTimeout(() => {
        this.countdowns.delete(key);
        fire();
      }, Math.max(0, endsAt - this.now())),
    );
  }

  async updateTimer(widgetId: string, action: TimerAction): Promise<void> {
    const next = nextTimer(this.state.timers[widgetId] ?? NEW_TIMER, action, this.now());
    this.set({ timers: { ...this.state.timers, [widgetId]: next } });
    this.countdown(`timer:${widgetId}`, next.endsAt, () => {
      const timer = this.state.timers[widgetId];
      if (!timer || timer.endsAt === null) return;
      this.set({ timers: { ...this.state.timers, [widgetId]: { ...timer, endsAt: null, remainingSec: 0 } } });
      const minutes = Math.round(timer.durationSec / 60);
      this.notify(widgetId, "Timer finished", `Your ${minutes}-minute timer is up.`);
    });
  }

  async updatePomodoro(widgetId: string, action: PomodoroAction): Promise<void> {
    const next = nextPomodoro(this.state.pomodoros[widgetId] ?? NEW_POMODORO, action, this.now());
    this.set({ pomodoros: { ...this.state.pomodoros, [widgetId]: next } });
    this.countdown(`pomodoro:${widgetId}`, next.endsAt, () => this.pomodoroPhaseEnded(widgetId));
  }

  /** Focus ends: a break starts and the session counts. A break ends: the pomodoro stops, ready to focus. */
  private pomodoroPhaseEnded(widgetId: string): void {
    const current = this.state.pomodoros[widgetId];
    if (!current || current.endsAt === null) return;
    if (current.phase === "focus") {
      const breakState = { phase: "break" as const, remainingSec: BREAK_SEC, endsAt: this.now() + BREAK_SEC * 1000, done: current.done + 1 };
      this.set({ pomodoros: { ...this.state.pomodoros, [widgetId]: breakState } });
      this.notify(widgetId, "Focus session done", "Take a 5-minute break.");
      this.countdown(`pomodoro:${widgetId}`, breakState.endsAt, () => this.pomodoroPhaseEnded(widgetId));
    } else {
      this.set({ pomodoros: { ...this.state.pomodoros, [widgetId]: { ...NEW_POMODORO, done: current.done } } });
      this.notify(widgetId, "Break over", "Ready for the next focus session.");
    }
  }

  // ---- following the engine's runs -----------------------------------------------------------

  /** Follows a run's events until it finishes; returns a function that stops following. */
  private follow(runId: RunId, onEvent: (event: Seq<RunEvent>) => void): Unsubscribe {
    let done = false;
    let off: Unsubscribe | undefined;
    const stop = () => {
      done = true;
      off?.();
    };
    off = this.engine.attach(runId, 1, (event) => {
      if (done) return;
      onEvent(event);
      if (event.event.type === "finished") stop();
    });
    if (done) off();
    return stop;
  }

  private untilFinished(runId: RunId): Promise<Finished> {
    return new Promise((resolve) => {
      this.follow(runId, ({ event }) => {
        if (event.type === "finished") resolve(event);
      });
    });
  }

  // ---- notifications -------------------------------------------------------------------------

  private notify(widgetId: string, title: string, body: string): void {
    this.set({ notices: [...this.state.notices, { id: nextId("n"), widgetId, title, body }].slice(-3) });
  }

  async dismissNotice(id: string): Promise<void> {
    this.set({ notices: this.state.notices.filter((n) => n.id !== id) });
  }
}
