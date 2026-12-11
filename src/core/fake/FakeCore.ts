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
import type { Notice, Settings, WidgetInstance } from "../../state/model.ts";
import { asInstance } from "../dashboards/select.ts";
import { MemoryDashboards } from "./dashboards.ts";
import type { ApplyResult, BuiltinWidget, DashboardBackend, DashboardOp, DashboardsView, DeclarativeWidget, LegacyWidget } from "../dashboards/types.ts";
import type { DeviceStore } from "../device.ts";
import { MemoryHostStore, type HostStore } from "../host.ts";
import { newRunId, nextId } from "../ids.ts";
import { SettingsStore } from "../settings.ts";
import {
  alarmConfig,
  alarmState,
  nextAlarmAt,
  nextPomodoro,
  nextStopwatch,
  nextTimer,
  pomodoroConfig,
  pomodoroState,
  settlePomodoro,
  settleTimer,
  stopwatchState,
  timerMinutes,
  timerState,
  type PomodoroAction,
  type StopwatchAction,
  type TimerAction,
} from "../timers.ts";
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
  /** The dashboards store: the Rust core's in the app; memory when absent. */
  dashboards?: DashboardBackend;
  /** An alarm's sound (Web Audio in the app); silent when absent. */
  chime?: () => void;
  now?: () => number;
}

/** A ringing alarm may be late this long (a sleeping laptop, a throttled hidden page) and still ring. */
export const ALARM_GRACE_MS = 10 * 60_000;
/**
 * The longest one countdown waits before looking at the clock again. A timeout's clock stops
 * while the machine sleeps, so a long one would ring that much late; looking once a minute (only
 * while a timer, pomodoro or alarm waits) rings an alarm within a minute of waking.
 */
const MAX_WAIT_MS = 60_000;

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
  /** The time widgets' one-shot timeouts (an end, an alarm's next ring), by widget id, with when each fires. */
  private readonly countdowns = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  /** Each alarm's config as last seen, so a changed time is armed like a new one. */
  private readonly alarmTimes = new Map<string, string>();
  /**
   * What has rung or ended, by widget id: an alarm's occurrence, a timer's or pomodoro phase's
   * end. Set before its write goes out: the app's store takes writes one at a time, so another
   * widget's write can come back first, with this one's state not yet written, and it must not
   * ring or end again.
   */
  private readonly handled = new Map<string, number>();
  /** Alarms whose arming write is out, so a view meanwhile doesn't arm them twice. */
  private readonly arming = new Set<string>();
  private readonly dashboards: DashboardBackend;
  private readonly chime: () => void;
  /** Each declarative widget's spec as last gated, so a view that didn't change it doesn't gate it again. */
  private readonly gated = new Map<string, string>();
  /** Each pushed widget's last push seen, so a loud one notifies once per new push (not for the push it had at start). */
  private readonly pushes = new Map<string, string | null>();
  private migrating = false;

  constructor(options: FakeCoreOptions) {
    this.engine = options.engine;
    this.now = options.now ?? (() => Date.now());
    this.chime = options.chime ?? (() => {});
    this.settings = new SettingsStore({ host: options.host ?? new MemoryHostStore(), device: options.device, seed: options.settings });
    this.dashboards = options.dashboards ?? new MemoryDashboards({ now: this.now });
    this.state = {
      settings: this.settings.get(),
      notices: [],
      widgetData: {},
      widgetProblems: {},
      dashboards: null,
    };
    this.offs.push(this.settings.subscribe((settings) => this.set({ settings })));
    this.offs.push(this.dashboards.subscribe((view) => this.onView(view)));
    this.dashboards
      .read()
      .then((view) => this.onView(view))
      .catch((error: unknown) => console.error("dashboards read failed", error));
    // A hidden page's timers may be held back: look again at every return.
    if (typeof document !== "undefined") {
      const onVisible = () => {
        if (document.hidden || !this.state.dashboards) return;
        this.clearCountdowns();
        this.reconcile(this.state.dashboards);
      };
      document.addEventListener("visibilitychange", onVisible);
      this.offs.push(() => document.removeEventListener("visibilitychange", onVisible));
    }
  }

  // ---- the dashboards store ------------------------------------------------------------------

  /** A view from the store (a read, or a change event): newer than what is shown, it replaces it. */
  private onView(view: DashboardsView): void {
    if (this.disposed) return;
    const shown = this.state.dashboards;
    if (shown && view.rev <= shown.rev && shown !== view) return;
    this.set({ dashboards: view });
    // First start: the old Dashboard's widgets move into "Main", once. The old entry stays.
    if (!view.migrated && !this.migrating) {
      this.migrating = true;
      const widgets: LegacyWidget[] = this.state.settings.widgets.map((w) => (w.spec === undefined ? { type: w.type } : { type: w.type, spec: w.spec }));
      void this.dashboards
        .apply({ op: "migrate", widgets })
        .then(({ view: next }) => this.onView(next))
        .catch((error: unknown) => console.error("dashboards migration failed", error))
        .finally(() => {
          this.migrating = false;
        });
    }
    // Stored specs get the same gate as new ones (a tool no longer read-only): one that fails is
    // never run, and its tile says why.
    for (const widget of view.widgets) {
      if (widget.kind !== "declarative") continue;
      const key = JSON.stringify(widget.spec);
      this.notePush(widget);
      if (this.gated.get(widget.id) === key) continue;
      this.gated.set(widget.id, key);
      void this.checkWidget(asInstance(widget));
    }
    this.reconcile(view);
  }

  /** A loud pushed widget notifies when its agent pushes new data, as a loud refresh that finds new data does. */
  private notePush(widget: DeclarativeWidget): void {
    if (widget.spec.source?.kind !== "pushed") return;
    const at = widget.state?.pushedAt ?? null;
    const seen = this.pushes.get(widget.id);
    this.pushes.set(widget.id, at);
    if (seen === undefined || at === null || at === seen) return;
    if (widget.spec.mode === "loud") this.notify(widget.id, widget.spec.title, "New data on the Dashboard.");
  }

  async applyDashboards(op: DashboardOp): Promise<ApplyResult> {
    // The connector gate is the engine's to answer: a declarative spec passes it before the store sees it.
    if (op.op === "add_widget" && op.widget.kind === "declarative") op = { ...op, widget: { kind: "declarative", spec: await this.checkSpec(op.widget.spec) } };
    if (op.op === "update_widget" && op.spec !== undefined) op = { ...op, spec: await this.checkSpec(op.spec) };
    const result = await this.dashboards.apply(op);
    this.onView(result.view);
    return result;
  }

  private builtin(widgetId: string, type: string): BuiltinWidget | null {
    const widget = this.state.dashboards?.widgets.find((w) => w.id === widgetId);
    return widget?.kind === "builtin" && widget.type === type ? widget : null;
  }

  private async setWidgetState(widgetId: string, state: unknown): Promise<void> {
    await this.applyDashboards({ op: "set_widget_state", id: widgetId, state });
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
    this.clearCountdowns();
    this.settings.dispose();
    this.jobs.clear();
    this.disposed = true;
  }

  private clearCountdowns(): void {
    for (const { timer } of this.countdowns.values()) clearTimeout(timer);
    this.countdowns.clear();
  }

  // ---- settings ------------------------------------------------------------------------------

  async updateSettings(patch: SettingsPatch): Promise<void> {
    this.settings.update(patch);
    this.restartChangedJobs();
  }

  // ---- widgets and their data jobs -----------------------------------------------------------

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
   * connector's read tools. A pushed spec reads nothing: its data is what its agent pushed (the
   * store keeps it). A spec that shows an agent's output is refused: rlx.app has no agents of its
   * own now (deprecated/README.md).
   */
  private async checkSpec(raw: unknown): Promise<WidgetSpec> {
    const result = validateSpec(raw);
    if (!result.ok) throw new WidgetSpecError(result.errors);
    const spec = result.spec;
    const source = spec.source;
    if (source.kind === "pushed") return spec;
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
    // A pushed widget's data comes from its agent: nothing to run.
    if (!job) return null;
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
    const widget = this.state.dashboards?.widgets.find((w) => w.id === widgetId);
    if (!link || widget?.kind !== "declarative") return false;
    const checked = validateSpec(widget.spec);
    if (!checked.ok) return false;
    // A click can't be verified, so only a link the widget is showing now opens (§5.2): a pushed
    // widget shows what its agent pushed (in the store), any other its last refresh.
    const data = checked.spec.source.kind === "pushed" ? widget.state?.data : this.state.widgetData[widgetId]?.data;
    if (!linksIn(checked.spec, data).includes(link)) return false;
    // The engine hands it to the system browser; main never opens a window itself.
    await this.engine.openLink(link);
    return true;
  }

  // ---- the time widgets ----------------------------------------------------------------------

  /**
   * The time widgets' one-shot timeouts, from the store's state: a running timer's or pomodoro
   * phase's end, and each alarm's next ring. Never a tick: a tile repaints on the shared ticker
   * while it shows (src/widgets/ticker.ts). What ended while the app was away settles now.
   */
  private reconcile(view: DashboardsView): void {
    if (this.disposed) return;
    const now = this.now();
    const wanted = new Map<string, { at: number; fire: () => void }>();
    const ids = new Set(view.widgets.map((w) => w.id));
    for (const seen of [this.handled, this.alarmTimes]) for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    for (const widget of view.widgets) {
      if (widget.kind !== "builtin") continue;
      const id = widget.id;
      if (widget.type === "timer") {
        const state = timerState(widget.state, timerMinutes(widget.config));
        if (state.endsAt !== null) wanted.set(id, { at: state.endsAt, fire: () => void this.timerEnded(id) });
      } else if (widget.type === "pomodoro") {
        const state = pomodoroState(widget.state, pomodoroConfig(widget.config));
        if (state.endsAt !== null) wanted.set(id, { at: state.endsAt, fire: () => void this.pomodoroPhaseEnded(id) });
      } else if (widget.type === "alarm") {
        const config = alarmConfig(widget.config);
        // The occurrence due now: within the grace, or the next one.
        const due = nextAlarmAt(config, now - ALARM_GRACE_MS);
        const seen = this.alarmTimes.get(id);
        const times = JSON.stringify([config.time, config.days]);
        this.alarmTimes.set(id, times);
        const fresh = widget.state === undefined || widget.state === null;
        const edited = seen !== undefined && seen !== times;
        // A new alarm, or one given a new time, rings from now on, never for a time already past;
        // an edited one stays on or off. The write comes back as a view, which schedules it.
        const armed = due <= now ? due : null;
        if (fresh || (edited && alarmState(widget.state).lastFiredAt !== armed)) {
          if (this.arming.has(id)) continue;
          this.arming.add(id);
          if (armed !== null) this.handled.set(id, armed);
          this.setWidgetState(id, { on: fresh || alarmState(widget.state).on, lastFiredAt: armed })
            .catch(() => {})
            .finally(() => this.arming.delete(id));
          continue;
        }
        const state = alarmState(widget.state);
        if (!state.on) continue;
        const at = due > now || state.lastFiredAt !== due ? due : nextAlarmAt(config, due);
        wanted.set(id, { at, fire: () => void this.alarmRings(id, at) });
      }
    }
    for (const [id, entry] of this.countdowns) {
      if (wanted.get(id)?.at !== entry.at) {
        clearTimeout(entry.timer);
        this.countdowns.delete(id);
      }
    }
    for (const [id, { at, fire }] of wanted) {
      // Already rung or ended: its write is out, and the view it brings schedules what's next.
      if (this.countdowns.has(id) || this.handled.get(id) === at) continue;
      const wait = Math.max(0, at - now);
      const timer = setTimeout(() => {
        this.countdowns.delete(id);
        if (this.now() >= at) fire();
        else if (this.state.dashboards) this.reconcile(this.state.dashboards);
      }, Math.min(wait, MAX_WAIT_MS));
      this.countdowns.set(id, { at, timer });
    }
  }

  async updateTimer(widgetId: string, action: TimerAction): Promise<void> {
    const widget = this.builtin(widgetId, "timer");
    if (!widget) return;
    const minutes = timerMinutes(widget.config);
    await this.setWidgetState(widgetId, nextTimer(timerState(widget.state, minutes), action, this.now(), minutes));
  }

  async setTimerMinutes(widgetId: string, minutes: number): Promise<void> {
    const widget = this.builtin(widgetId, "timer");
    if (!widget || timerState(widget.state, timerMinutes(widget.config)).endsAt !== null) return;
    const whole = Math.max(1, Math.min(180, Math.round(minutes) || 1));
    await this.applyDashboards({ op: "update_widget", id: widgetId, config: { ...widget.config, minutes: whole } });
  }

  private async timerEnded(widgetId: string): Promise<void> {
    const widget = this.builtin(widgetId, "timer");
    if (!widget) return;
    const minutes = timerMinutes(widget.config);
    const state = timerState(widget.state, minutes);
    const settled = settleTimer(state, this.now());
    if (!settled.ended || state.endsAt === null || this.handled.get(widgetId) === state.endsAt) return;
    this.handled.set(widgetId, state.endsAt);
    await this.setWidgetState(widgetId, settled.state);
    this.notify(widgetId, "Timer finished", `Your ${minutes}-minute timer is up.`);
  }

  async updateStopwatch(widgetId: string, action: StopwatchAction): Promise<void> {
    const widget = this.builtin(widgetId, "stopwatch");
    if (!widget) return;
    await this.setWidgetState(widgetId, nextStopwatch(stopwatchState(widget.state), action, this.now()));
  }

  async updatePomodoro(widgetId: string, action: PomodoroAction): Promise<void> {
    const widget = this.builtin(widgetId, "pomodoro");
    if (!widget) return;
    const config = pomodoroConfig(widget.config);
    await this.setWidgetState(widgetId, nextPomodoro(pomodoroState(widget.state, config), action, this.now(), config));
  }

  /** A focus session ended: its break started then, and it counts. A break ended: ready to focus. */
  private async pomodoroPhaseEnded(widgetId: string): Promise<void> {
    const widget = this.builtin(widgetId, "pomodoro");
    if (!widget) return;
    const config = pomodoroConfig(widget.config);
    const state = pomodoroState(widget.state, config);
    const settled = settlePomodoro(state, this.now(), config);
    if (!settled.ended.length || state.endsAt === null || this.handled.get(widgetId) === state.endsAt) return;
    this.handled.set(widgetId, state.endsAt);
    await this.setWidgetState(widgetId, settled.state);
    const last = settled.ended[settled.ended.length - 1];
    if (settled.state.phase === "break") this.notify(widgetId, "Focus session done", `Take a ${config.breakMinutes}-minute break.`);
    else if (last === "break") this.notify(widgetId, "Break over", "Ready for the next focus session.");
  }

  async setAlarmOn(widgetId: string, on: boolean): Promise<void> {
    const widget = this.builtin(widgetId, "alarm");
    if (!widget) return;
    const state = alarmState(widget.state);
    // Turned on, it rings from now on: a time just past is let go.
    const now = this.now();
    const due = nextAlarmAt(alarmConfig(widget.config), now - ALARM_GRACE_MS);
    await this.setWidgetState(widgetId, { on, lastFiredAt: on && due <= now ? due : state.lastFiredAt });
  }

  /** The alarm's time came: it rings once for this occurrence, and stays until dismissed. */
  private async alarmRings(widgetId: string, at: number): Promise<void> {
    const widget = this.builtin(widgetId, "alarm");
    if (!widget || this.handled.get(widgetId) === at) return;
    const state = alarmState(widget.state);
    const late = this.now() - at;
    if (!state.on || state.lastFiredAt === at || late > ALARM_GRACE_MS) {
      if (this.state.dashboards) this.reconcile(this.state.dashboards);
      return;
    }
    const config = alarmConfig(widget.config);
    this.handled.set(widgetId, at);
    await this.setWidgetState(widgetId, { ...state, lastFiredAt: at });
    this.notify(widgetId, config.label ?? "Alarm", `It's ${config.time}.`, true);
    if (config.sound) {
      try {
        this.chime();
      } catch {
        // No sound: the notice still shows.
      }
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

  /** A notice; the last three stay, and a sticky one (an alarm) until dismissed whatever comes after. */
  private notify(widgetId: string, title: string, body: string, sticky = false): void {
    const notice: Notice = sticky ? { id: nextId("n"), widgetId, title, body, sticky } : { id: nextId("n"), widgetId, title, body };
    const all = [...this.state.notices, notice];
    const passing = all.filter((n) => !n.sticky);
    const drop = new Set(passing.slice(0, Math.max(0, passing.length - 3)).map((n) => n.id));
    this.set({ notices: all.filter((n) => !drop.has(n.id)) });
  }

  async dismissNotice(id: string): Promise<void> {
    this.set({ notices: this.state.notices.filter((n) => n.id !== id) });
  }
}
