/**
 * FakeCore: the Core interface over any Engine, with the host's data in an injected HostStore.
 * It plays the app core's parts (architecture §2): the agent scheduler's follow-up (an agent's
 * run becomes channel messages, cards, drafts, the Home briefing and a notification), widgets'
 * data jobs, the send gate (Draft, Pre-approved, Auto's 10 s hold) and storage.
 *
 * It applies each change before its promise resolves; the real core applies them when the host
 * confirms, and screens follow the snapshot either way.
 *
 * "Pending on you" is the host's list (`engine.pending`, rlxd's `pending.*`): the core follows it
 * into the snapshot, adds the drafts its gate holds as approval items, and acts on the gate's
 * decisions: an Approve only from a paired app device, a Discard from any surface.
 */
import { BRIEFING_SCHEMA, isAgentRun, widgetAuthorSchema, type Briefing } from "../../engine/runs.ts";
import {
  AUTO_ACCOUNT,
  type AccountChoice,
  type ClaudeMemoryValue,
  type Engine,
  type HostSettings,
  type GatePaired,
  type GateRefusal,
  type PairedDevice,
  type PolicyChange,
  type RoutingChange,
  type RoutingKey,
  type RoutingValue,
  type SpacePreference,
  type RunEvent,
  type RunId,
  type RunStatus,
  type RunSummary,
  type Seq,
  type Unsubscribe,
} from "../../engine/types.ts";
import { MANAGER_ID, START_OF_DAY_ID, avatarFor, jobIdFor, nextWake, scheduleLabel, seedAgents, wakeLabel, type Agent } from "../../state/agents.ts";
import { signOffText, type ActivityItem, type Card, type Draft, type Message, type Proposal, type SendMode, type Settings, type WidgetInstance } from "../../state/model.ts";
import { canRun, findConnector, holdReason, route, type ConnectorPreferences, type Route } from "../accounts.ts";
import { accountRef, revertedValue, sendAccount, type SendAccount } from "../routing.ts";
import { CLAUDE_MEMORY_KEY, withMemory } from "../claudeMemory.ts";
import type { WidgetPolicy } from "../../platform/widgetHost.ts";
import type { ConnectorId } from "../connectors.ts";
import { CUSTOM_HTML_DEFAULT, customHtmlOn, customHtmlStatus } from "../customHtml.ts";
import { pickDevice, type DeviceStore } from "../device.ts";
import { isConfirmed, isOwnPairingRequest, pairingDevice, type Pairing } from "../pairing.ts";
import { HOLD_MS, sendCheck, type SendResult } from "../gate.ts";
import { DEFAULT_APP_SETTINGS, MemoryHostStore, pickHost, type HostData, type HostStore } from "../host.ts";
import { newRunId, nextId } from "../ids.ts";
import {
  APPROVE_CHOICE,
  DEFAULT_PENDING_MARKER,
  DISCARD_CHOICE,
  PAIR_APPROVE,
  PAIR_DENY,
  isGateDevice,
  newestSeq,
  normalisePending,
  sameAccount,
  type AccountRefusal,
  type CarryFailure,
  type CarryRule,
  type NewPendingItem,
  type PendingAnswer,
  type PendingDraft,
  type PendingItem,
  type SendAccountRef,
} from "../pending.ts";
import { BREAK_SEC, NEW_POMODORO, NEW_TIMER, nextPomodoro, nextTimer, type PomodoroAction, type TimerAction } from "../timers.ts";
import type { Core, CoreSnapshot, NewDraft, PriorityCard, RevertResult, SettingsPatch, Surface, WidgetData, WidgetProposal, WidgetSource } from "../types.ts";
import { OPEN_PRS_SPEC } from "../widgetExamples.ts";
import { dataJob, jobConnectors, linkedAgent, refreshOutcome, specJob, type DataJob } from "../widgets.ts";
import { WidgetSpecError, linksIn, safeLink, validateSpec, type WidgetSpec } from "../widgetSpec.ts";
import { seedData } from "./seed.ts";

export interface FakeCoreOptions {
  engine: Engine;
  /** This window's device settings; the composition root owns it. */
  device: DeviceStore;
  /** Where the host's app settings and agents persist; memory when absent. */
  host?: HostStore;
  /** Seeds the host's app settings over what it stored (tests; the preview's browser checks). */
  settings?: Partial<Settings>;
  /** The host's agents; what the host stored, else the four demo agents. */
  agents?: Agent[];
  now?: () => number;
  /**
   * This device's widget policy, from the Rust core's `widgets_policy` (the platform reads it).
   * Absent, Custom HTML widgets count as unavailable here: the core fails closed.
   */
  widgetPolicy?: () => Promise<WidgetPolicy>;
}

/** The policy a core assumes before (or without) reading one: nothing agent-written runs. */
const NO_POLICY: WidgetPolicy = {
  widgetWebview: false,
  builtins: "main",
  agentWidgets: { on: false, reason: "the core's widget policy wasn't read" },
  eligibility: { eligible: false, reason: "the core's widget policy wasn't read" },
  residual: null,
};

/** The built-in example rc shipped as agent-made HTML is now the declarative "Open pull requests". */
function migrateWidget(widget: WidgetInstance): WidgetInstance {
  return widget.type === "agent" && !widget.html ? { id: widget.id, type: "declarative", spec: OPEN_PRS_SPEC } : widget;
}

/** JSON with sorted keys, so two refreshes compare equal whatever order their keys came in. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The owner's answer as a sentence of a reply: capitalised, and ending with a full stop. */
export function asSentence(text: string): string {
  const t = text.trim();
  const capital = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

type Finished = Extract<RunEvent, { type: "finished" }>;

/** A claim, as the host recorded it: which device, and when. */
const claimKey = (carried: NonNullable<PendingItem["carriedBy"]>) => `${carried.device}@${carried.at}`;

/** What the sink did: sent, or why nothing went (the host hears it, `pending.carry {id, failed}`). */
type Sink = "sent" | CarryFailure;

/** A draft as a fresh decision leaves it: no longer marked as not sent for its account. */
function withoutNotSent(draft: Draft): Draft {
  const { notSent: _notSent, ...rest } = draft;
  return rest;
}

/** A widget's data job while anyone watches it. */
interface WidgetJob {
  widget: WidgetInstance;
  watchers: number;
  /** The job's spec as last started, to restart it when settings change it. */
  key: string;
  timer?: ReturnType<typeof setInterval>;
  /** Stops the refresh in flight, cancelling its run if it hasn't finished. */
  stop: () => void;
  /** Its account route wasn't ready at the last refresh: it retries when the accounts change. */
  held: boolean;
}

/** How soon a failed first read of this device's pairing is tried again. */
const GATE_RETRY_MS = 5_000;
/** How many recent routing changes the core keeps for the picker and its history. */
const ROUTING_SHOWN = 20;

export class FakeCore implements Core {
  private state: CoreSnapshot;
  private readonly engine: Engine;
  private readonly device: DeviceStore;
  private readonly host: HostStore;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private viewing: Surface | null = null;
  /** Agent runs followed to their end (or delivered), by run id. */
  private readonly followed = new Map<RunId, Unsubscribe>();
  /** Approval items whose host-confirmed decision this gate carried out (or is claiming): each at most once. */
  private readonly executed = new Set<string>();
  /**
   * Drafts whose claim under a rule (Auto, a standing approval) came back `stale_approval`, by
   * item id: they wait for the person's Send now. This app's own note; the host's item is unchanged.
   */
  private readonly staleRules: Map<string, CarryRule>;
  /**
   * Items this device claimed whose send its sink then refused (it wasn't confirmed), until the
   * host has taken the report (`pending.carry {id, failed}`). Their drafts stay: never dropped as
   * "carried" by this device's own claim, and the report is tried again on the next read.
   */
  private readonly unsent = new Map<string, CarryFailure>();
  /** Reports of a claim that didn't send, in flight: one at a time per item. */
  private readonly reporting = new Set<string>();
  /** The claims the host granted this core, by item: which device and when (`carriedBy`). */
  private readonly claims = new Map<string, string>();
  /**
   * This core's own claims that its sink refused and the host took back (the report). A read
   * from before the report still shows such a claim: it is never taken for a send made elsewhere,
   * so the draft is never dropped for it. A newer claim (another device, another window) is.
   */
  private readonly reported = new Map<string, string>();
  /** Reads of the list issued up to here are older than a report the host took: they're never applied. */
  private pendingFloor = 0;
  /** Auto's holds, by draft id, so Undo can stop one. */
  private readonly holds = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly jobs = new Map<string, WidgetJob>();
  private readonly offs: Unsubscribe[] = [];
  private firstRead = true;
  /** runs() reads, numbered, so a slow older read never overwrites a newer one. */
  private readsIssued = 0;
  private readsApplied = 0;
  /** pending.list reads, numbered the same way. */
  private pendingReadsIssued = 0;
  private pendingReadsApplied = 0;
  private disposed = false;
  /** routing reads, numbered like runs() reads: a slow older read never overwrites a newer one. */
  private routingReadsIssued = 0;
  private routingReadsApplied = 0;
  /** policy reads (`policy.claude_memory`), numbered the same way. */
  private policyReadsIssued = 0;
  private policyReadsApplied = 0;
  /** The host blob's migration marker, kept on every save. */
  private readonly migratedFrom?: string;
  /** accounts() reads, numbered like runs() reads. */
  private accountReadsIssued = 0;
  private accountReadsApplied = 0;
  /** Waits for limited accounts to reset, by account id. */
  private readonly waits = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly policy: Promise<WidgetPolicy>;
  /** Running timers' and pomodoros' end timeouts, by "timer:<id>" / "pomodoro:<id>". */
  private readonly countdowns = new Map<string, ReturnType<typeof setTimeout>>();
  /** The first read of this device's pairing: every send and answer waits for it, failing closed. */
  private readonly gateRead: Promise<void>;
  /** hello reads, numbered like runs() reads. */
  private gateReadsIssued = 0;
  private gateReadsApplied = 0;
  /** A retry of a failed first read of this device's pairing, while it is still unknown. */
  private gateRetry: ReturnType<typeof setTimeout> | null = null;
  /** A `gate.pair` this core made is in flight. */
  private asking = false;
  /** The request this core waits on (`gate.pair_wait`); an older wait's answer is ignored. */
  private waitingOn: string | null = null;

  constructor(options: FakeCoreOptions) {
    this.engine = options.engine;
    this.device = options.device;
    this.host = options.host ?? new MemoryHostStore();
    this.now = options.now ?? Date.now;
    const stored = this.host.load();
    this.migratedFrom = stored?.migratedFrom;
    // Kept with the host's data, so a relaunch still says why a draft waits.
    this.staleRules = new Map(Object.entries(stored?.staleRules ?? {}).filter((e): e is [string, CarryRule] => e[1] === "auto" || e[1] === "standing"));
    const now = this.now();
    const agents = options.agents ?? (stored?.agents.length ? stored.agents : seedAgents(now));
    const hostSettings = { ...DEFAULT_APP_SETTINGS, ...stored?.settings, ...pickHost(options.settings ?? {}) };
    const widgets = hostSettings.widgets.map(migrateWidget).map((w) => {
      const agentId = w.agentId ?? linkedAgent(w, agents);
      return agentId ? { ...w, agentId } : w;
    });
    const settings: Settings = { ...hostSettings, widgets, ...this.device.get() };
    this.state = {
      settings,
      agents,
      runningAgents: [],
      ...seedData(settings, now),
      unread: {},
      briefing: null,
      notices: [],
      widgetData: {},
      pending: [],
      pendingMarker: { ...DEFAULT_PENDING_MARKER },
      gateDevices: [],
      pairing: null,
      devices: [],
      selfConfirmRefused: [],
      routing: { versions: { "routing.connectors": 0, "routing.spaces": 0 }, spaces: {}, changes: [], self: null },
      claudeMemory: { version: 0, spaces: {}, changes: [], self: null, space: null },
      service: null,
      accounts: { list: null, refreshing: false, connecting: null, waitingFor: [] },
      widgetPolicy: null,
      widgetProblems: {},
      timers: {},
      pomodoros: {},
    };
    this.saveHost();
    this.offs.push(this.device.subscribe((device) => this.set({ settings: { ...this.state.settings, ...device } })));
    this.offs.push(this.engine.onRunsChanged(() => this.readRuns()));
    this.offs.push(this.engine.onHostSettingsChanged((service) => this.setService(service)));
    this.offs.push(this.engine.pending.onChanged(() => void this.readPending()));
    this.offs.push(this.engine.onAccountsChanged(() => this.readAccounts()));
    this.offs.push(this.engine.gate.onChanged(() => void this.readGate()));
    this.gateRead = this.readGate();
    // The host's routing preferences, and who changes them from any surface.
    this.offs.push(this.engine.routing.onChanged(() => void this.readRouting()));
    void this.startRouting();
    // The host's protected `policy.claude_memory`, and who changes it from any surface.
    this.offs.push(this.engine.policy.onChanged(() => void this.readClaudeMemory()));
    void this.readClaudeMemory();
    this.readRuns();
    void this.readPending();
    this.readAccounts();
    // The drafts the gate already holds wait on the owner too.
    for (const draft of this.state.drafts) void this.itemFor(draft);
    this.engine
      .hostSettings()
      .then((service) => this.setService(service))
      .catch((error: unknown) => console.error("hostSettings() failed", error));
    this.policy = (options.widgetPolicy?.() ?? Promise.resolve(NO_POLICY)).catch((error: unknown) => {
      console.error("widget policy failed", error);
      return NO_POLICY;
    });
    void this.policy.then((widgetPolicy) => this.set({ widgetPolicy }));
    // The host's stored widgets get the same gate as new ones (a changed blob, a tool that is no
    // longer read-only): one that fails is never run, and its tile says why.
    for (const widget of widgets) if (widget.spec) void this.checkWidget(widget);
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
    if (patch.settings || patch.agents) this.saveHost();
    for (const listener of this.listeners) listener();
  }

  /** The host keeps its app settings and the agent definitions (rlxd's settings API). */
  private saveHost(): void {
    const data: HostData = { settings: pickHost(this.state.settings), agents: this.state.agents };
    if (this.staleRules?.size) data.staleRules = Object.fromEntries(this.staleRules);
    this.host.save(this.migratedFrom ? { ...data, migratedFrom: this.migratedFrom } : data);
  }

  view(surface: Surface | null): void {
    this.viewing = surface;
    if (surface?.kind === "channel" && this.state.unread[surface.id]) {
      this.set({ unread: { ...this.state.unread, [surface.id]: 0 } });
    }
    if (surface?.kind === "pending") this.seePending();
  }

  dispose(): void {
    for (const off of [...this.offs, ...this.followed.values()]) off();
    for (const timer of this.holds.values()) clearTimeout(timer);
    for (const timer of this.waits.values()) clearTimeout(timer);
    for (const job of this.jobs.values()) this.stopJob(job);
    for (const timer of this.countdowns.values()) clearTimeout(timer);
    if (this.gateRetry !== null) clearTimeout(this.gateRetry);
    this.holds.clear();
    this.waits.clear();
    this.jobs.clear();
    this.countdowns.clear();
    this.disposed = true;
  }

  // ---- settings ------------------------------------------------------------------------------

  async updateSettings(patch: SettingsPatch): Promise<void> {
    // Send modes are the gate's: they change only through setSendMode.
    const allowed: Partial<Settings> = { ...patch };
    delete allowed.sendModes;
    const device = pickDevice(allowed);
    const host = pickHost(allowed);
    if (Object.keys(host).length) this.set({ settings: { ...this.state.settings, ...host } });
    if (Object.keys(device).length) this.device.update(device);
    this.restartChangedJobs();
  }

  async setSendMode(connector: ConnectorId, mode: SendMode): Promise<boolean> {
    // The real core confirms Auto in its own native dialog before it changes anything; the
    // preview's typed confirmation stands in for it until then.
    this.set({ settings: { ...this.state.settings, sendModes: { ...this.state.settings.sendModes, [connector]: mode } } });
    return true;
  }

  async updateServiceSettings(patch: Partial<Omit<HostSettings, "customHtml">>): Promise<void> {
    // Custom HTML widgets change only through setCustomHtml, which checks this device's policy
    // and the residual's confirmation; a patch here can't carry them.
    const { customHtml: _gated, ...rest } = patch as Partial<HostSettings>;
    this.setService(await this.engine.updateHostSettings(rest));
  }

  /** The host's settings, and the Pending switches among them. */
  private setService(service: HostSettings): void {
    this.set({ service, pendingMarker: { ...this.state.pendingMarker, muted: service.pendingMuted, enabled: service.pendingOn } });
  }

  // ---- widgets and their data jobs -----------------------------------------------------------

  private setWidgets(widgets: WidgetInstance[]): void {
    this.set({ settings: { ...this.state.settings, widgets } });
  }

  async addWidget(widget: WidgetInstance): Promise<void> {
    let next = widget;
    // A spec that names an account makes it the widget's "Using account": the picker shows what
    // its refreshes use, and the owner's choice there wins from then on.
    const withSpec = (spec: WidgetSpec): WidgetInstance => {
      const account = widget.account ?? spec.account;
      return account ? { ...widget, spec, account } : { ...widget, spec };
    };
    if (widget.type === "declarative") {
      next = withSpec(await this.checkSpec(widget.spec));
    } else if (widget.type === "agent") {
      // The HTML path exists only while the owner has it on and this device may run it. Its
      // data comes from its spec, through the same gate as a declarative widget's.
      const policy = await this.policy;
      if (!customHtmlOn(policy, this.state.service?.customHtml)) throw new Error("Custom HTML widgets are off on this device");
      if (typeof widget.html !== "string" || !widget.html) throw new Error("A Custom HTML widget needs its HTML");
      const spec = await this.checkSpec(widget.spec);
      next = { ...withSpec(spec), title: spec.title };
    }
    const linked = next.agentId ?? linkedAgent(next, this.state.agents);
    this.setWidgets([...this.state.settings.widgets, linked ? { ...next, agentId: linked } : next]);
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

  private jobFor(widget: WidgetInstance): DataJob | null {
    return dataJob(widget, this.state.settings);
  }

  watchWidget(widget: WidgetInstance): Unsubscribe {
    const spec = this.jobFor(widget);
    if (!spec || this.disposed) return () => {};
    let job = this.jobs.get(widget.id);
    if (!job) {
      job = { widget, watchers: 0, key: "", stop: () => {}, held: false };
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
    const spec = this.jobFor(job.widget);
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

  /** Settings changed a watched widget's job (its interval, its prompt): start it again. */
  private restartChangedJobs(): void {
    for (const job of this.jobs.values()) {
      const spec = this.jobFor(job.widget);
      if (job.watchers > 0 && spec && JSON.stringify(spec) !== job.key) this.startJob(job, false);
    }
  }

  private setWidgetData(id: string, patch: Partial<WidgetData>): void {
    const current: WidgetData = this.state.widgetData[id] ?? { data: null, status: "refreshing", fetchedAt: null };
    this.set({ widgetData: { ...this.state.widgetData, [id]: { ...current, ...patch } } });
  }

  /**
   * One refresh: one engine run whose finished output is the data (a spec's pinned read, or the
   * latest output of its agent's run). A widget with a spec passes the core's gate first, every
   * time: the validator and the read-only tool check. A failed or empty refresh keeps the last
   * good data and reports `error`. `announce` shows "refreshing" (first load and Refresh now);
   * interval refreshes stay quiet.
   */
  private refresh(job: WidgetJob, announce: boolean): void {
    const spec = this.jobFor(job.widget);
    if (!spec) return;
    job.stop();
    const widget = job.widget;
    // An account route that isn't ready holds the refresh: it never runs on another account
    // behind the owner's back. The widget says why; it retries when the accounts change. (An
    // agent-output widget runs nothing, on any account.)
    job.held = !spec.fromAgent && !canRun(this.routeOf(jobConnectors(spec), spec.account));
    if (job.held) {
      this.setWidgetData(widget.id, { status: "held" });
      return;
    }
    if (announce || !this.state.widgetData[widget.id]) this.setWidgetData(widget.id, { status: "refreshing" });
    if (!widget.spec) {
      this.fetch(job, spec);
      return;
    }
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
    if (spec.fromAgent) {
      let active = true;
      job.stop = () => {
        active = false;
      };
      this.latestOutput(spec.fromAgent)
        .then((output) => active && this.landSpecData(widget, output))
        .catch(() => active && this.setWidgetData(widgetId, { status: "error" }));
      return;
    }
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
      .run({ id, kind: spec.kind, prompt: spec.prompt, mount: spec.mount, call: spec.call, needsConnectors: jobConnectors(spec), persist: false, agentId: spec.agentId, account: spec.account })
      .then(() => {
        if (!active) return;
        off = this.follow(id, ({ event }) => {
          if (event.type !== "finished") return;
          finished = true;
          if (!active) return;
          if (event.status === "done" && event.output !== undefined && event.output !== null) {
            if (widget.spec) {
              this.landSpecData(widget, event.output);
              return;
            }
            const at = this.now();
            this.setWidgetData(widgetId, { data: event.output, status: "ok", fetchedAt: at });
            const outcome = refreshOutcome(event.output);
            // This widget is its agent's silent run: each fetch is that agent's latest outcome.
            if (outcome && spec.agentId) this.updateAgent(spec.agentId, { lastRun: { at, ...outcome, runId: id } });
          } else {
            this.setWidgetData(widgetId, { status: "error" });
          }
        });
      })
      .catch(() => {
        if (active) this.setWidgetData(widgetId, { status: "error" });
      });
  }

  // ---- accounts and their connectors ---------------------------------------------------------

  private routeOf(connectors: ConnectorId[], choice: AccountChoice): Route {
    return route(this.state.accounts.list, connectors, choice, this.state.settings.connectorAccounts, this.now());
  }

  private setAccounts(patch: Partial<CoreSnapshot["accounts"]>): void {
    this.set({ accounts: { ...this.state.accounts, ...patch } });
  }

  private readAccounts(): Promise<void> {
    const read = ++this.accountReadsIssued;
    return this.engine
      .accounts()
      .then((list) => {
        if (this.disposed || read < this.accountReadsApplied) return;
        this.accountReadsApplied = read;
        this.applyAccounts(list);
      })
      .catch((error: unknown) => console.error("accounts() failed", error));
  }

  private applyAccounts(list: CoreSnapshot["accounts"]["list"]): void {
    const now = this.now();
    // A wait ends when its account's limit has reset.
    const waitingFor = this.state.accounts.waitingFor.filter((id) => {
      const limited = (list ?? []).some((a) => a.id === id && a.limitedUntil !== undefined && a.limitedUntil > now);
      if (!limited) {
        clearTimeout(this.waits.get(id));
        this.waits.delete(id);
      }
      return limited;
    });
    const wasRead = this.accountsRead();
    this.setAccounts({ list, waitingFor });
    this.retryHeld();
    // Approvals that waited for the account to be nameable go now.
    if (!wasRead && this.accountsRead()) this.followGateDecisions(this.state.pending);
  }

  /** Held refreshes go again: the accounts, a preference or a wait changed. */
  private retryHeld(): void {
    for (const job of this.jobs.values()) {
      if (job.watchers > 0 && job.held) this.refresh(job, true);
    }
  }

  async refreshAccounts(): Promise<void> {
    this.setAccounts({ refreshing: true });
    try {
      const list = await this.engine.accounts({ refresh: true });
      this.accountReadsApplied = ++this.accountReadsIssued;
      this.applyAccounts(list);
    } finally {
      this.setAccounts({ refreshing: false });
    }
  }

  async connectConnector(account: string, connector: ConnectorId): Promise<boolean> {
    this.setAccounts({ connecting: { account, connector } });
    try {
      const ok = await this.engine.connectConnector(account, connector, () => {});
      await this.readAccounts();
      return ok;
    } catch {
      return false;
    } finally {
      this.setAccounts({ connecting: null });
    }
  }

  async setWidgetAccount(widgetId: string, choice: AccountChoice): Promise<void> {
    // A changed account changes the widget's data job: its watcher restarts it.
    this.setWidgets(this.state.settings.widgets.map((w) => (w.id === widgetId ? { ...w, account: choice } : w)));
  }

  async preferAccount(connector: ConnectorId, account: string): Promise<void> {
    const found = this.state.accounts.list?.find((a) => a.id === account);
    const identity = found ? findConnector(found, connector)?.identity : undefined;
    await this.writeRouting((current) => ({ ...current, [connector]: identity ? { account, identity } : { account } }));
  }

  async forgetPreference(connector: ConnectorId): Promise<void> {
    await this.writeRouting((current) => {
      const { [connector]: _forgotten, ...rest } = current;
      return rest;
    });
  }

  async revertRoutingChange(version: number): Promise<RevertResult> {
    const change = this.state.routing.changes.find((c) => c.version === version);
    if (!change) return "gone";
    const current: RoutingValue = change.key === "routing.connectors" ? this.state.settings.connectorAccounts : this.state.routing.spaces;
    const value = revertedValue(current, change);
    // Already as it was before that change (a later one put it back): nothing to write.
    if (JSON.stringify(value) === JSON.stringify(current)) return "reverted";
    // Only over what this device read: a change made since gets `conflict`, and nothing is overwritten.
    const result = await this.engine.routing.set(change.key, value, this.state.routing.versions[change.key]).catch((error: unknown) => {
      console.error("routing revert failed", error);
      return null;
    });
    await this.readRouting();
    // rlx didn't answer: nothing changed, and the person hears that, never "It changed again".
    if (!result) return "unreachable";
    if (result.ok) return "reverted";
    return result.error === "conflict" ? "changed_again" : "refused";
  }

  /** The account a send on `connector` goes out on now (the run's own `account`, or Auto's route), or null when it can't be named. */
  private namedAccount(connector: ConnectorId, account?: string): SendAccount | null {
    return sendAccount(this.state.accounts.list, connector, this.state.settings.connectorAccounts, this.now(), account);
  }

  /**
   * Whether the account a send goes out on can be said yet: the accounts and the routing
   * preferences have been read. Until then, another device's Approve waits (it isn't claimed),
   * so a launch never refuses one on a guess.
   */
  private accountsRead(): boolean {
    return this.state.accounts.list !== null && this.state.routing.self !== null;
  }

  /**
   * The sink's check: the send goes out on the account its decision named (`named`), or not at
   * all. Never on one rlx can't name now (it fails closed), nor on another that routing moved it
   * to since (the manager agent's change during Auto's hold, say).
   */
  private sinkAccount(connector: ConnectorId, held: string | undefined, named: SendAccountRef | undefined): { ok: true; account: SendAccount } | { ok: false; why: AccountRefusal } {
    const now = this.namedAccount(connector, held);
    if (!now) return { ok: false, why: "account_unknown" };
    if (!named || !sameAccount(named, accountRef(now))) return { ok: false, why: "account_changed" };
    return { ok: true, account: now };
  }

  // ---- routing preferences (the host's `routing.connectors` and `routing.spaces`) ----------------

  /**
   * The first read. A host with no `routing.connectors` yet takes this host's saved answers once,
   * so nothing is lost moving them to the key every surface writes.
   */
  private async startRouting(): Promise<void> {
    const saved = this.state.settings.connectorAccounts;
    const now = await this.engine.routing.get("routing.connectors").catch(() => null);
    if (now && now.version === 0 && Object.keys(saved).length) await this.engine.routing.set("routing.connectors", saved, 0).catch(() => null);
    await this.readRouting();
  }

  /** Reads both keys and their recent changes (who, when, before and after); held work retries when the connectors' changed. */
  private async readRouting(): Promise<void> {
    const read = ++this.routingReadsIssued;
    let connectors: { value: RoutingValue; version: number };
    let spaces: { value: RoutingValue; version: number };
    let changes: RoutingChange[];
    try {
      [connectors, spaces, changes] = await Promise.all([
        this.engine.routing.get("routing.connectors"),
        this.engine.routing.get("routing.spaces"),
        this.engine.routing.history(ROUTING_SHOWN),
      ]);
    } catch (error: unknown) {
      console.error("routing read failed", error);
      return;
    }
    if (this.disposed || read < this.routingReadsApplied) return;
    this.routingReadsApplied = read;
    const value = connectors.value as ConnectorPreferences;
    const changed = JSON.stringify(value) !== JSON.stringify(this.state.settings.connectorAccounts);
    const versions: Record<RoutingKey, number> = { "routing.connectors": connectors.version, "routing.spaces": spaces.version };
    const wasRead = this.accountsRead();
    this.set({
      settings: { ...this.state.settings, connectorAccounts: value },
      routing: { versions, spaces: spaces.value as Record<string, SpacePreference>, changes, self: this.engine.routing.self() },
    });
    if (changed) this.retryHeld();
    if (!wasRead && this.accountsRead()) this.followGateDecisions(this.state.pending);
  }

  /**
   * This person's own change to `routing.connectors`. It shows at once (and held work retries),
   * then goes to the host over the version this device read: if another surface changed it first,
   * the latest is read and the change is made again over it, once.
   */
  private async writeRouting(next: (current: ConnectorPreferences) => ConnectorPreferences): Promise<void> {
    const version = this.state.routing.versions["routing.connectors"];
    const value = next(this.state.settings.connectorAccounts);
    this.set({ settings: { ...this.state.settings, connectorAccounts: value } });
    this.retryHeld();
    let result = await this.engine.routing.set("routing.connectors", value, version).catch(() => null);
    if (result && !result.ok && result.error === "conflict") {
      await this.readRouting();
      result = await this.engine.routing.set("routing.connectors", next(this.state.settings.connectorAccounts), this.state.routing.versions["routing.connectors"]).catch(() => null);
    }
    await this.readRouting();
  }

  // ---- Claude Code's own memory (the protected `policy.claude_memory`) ---------------------------

  /** Reads the key, its recent changes (who, when, before and after), and the engine's current-space id. */
  private async readClaudeMemory(): Promise<void> {
    const read = ++this.policyReadsIssued;
    let current: { value: ClaudeMemoryValue; version: number };
    let changes: PolicyChange[];
    let space: string | null;
    try {
      [current, changes, space] = await Promise.all([this.engine.policy.get(CLAUDE_MEMORY_KEY), this.engine.policy.history(ROUTING_SHOWN), this.engine.space()]);
    } catch (error: unknown) {
      console.error("policy read failed", error);
      return;
    }
    if (this.disposed || read < this.policyReadsApplied) return;
    this.policyReadsApplied = read;
    this.set({ claudeMemory: { version: current.version, spaces: current.value.spaces, changes, self: this.engine.policy.self(), space } });
  }

  async setClaudeMemory(space: string, on: boolean): Promise<void> {
    const value = withMemory({ spaces: this.state.claudeMemory.spaces }, space, on);
    // Over the version this device read: if another paired device changed it first, read the latest
    // and make the change again over it, once. A non-gate device gets `not_gate`: nothing changes.
    let result = await this.engine.policy.set(CLAUDE_MEMORY_KEY, value, this.state.claudeMemory.version).catch(() => null);
    if (result && !result.ok && result.error === "conflict") {
      await this.readClaudeMemory();
      result = await this.engine.policy.set(CLAUDE_MEMORY_KEY, withMemory({ spaces: this.state.claudeMemory.spaces }, space, on), this.state.claudeMemory.version).catch(() => null);
    }
    await this.readClaudeMemory();
  }

  async waitFor(account: string): Promise<void> {
    const found = this.state.accounts.list?.find((a) => a.id === account);
    if (!found?.limitedUntil || this.state.accounts.waitingFor.includes(account)) return;
    this.setAccounts({ waitingFor: [...this.state.accounts.waitingFor, account] });
    // When the limit resets, the accounts are read again and held work goes.
    const ms = Math.min(2 ** 31 - 1, Math.max(0, found.limitedUntil - this.now()));
    this.waits.set(account, setTimeout(() => void this.refreshAccounts(), ms));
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
   * A spec's refresh landed (a declarative or Custom HTML widget): new data, or the same as last
   * time ("nothing new", and no Claude usage either way: it was a pinned read). A loud widget
   * notifies when a later refresh finds new data; a silent one never does.
   */
  private landSpecData(widget: WidgetInstance, output: unknown): void {
    const previous = this.state.widgetData[widget.id]?.data;
    const had = previous !== null && previous !== undefined;
    const same = had && stableJson(previous) === stableJson(output);
    this.setWidgetData(widget.id, { data: output ?? null, status: "ok", fetchedAt: this.now(), lastRefresh: same ? "same" : "new" });
    if (had && !same && widget.spec?.mode === "loud") this.notify({ widgetId: widget.id }, widget.title ?? widget.spec.title, "New data on Home.");
  }

  /** The output of an agent's latest finished run, or null if it hasn't finished one. */
  private async latestOutput(agentId: string): Promise<unknown> {
    const runs = await this.engine.runs({ jobId: jobIdFor(agentId), limit: 5 });
    const done = runs.find((r) => r.state === "done");
    if (!done) return null;
    return (await this.engine.getRun(done.id))?.output ?? null;
  }

  /**
   * The core's gate for a spec: the strict validator, then its source. A connector source must
   * use one of that connector's read tools; an agent source must be one of the owner's agents.
   */
  private async checkSpec(raw: unknown): Promise<WidgetSpec> {
    const result = validateSpec(raw);
    if (!result.ok) throw new WidgetSpecError(result.errors);
    const spec = result.spec;
    const source = spec.source;
    if (source.kind === "connector") {
      const connectors = await this.engine.connectors();
      const tool = connectors.find((c) => c.id === source.connector)?.tools.find((t) => t.name === source.tool);
      if (tool?.access !== "read") throw new WidgetSpecError([{ path: "source.tool", message: "must be one of that connector's read tools" }]);
    } else if (!this.state.agents.some((a) => a.id === source.agentId)) {
      throw new WidgetSpecError([{ path: "source.agentId", message: "must be one of your agents" }]);
    }
    return spec;
  }

  async proposeWidget(request: string, account: AccountChoice): Promise<WidgetProposal> {
    // The same route check as every run: a held account fails it with the reason, not generically.
    const r = this.routeOf([], account);
    if (!canRun(r)) throw new Error(holdReason(r, this.now()));
    const offerHtml = customHtmlOn(await this.policy, this.state.service?.customHtml);
    const id = newRunId();
    await this.engine.run({
      id,
      kind: "widget_author",
      prompt: request,
      mount: { kind: "no_tools" },
      needsConnectors: [],
      persist: false,
      account,
      outputSchema: widgetAuthorSchema(offerHtml),
    });
    const finished = await this.untilFinished(id);
    if (finished.status !== "done") throw new Error(finished.reason ?? "The agent couldn't make that widget");
    const output = (finished.output ?? {}) as { spec?: unknown; html?: unknown };
    const spec = await this.checkSpec(output.spec);
    const sample = await this.previewWidget(spec);
    const html = offerHtml && typeof output.html === "string" && output.html.length > 0 && output.html.length <= 512 * 1024 ? output.html : undefined;
    return html ? { spec, sample, html } : { spec, sample };
  }

  async previewWidget(raw: WidgetSpec): Promise<unknown> {
    const spec = await this.checkSpec(raw);
    const job = specJob(spec);
    if (job.fromAgent) return this.latestOutput(job.fromAgent);
    // A held route runs nothing, on any account: the preview has no data and says why.
    if (!canRun(this.routeOf(jobConnectors(job), job.account))) return null;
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

  // ---- Custom HTML widgets -------------------------------------------------------------------

  async setCustomHtml(on: boolean, confirmResidual?: string): Promise<boolean> {
    const current = this.state.service?.customHtml ?? (await this.engine.hostSettings()).customHtml ?? CUSTOM_HTML_DEFAULT;
    if (!on) {
      // Off forgets the confirmations: turning it on again shows the warning again.
      await this.writeCustomHtml({ on: false, acceptedResiduals: [] });
      return false;
    }
    const status = customHtmlStatus(await this.policy, current);
    if (status.kind !== "available" && status.kind !== "needs-confirm") return false;
    let accepted = current.acceptedResiduals;
    if (status.kind === "needs-confirm") {
      // Its warning was shown and confirmed for exactly this residual, or it stays off.
      if (confirmResidual !== status.residual) return false;
      accepted = [...accepted, status.residual];
    }
    await this.writeCustomHtml({ on: true, acceptedResiduals: accepted });
    return true;
  }

  /** The only writer of the host's Custom HTML setting: setCustomHtml, after its checks. */
  private async writeCustomHtml(customHtml: HostSettings["customHtml"]): Promise<void> {
    this.setService(await this.engine.updateHostSettings({ customHtml }));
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
      this.notify({ widgetId }, "Timer finished", `Your ${minutes}-minute timer is up.`);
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
      this.notify({ widgetId }, "Focus session done", "Take a 5-minute break.");
      this.countdown(`pomodoro:${widgetId}`, breakState.endsAt, () => this.pomodoroPhaseEnded(widgetId));
    } else {
      this.set({ pomodoros: { ...this.state.pomodoros, [widgetId]: { ...NEW_POMODORO, done: current.done } } });
      this.notify({ widgetId }, "Break over", "Ready for the next focus session.");
    }
  }

  // ---- agents --------------------------------------------------------------------------------

  private updateAgent(id: string, patch: Partial<Agent>): void {
    this.set({ agents: this.state.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  }

  async wake(agentId: string): Promise<void> {
    // Read-only until this device is paired: no run starts.
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    const agent = this.state.agents.find((a) => a.id === agentId);
    if (!agent || this.state.runningAgents.includes(agent.id)) return;
    const account = agent.account ?? AUTO_ACCOUNT;
    const r = this.routeOf(agent.connectors, account);
    if (!canRun(r)) {
      // Nothing moves silently: the wake waits, and the agent's channel says why.
      this.post(agent.id, "system", { text: `Didn't wake: ${holdReason(r, this.now())}. Nothing ran.` });
      return;
    }
    await this.engine.run({
      id: newRunId(),
      kind: "task",
      prompt: `${agent.name}\n${agent.purpose}`,
      jobId: agent.jobId,
      agentId: agent.id,
      loud: agent.mode === "loud",
      account,
      outputSchema: agent.role === "briefing" ? BRIEFING_SCHEMA : undefined,
      mount: { kind: "connectors", connectors: agent.connectors },
      // Its connectors: what Auto routes on, and what must be connected before its first turn.
      needsConnectors: agent.connectors,
      persist: agent.mode === "loud",
    });
  }

  async setPaused(agentId: string, paused: boolean): Promise<void> {
    this.updateAgent(agentId, { state: paused ? "paused" : "asleep" });
  }

  async editAgent(agentId: string, next: Proposal): Promise<void> {
    const others = this.state.agents.filter((a) => a.id !== agentId);
    this.updateAgent(agentId, { ...next, avatar: avatarFor(next.name, others) });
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

  private untilFinished(runId: RunId, onEvent: (event: RunEvent) => void = () => {}): Promise<Finished> {
    return new Promise((resolve) => {
      this.follow(runId, ({ event }) => {
        onEvent(event);
        if (event.type === "finished") resolve(event);
      });
    });
  }

  private readRuns(): void {
    const read = ++this.readsIssued;
    this.engine
      .runs()
      .then((runs) => {
        if (this.disposed || read < this.readsApplied) return;
        this.readsApplied = read;
        this.onRuns(runs);
      })
      .catch((error: unknown) => console.error("runs() failed", error));
  }

  private onRuns(runs: RunSummary[]): void {
    const first = this.firstRead;
    this.firstRead = false;

    const running = [...new Set(runs.filter((r) => isAgentRun(r) && (r.state === "running" || r.state === "queued")).map((r) => r.agentId ?? ""))];
    if (!sameList(running, this.state.runningAgents)) this.set({ runningAgents: running });

    // Runs are newest first, so the first ended run met per job is that job's latest outcome.
    const latestSeen = new Set<string>();
    for (const run of runs) {
      if (!isAgentRun(run) || this.followed.has(run.id)) continue;
      const agentId = run.agentId ?? "";
      if (first && (run.state === "done" || run.state === "failed")) {
        // It ended while the app was closed: deliver the job's latest outcome (the 9:00
        // briefing), once; older ones are history.
        const latest = !latestSeen.has(run.jobId ?? "");
        latestSeen.add(run.jobId ?? "");
        this.followed.set(run.id, () => {});
        if (latest) void this.deliverLate(run.id, agentId);
        continue;
      }
      this.followed.set(
        run.id,
        this.follow(run.id, ({ event }) => {
          if (event.type === "finished") this.finishAgentRun(agentId, run.id, event.status, event.output, false);
        }),
      );
    }
  }

  /** An outcome that ended before the core started, read with run.get. */
  private async deliverLate(runId: RunId, agentId: string): Promise<void> {
    const result = await this.engine.getRun(runId).catch(() => null);
    if (!result?.status) return;
    this.finishAgentRun(agentId, runId, result.status, result.output, true);
  }

  /**
   * An agent's run ended: its output becomes messages and cards, and the agent sleeps again.
   * Once per run: an outcome already recorded from this run is never delivered twice. A late
   * outcome (the app was closed) fires no notification: the service's tray already did.
   */
  private finishAgentRun(agentId: string, runId: RunId, status: RunStatus, output: unknown, late: boolean): void {
    const agent = this.state.agents.find((a) => a.id === agentId);
    if (!agent || agent.lastRun?.runId === runId) return;
    const at = this.now();
    if (status !== "done") {
      this.updateAgent(agent.id, { lastRun: { at, outcome: status === "cancelled" ? "Stopped" : "Failed", modelTurn: false, runId } });
      this.post(agent.id, "system", { text: `Woke and ${status === "cancelled" ? "was stopped" : "failed"}. Asleep again.` });
      return;
    }
    if (agent.role === "briefing" && output && typeof output === "object" && "doNow" in output) {
      this.deliverBriefing(agent, runId, output as Briefing, late);
      return;
    }
    const result = (output ?? {}) as { outcome?: string; modelTurn?: boolean };
    const outcome = result.outcome ?? "Done";
    this.updateAgent(agent.id, { lastRun: { at, outcome, modelTurn: result.modelTurn ?? false, runId } });
    this.post(agent.id, "system", { text: `Woke · ${outcome} · asleep again` });
    if (agent.mode === "loud" && !late) this.notify({ channel: agent.id }, agent.name, outcome);
  }

  private deliverBriefing(agent: Agent, runId: RunId, b: Briefing, late: boolean): void {
    const at = this.now();
    const priority: PriorityCard = { type: "priority", title: "Start of day", doNow: b.doNow, today: b.today, waiting: b.waiting };
    const first = this.state.settings.ownerName.split(" ")[0] ?? "";
    const channel = agent.id;
    if (agent.outputs.includes("channel")) {
      this.post(channel, "agent", { text: `Good morning ${first}. ${b.summary}` });
      this.post(channel, "agent", { card: priority });
      this.post(channel, "agent", { card: { type: "promise", ...b.promise } });
      this.post(channel, "agent", { card: { type: "checklist", title: "Before 10:00", items: b.checklist.map((text) => ({ text, done: false })) } });
      const draftId = this.addDraft({
        origin: "task",
        connector: b.draft.connector,
        destination: b.draft.to,
        subject: b.draft.subject,
        body: b.draft.body,
        context: b.draft.context,
      });
      this.post(channel, "agent", { text: "I drafted one reply. Nothing sends until you say so." });
      this.post(channel, "agent", { card: { type: "email-draft", draftId } });
      this.post(channel, "agent", {
        card: {
          type: "needs-context",
          id: nextId("nc"),
          question: b.needsContext.question,
          to: b.needsContext.to,
          subject: b.needsContext.subject,
          connector: b.needsContext.connector,
          sources: b.needsContext.sources,
          draftTemplate: b.needsContext.draftTemplate,
        },
      });
    }
    if (agent.outputs.includes("dashboard")) this.set({ briefing: { at, card: priority } });
    if (agent.mode === "loud" && !late) this.notify({ channel }, agent.name, `${b.doNow.length} to do now. First: ${b.doNow[0]?.text ?? ""}`);
    const outcome = `Posted the briefing: ${b.doNow.length} now, ${b.today.length} today, ${b.waiting.length} waiting on you`;
    this.updateAgent(agent.id, { lastRun: { at, outcome, modelTurn: true, runId } });
  }

  private notify(target: { channel?: string; widgetId?: string }, title: string, body: string): void {
    this.set({ notices: [...this.state.notices, { id: nextId("n"), ...target, title, body }].slice(-3) });
  }

  async dismissNotice(id: string): Promise<void> {
    this.set({ notices: this.state.notices.filter((n) => n.id !== id) });
  }

  // ---- conversations -------------------------------------------------------------------------

  private post(channel: string, from: Message["from"], body: Pick<Message, "text" | "card" | "streaming">): string {
    const message: Message = { id: nextId("m"), channel, from, at: this.now(), ...body };
    const here = this.viewing?.kind === "channel" && this.viewing.id === channel;
    const unread = from === "agent" && !here ? { ...this.state.unread, [channel]: (this.state.unread[channel] ?? 0) + 1 } : this.state.unread;
    this.set({ messages: [...this.state.messages, message], unread });
    return message.id;
  }

  private patchMessage(id: string, patch: (message: Message) => Partial<Message>): void {
    this.set({ messages: this.state.messages.map((m) => (m.id === id ? { ...m, ...patch(m) } : m)) });
  }

  private setCard(id: string, card: Card): void {
    this.patchMessage(id, () => ({ card }));
  }

  async sendMessage(channel: string, text: string): Promise<void> {
    const body = text.trim();
    if (!body) return;
    // Read-only until this device is paired: nothing is sent, not even to an agent.
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    this.post(channel, "owner", { text: body });
    if (channel === MANAGER_ID) {
      // The manager turns what the owner said into a proposal card (a parse_instruction run).
      const finished = await this.engine
        .run({ id: newRunId(), kind: "parse_instruction", prompt: body, mount: { kind: "no_tools" }, needsConnectors: [], persist: false })
        .then((run) => this.untilFinished(run))
        .catch(() => null);
      const output = finished?.output as (Proposal & { reply?: string }) | undefined;
      if (finished?.status !== "done" || !output) {
        this.post(channel, "agent", { text: "Sorry, I couldn't work that out. Try saying what you want and when." });
        return;
      }
      const { reply, ...proposal } = output;
      this.post(channel, "agent", { text: reply ?? "Here's what I'd set up." });
      this.post(channel, "agent", { card: { type: "proposal", id: nextId("p"), proposal, status: "proposed" } });
      return;
    }
    // An agent's channel: a chat turn with that agent, on its account; its reply streams in. A
    // turn mounts no tools, so only the account matters: a held one says why, and nothing runs.
    const account = this.state.agents.find((a) => a.id === channel)?.account ?? AUTO_ACCOUNT;
    const r = this.routeOf([], account);
    if (!canRun(r)) {
      this.post(channel, "system", { text: `Can't reply now: ${holdReason(r, this.now())}. Nothing ran.` });
      return;
    }
    const replyId = this.post(channel, "agent", { text: "", streaming: true });
    try {
      const run = await this.engine.run({ id: newRunId(), kind: "task", prompt: body, agentId: channel, account, mount: { kind: "no_tools" }, needsConnectors: [], persist: true });
      await this.untilFinished(run, (event) => {
        if (event.type === "text") this.patchMessage(replyId, (m) => ({ text: (m.text ?? "") + event.delta }));
      });
      this.patchMessage(replyId, () => ({ streaming: false }));
    } catch {
      // The turn never started: say so, rather than leave a reply streaming forever.
      this.patchMessage(replyId, (m) => ({ text: m.text || "Sorry, that didn't go through. Try again.", streaming: false }));
    }
  }

  async answerNeedsContext(messageId: string, answer: string): Promise<void> {
    const text = answer.trim();
    const message = this.state.messages.find((m) => m.id === messageId);
    const card = message?.card;
    if (!text || !message || card?.type !== "needs-context") return;
    const draftId = this.addDraft({
      origin: "task",
      connector: card.connector,
      destination: card.to,
      subject: card.subject,
      body: card.draftTemplate.replace("{answer}", asSentence(text)),
      context: `Drafted from your answer: “${text}”`,
    });
    this.setCard(message.id, { ...card, answered: text });
    this.post(message.channel, "owner", { text });
    this.post(message.channel, "agent", { card: { type: "email-draft", draftId } });
  }

  async confirmProposal(messageId: string, value: Proposal): Promise<Agent> {
    const agents = this.state.agents;
    const slug = value.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
    const taken = new Set(agents.map((a) => a.id));
    let id = value.role === "briefing" && !taken.has(START_OF_DAY_ID) ? START_OF_DAY_ID : slug;
    for (let n = 2; taken.has(id); n += 1) id = `${slug}-${n}`;
    const agent: Agent = {
      id,
      jobId: jobIdFor(id),
      name: value.name.trim() || "New agent",
      avatar: avatarFor(value.name, agents),
      purpose: value.purpose || "Created with the manager.",
      role: value.role,
      connectors: value.connectors,
      ...(value.account ? { account: value.account } : {}),
      schedule: value.schedule,
      mode: value.mode,
      outputs: value.outputs,
      state: "asleep",
    };
    this.set({ agents: [...agents, agent] });
    const message = this.state.messages.find((m) => m.id === messageId);
    if (message?.card?.type === "proposal") {
      this.setCard(messageId, { ...message.card, proposal: value, status: "confirmed" });
      const now = this.now();
      this.post(message.channel, "agent", {
        text: `Done. ${value.name} is scheduled for ${scheduleLabel(value.schedule).toLowerCase()}. It sleeps until then; next wake ${wakeLabel(nextWake(value.schedule, now), now)}.`,
      });
    }
    return agent;
  }

  async cancelProposal(messageId: string): Promise<void> {
    const card = this.state.messages.find((m) => m.id === messageId)?.card;
    if (card?.type === "proposal") this.setCard(messageId, { ...card, status: "cancelled" });
  }

  // ---- drafts and the send gate --------------------------------------------------------------
  //
  // One path for every gate decision (architecture §8.1, review #4648): the host's Pending list
  // records the decision first, and the gate acts only on what the host confirmed, once
  // (`executeGate`). So a stale window can never send what another surface discarded, and a
  // decision made anywhere (here, the TUI, the Claude Code panel) is carried out here.

  private setDrafts(drafts: Draft[], extra: Partial<CoreSnapshot> = {}): void {
    this.set({ ...extra, drafts });
  }

  private patchDraft(id: string, patch: Partial<Draft>): void {
    this.setDrafts(this.state.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }

  /** The core mints the id (architecture §8.2); the draft waits on the owner in Pending too. */
  private addDraft(draft: NewDraft): string {
    const id = nextId("d");
    const created: Draft = { ...draft, id, status: "pending", createdAt: this.now() };
    this.setDrafts([created, ...this.state.drafts]);
    void this.itemFor(created);
    return id;
  }

  async createDraft(draft: NewDraft): Promise<string> {
    const id = this.addDraft(draft);
    await this.readPending();
    return id;
  }

  async editDraft(id: string, body: string): Promise<void> {
    this.patchDraft(id, { body });
  }

  async discardDraft(id: string): Promise<void> {
    await this.decide(id, DISCARD_CHOICE);
  }

  /** Not a decision yet: the draft sends when the owner presses Send. */
  async approveDraft(id: string): Promise<void> {
    this.patchDraft(id, { status: "approved" });
  }

  async approveAndSend(id: string): Promise<void> {
    await this.decide(id, APPROVE_CHOICE);
  }

  private sent(id: string): boolean {
    return this.state.activity.some((a) => a.id === `act-${id}`);
  }

  async send(id: string): Promise<SendResult> {
    // Never a send while this device is unconfirmed (new, waiting, or updated since its pin).
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return "refused";
    const draft = this.state.drafts.find((d) => d.id === id);
    if (!draft || draft.status === "held") return "refused";
    // Never a send whose account can't be named: it fails closed. The one its card names now is
    // the one it goes out on, or not at all: a rule's send checks it again at the sink.
    const named = this.namedAccount(draft.connector);
    if (!named) return "refused";
    this.setDrafts(this.state.drafts.map((d) => (d.id === id ? { ...withoutNotSent(d), sendsOn: accountRef(named) } : d)));
    const { mode, covered } = sendCheck(draft, this.state.settings, this.state.approvals);
    if (draft.status === "approved") {
      await this.decide(id, APPROVE_CHOICE);
      return this.sent(id) ? "sent" : "refused";
    }
    // Its rule already found it over a day old: a rule never sends it now (it only gets older by
    // the host's clock), so it says so at once instead of holding it again. The person's Send now
    // in Pending sends it.
    if ((mode === "auto" || (mode === "preapproved" && covered)) && this.state.pending.some((i) => i.draftId === id && i.status === "open" && i.staleRule)) return "stale";
    if (mode === "auto") {
      this.patchDraft(id, { status: "held" });
      this.holds.set(
        id,
        setTimeout(() => {
          this.holds.delete(id);
          void this.sendUnderRule(id, "auto");
        }, HOLD_MS),
      );
      return "held";
    }
    if (mode === "preapproved" && covered) {
      await this.sendUnderRule(id, "standing");
      if (this.sent(id)) return "sent";
      return this.state.pending.some((i) => i.draftId === id && i.staleRule) ? "stale" : "refused";
    }
    return "refused";
  }

  async undoSend(id: string): Promise<void> {
    if (!this.clearHold(id)) return;
    this.patchDraft(id, { status: "pending" });
  }

  private clearHold(id: string): boolean {
    const timer = this.holds.get(id);
    if (timer === undefined) return false;
    clearTimeout(timer);
    this.holds.delete(id);
    return true;
  }

  /** A draft's approval item, added if it isn't on the list yet (idempotent by its key). */
  private async itemFor(draft: Draft): Promise<PendingItem | null> {
    return this.engine.pending.add(this.approvalFor(draft)).catch((error: unknown) => {
      console.error("pending.add() failed", error);
      return null;
    });
  }

  /** The owner decides a draft: the host records it, then the gate acts on what the host confirmed. */
  private async decide(draftId: string, label: typeof APPROVE_CHOICE | typeof DISCARD_CHOICE): Promise<void> {
    // An unconfirmed device decides nothing: it isn't in the gate role.
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    const draft = this.state.drafts.find((d) => d.id === draftId);
    if (!draft) return;
    // An Approve waits until the account it goes out on can be named, and names it: the send goes
    // out on that account or not at all. A Discard never waits.
    const named = label === APPROVE_CHOICE ? this.namedAccount(draft.connector) : null;
    if (label === APPROVE_CHOICE && !named) return;
    const item = await this.itemFor(draft);
    if (!item) return;
    if (named) this.setDrafts(this.state.drafts.map((d) => (d.id === draftId ? withoutNotSent(d) : d)));
    const confirmed = await this.engine.pending.answer(item.id, { kind: "choice", label, ...(named ? { account: accountRef(named) } : {}) }).catch(() => null);
    if (confirmed) await this.executeGate(confirmed);
    await this.readPending();
  }

  /**
   * The gate sends without the owner (Auto's hold, a standing approval). It takes the same
   * first-wins claim at the host as an approval does, under its rule (`pending.carry {id, auto:
   * true, rule}`, rlx #691 6.3), and sends only what the host confirmed. The host records the rule,
   * never an answer or a dismissal by the person, and keeps the item open for the person's
   * confirm. Otherwise nothing is sent:
   * - a Discard that landed first, on any device, closed the item (`not_open`): the draft goes;
   * - another device claimed it first (`already_carried`): it was sent there, and the draft goes;
   * - the draft waited more than 24 h (`stale_approval`): it waits for the person's Send now;
   * - a person decided it meanwhile (`not_approved`): that decision is what the gate carries out.
   */
  private async sendUnderRule(draftId: string, rule: CarryRule): Promise<void> {
    const draft = this.state.drafts.find((d) => d.id === draftId);
    if (!draft) return;
    // Auto's hold ended, or a standing approval covers it, while this device is unconfirmed:
    // nothing sends, and the draft waits for the owner again.
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) {
      if (draft.status === "held") this.patchDraft(draftId, { status: "pending" });
      return;
    }
    const item = await this.itemFor(draft);
    if (!item) return;
    // Checked again after that wait: the host is never asked to claim a send this device,
    // unpaired or updated meanwhile, won't make.
    if (!isConfirmed(this.state.pairing)) {
      this.holdBack(draftId);
      return;
    }
    // Only on the account named when Send was pressed: one rlx can't name now (the terminal
    // forgot the choice during the hold), or another that routing moved it to (the manager
    // agent's change), sends nothing. The draft waits, and its card says why.
    const check = this.sinkAccount(draft.connector, undefined, this.state.drafts.find((d) => d.id === draftId)?.sendsOn);
    if (!check.ok) {
      this.holdBack(draftId);
      this.patchDraft(draftId, { notSent: check.why });
      await this.readPending();
      return;
    }
    const account = accountRef(check.account);
    // This call is claiming it: a read that sees the claim land leaves the draft to this call.
    this.executed.add(item.id);
    const claim = await this.engine.pending.carry(item.id, { rule, account }).catch((error: unknown) => {
      console.error("pending.carry() failed", error);
      return null;
    });
    if (claim?.ok) {
      this.claimed(item.id, claim.item);
      // The sink re-checks the pairing and the account: if an unpair or an update, or a routing
      // change, landed mid-claim, nothing went, and the host hears so (never "Sent").
      const sent = this.sendDraft(draftId, rule === "auto" ? "auto" : "standing approval", account);
      if (sent !== "sent") await this.reportNotSent(item.id, sent);
    } else if (claim?.error === "already_carried") {
      // Claimed elsewhere, or earlier here: it went once. Not if this device's own claim is one
      // its sink refused: that draft waits, and the host is told again.
      const failed = this.unsent.get(item.id);
      if (failed) await this.reportNotSent(item.id, failed);
      else this.dropDraft(draftId);
    } else {
      // Not claimed: whatever comes next (the person's Send now, another decision) is new.
      this.executed.delete(item.id);
      if (claim?.error === "stale_approval") this.setStaleRule(item.id, rule);
      else if (claim?.item) await this.executeGate(claim.item);
    }
    // Nothing was claimed here (the host refused, or didn't answer): a draft still held waits, unsent.
    if (this.state.drafts.find((d) => d.id === draftId)?.status === "held") this.patchDraft(draftId, { status: "pending" });
    await this.readPending();
  }

  /**
   * The gate carries out a decision the host recorded, once per item:
   * - an Approve that a paired app device made (this one, or another): the gate claims the send
   *   at the host first (`pending.carry`), and sends only what it claimed. If another device, or
   *   this one before a relaunch, claimed it already, it was sent: the local draft goes, unsent.
   *   An Approve more than 24 h old isn't sent (`stale_approval`): the host reopens the item,
   *   and the person confirms it again here;
   * - a Discard from any surface, or a dismissal, sends nothing.
   * An Approve that names no paired app device never sends (rlxd answers the TUI, the CLI,
   * Remote and an unpaired device `not_gate`; this check fails closed if a host ever records one).
   * And the gate claims only what it can deliver: a draft held in another window is that window's
   * to claim, so a window without it never burns the claim and sends nothing.
   */
  private async executeGate(item: PendingItem): Promise<void> {
    // A pairing request is rlxd's gate's to carry out, never a send.
    if (item.kind !== "approval" || item.pairing || item.status === "open" || item.status === "assumed" || this.executed.has(item.id)) return;
    if (item.status === "dismissed" || item.answer === DISCARD_CHOICE) {
      this.executed.add(item.id);
      if (item.draftId) this.dropDraft(item.draftId);
      return;
    }
    if (item.answer !== APPROVE_CHOICE || !isGateDevice(item.answeredDevice, this.state.gateDevices)) return;
    if (!this.canDeliver(item)) return;
    // An unconfirmed device claims nothing and sends nothing; once it is paired again, the next
    // read carries what is still unclaimed.
    if (!isConfirmed(this.state.pairing)) return;
    // Which account it goes out on can be said once the accounts and the routing are read (at
    // launch, say): until then it waits, unclaimed, and the read that completes them carries it.
    if (!this.accountsRead()) return;
    // The claim names the account it would go out on now (null: rlx can't name one). The host
    // claims it only if that is the account the Approve named; otherwise nothing is claimed, and
    // the item comes back open for the person's fresh confirm on the account its card names.
    const connector = item.draft?.connector ?? this.state.drafts.find((d) => d.id === item.draftId)?.connector;
    const named = connector ? this.namedAccount(connector, item.draft?.account) : null;
    const account = named ? accountRef(named) : null;
    this.executed.add(item.id);
    const claim = await this.engine.pending.carry(item.id, { account }).catch((error: unknown) => {
      console.error("pending.carry() failed", error);
      return null;
    });
    const failed = this.unsent.get(item.id);
    if (claim?.ok) {
      this.claimed(item.id, claim.item);
      const sent = this.deliver(item, "owner", account ?? undefined);
      if (sent !== "sent") await this.reportNotSent(item.id, sent);
    } else if (claim?.error === "already_carried" && failed) await this.reportNotSent(item.id, failed);
    else if (claim?.error === "already_carried" && item.draftId) this.dropDraft(item.draftId);
    // The host didn't answer: the next read tries the claim again (it is still once, at the host).
    // A stale approval, or one whose account changed or can't be named, came back open: the
    // person's fresh Approve is a new decision to carry out.
    else if (!claim || claim.error === "stale_approval" || claim.error === "account_unknown" || claim.error === "account_changed") this.executed.delete(item.id);
  }

  /**
   * What this core can send for an approval: a draft it holds, or a denied write's drafted
   * content. Never a held draft's content from the list: the draft may have been edited here.
   */
  private canDeliver(item: PendingItem): boolean {
    return item.draftId ? this.state.drafts.some((d) => d.id === item.draftId) : item.draft !== undefined;
  }

  /**
   * Sends what an approval is about: the draft the gate holds, or a denied write's drafted content.
   * The sink checks the pairing itself, right before the send: an unpair or an update can land
   * while a claim or a withdrawal is in flight, and then nothing is sent.
   */
  private deliver(item: PendingItem, by: ActivityItem["approvedBy"], named: SendAccountRef | undefined): Sink {
    if (!isConfirmed(this.state.pairing)) {
      if (item.draftId) this.holdBack(item.draftId);
      return "not_confirmed";
    }
    if (item.draftId) return this.sendDraft(item.draftId, by, named);
    // A write rlxd denied while the app was away: the gate is back, and it sends the drafted
    // content, on its run's account, the one the Approve named.
    if (!item.draft) return "not_confirmed";
    const check = this.sinkAccount(item.draft.connector, item.draft.account, named);
    if (!check.ok) return check.why;
    this.set({ activity: [this.activityFor(item.id, item.draft, by, check.account), ...this.state.activity] });
    return "sent";
  }

  /**
   * This device claimed a send and its sink refused it (it wasn't confirmed): nothing went. The
   * host hears so (`pending.carry {id, failed}`), records "Not sent: this device isn't
   * confirmed" and reopens the item for a fresh confirm; the draft stays here, pending. Until the
   * host takes the report, this device never drops that draft as carried by its own claim.
   */
  private async reportNotSent(itemId: string, failure: CarryFailure): Promise<boolean> {
    this.unsent.set(itemId, failure);
    if (this.reporting.has(itemId)) return false;
    this.reporting.add(itemId);
    try {
      const report = await this.engine.pending.carryFailed(itemId, failure).catch((error: unknown) => {
        console.error("pending.carry(failed) failed", error);
        return null;
      });
      // Not taken (rlxd didn't answer, or another device holds the claim): it stays here, and the
      // next read reports it again. Taken, or nothing left to report: the next decision is a new one.
      if (!report || (!report.ok && report.error === "already_carried")) return false;
      // Taken: a read from before it (one a pairing change issued mid-claim, say) still shows this
      // device's claim. It's never applied, and the claim is remembered as this device's own
      // reported one, so no read can take it for a send made elsewhere and drop the draft.
      const claim = this.claims.get(itemId);
      if (claim) this.reported.set(itemId, claim);
      this.claims.delete(itemId);
      this.pendingFloor = this.pendingReadsIssued;
      this.unsent.delete(itemId);
      this.executed.delete(itemId);
      void this.readPending();
      return true;
    } finally {
      this.reporting.delete(itemId);
    }
  }

  /** The host granted this core a claim: remembered, so a report of it can be told from a send made elsewhere. */
  private claimed(itemId: string, item: PendingItem): void {
    if (item.carriedBy) this.claims.set(itemId, claimKey(item.carriedBy));
  }

  private setStaleRule(itemId: string, rule: CarryRule): void {
    this.staleRules.set(itemId, rule);
    this.saveHost();
  }

  /** What a send adds to the activity log, with the sign-off. */
  private activityFor(id: string, content: Omit<PendingDraft, "tool" | "args">, approvedBy: ActivityItem["approvedBy"], sent: SendAccount): ActivityItem {
    const { agentName, ownerName } = this.state.settings;
    return {
      from: { account: sent.account.id, name: sent.account.name, ...(sent.identity ? { identity: sent.identity } : {}) },
      id: `act-${id}`,
      at: this.now(),
      connector: content.connector,
      destination: content.destination,
      subject: content.subject,
      body: content.body,
      signOff: signOffText(agentName, ownerName),
      approvedBy,
    };
  }

  /** A send that won't happen now: Auto's hold ends, and the draft waits for the owner again. */
  private holdBack(draftId: string): void {
    this.clearHold(draftId);
    if (this.state.drafts.find((d) => d.id === draftId)?.status === "held") this.patchDraft(draftId, { status: "pending" });
  }

  /** Sends a draft: it leaves the queue and enters the activity log with the sign-off. Never while this device is unconfirmed. */
  private sendDraft(id: string, approvedBy: ActivityItem["approvedBy"], named: SendAccountRef | undefined): Sink {
    const draft = this.state.drafts.find((d) => d.id === id);
    if (!draft) return "not_confirmed";
    if (!isConfirmed(this.state.pairing)) {
      this.holdBack(id);
      return "not_confirmed";
    }
    // On the account its decision named, or not at all (a routing change can land mid-claim).
    const check = this.sinkAccount(draft.connector, undefined, named);
    if (!check.ok) {
      this.holdBack(id);
      return check.why;
    }
    this.clearHold(id);
    this.setDrafts(
      this.state.drafts.filter((d) => d.id !== id),
      { activity: [this.activityFor(draft.id, draft, approvedBy, check.account), ...this.state.activity] },
    );
    return "sent";
  }

  private dropDraft(id: string): void {
    if (!this.state.drafts.some((d) => d.id === id)) return;
    this.clearHold(id);
    this.setDrafts(this.state.drafts.filter((d) => d.id !== id));
  }

  async revokeApproval(id: string): Promise<void> {
    this.set({ approvals: this.state.approvals.map((a) => (a.id === id ? { ...a, status: "revoked" } : a)) });
  }

  // ---- Pending on you ------------------------------------------------------------------------

  /** Reads the host's list and the marker; a slow older read never overwrites a newer one. */
  private async readPending(): Promise<void> {
    const read = ++this.pendingReadsIssued;
    try {
      const [items, seen, devices] = await Promise.all([
        this.engine.pending.list(),
        this.engine.pending.seen(),
        // Who may approve a send. If the host can't say, the last list it gave stands.
        this.engine.gateDevices().catch((error: unknown) => {
          console.error("gateDevices() failed", error);
          return this.state.gateDevices;
        }),
      ]);
      // Older than a newer read, or than a report the host took: never applied.
      if (this.disposed || read < this.pendingReadsApplied || read <= this.pendingFloor) return;
      this.pendingReadsApplied = read;
      this.applyPending(items, seen, devices);
    } catch (error: unknown) {
      console.error("pending.list() failed", error);
    }
  }

  private applyPending(hostItems: PendingItem[], seen: number, gateDevices: string[]): void {
    // The owner-only rule holds whatever the host says (it fails closed). This device never shows
    // a request to pair itself (it can't vouch for itself), nor any pairing request before it
    // knows which device it is. A draft whose claim under a rule came back stale says so while it
    // is still open; once decided, the note goes.
    let staleChanged = false;
    for (const id of [...this.staleRules.keys()]) {
      const item = hostItems.find((i) => i.id === id);
      if (item?.status !== "open" || item.sourceResolved) staleChanged = this.staleRules.delete(id) || staleChanged;
    }
    if (staleChanged) this.saveHost();
    const self = pairingDevice(this.state.pairing);
    const items = hostItems
      .filter((item) => !item.pairing || (self !== undefined && !isOwnPairingRequest(item, self)))
      .map(normalisePending)
      .map((item) => {
        const rule = this.staleRules.get(item.id);
        return rule ? { ...item, staleRule: rule } : item;
      });
    // While the section is on screen here (a visible window), what arrives counts as seen, on every device.
    const newest = newestSeq(items);
    const open = this.viewing?.kind === "pending";
    // The marker only moves forward, so a read that left before the latest move can't pull it back.
    const known = Math.max(seen, this.state.pendingMarker.seen);
    this.set({ pending: items, gateDevices, pendingMarker: { ...this.state.pendingMarker, seen: open ? Math.max(known, newest) : known } });
    if (open && newest > known) void this.engine.pending.seen(newest).catch(() => {});
    this.followGateDecisions(items);
  }

  /**
   * Decisions made on other devices and surfaces reach the gate here. Another paired app device's
   * Approve is claimed and sent once, as is one approved while this app was closed (rlx #691,
   * 6.3: at each launch, the app carries what nobody claimed). A Discard from any surface drops
   * the draft. The host's claim keeps a send to once across devices and relaunches: a claimed
   * item is never sent again, and a local copy of its draft goes.
   */
  private followGateDecisions(items: PendingItem[]): void {
    for (const item of items) {
      if (item.kind !== "approval" || item.pairing) continue;
      // This device's own claim that its sink refused: the draft waits, and the host is told again.
      const failed = this.unsent.get(item.id);
      if (failed) {
        if (item.carriedBy) void this.reportNotSent(item.id, failed).then((taken) => (taken ? this.readPending() : undefined));
        else {
          // The host no longer holds the claim (it took the report): the next decision is a new one.
          this.unsent.delete(item.id);
          this.executed.delete(item.id);
        }
        continue;
      }
      if (this.executed.has(item.id)) continue;
      // Claimed already (by a person's approval, or by the gate under its rule, which leaves the
      // item open for a confirm): it was sent once, so a local copy of its draft goes, unsent.
      // Never for this device's own claim that the host took back: nothing went, and the draft waits.
      if (item.carriedBy && this.reported.get(item.id) === claimKey(item.carriedBy)) continue;
      if (item.carriedBy) {
        this.executed.add(item.id);
        if (item.draftId) this.dropDraft(item.draftId);
        continue;
      }
      if (item.status === "open") continue;
      void this.executeGate(item);
    }
  }

  /** The approval item for a draft the gate holds: owner-only (sending on the owner's behalf). */
  private approvalFor(draft: Draft): NewPendingItem {
    return {
      key: `draft:${draft.id}`,
      kind: "approval",
      asker: this.state.settings.agentName || "Your agent",
      title: `To ${draft.destination}`,
      text: draft.context || "A draft waits for your approval.",
      suggested: [
        { label: APPROVE_CHOICE, description: "Sends it now, with your sign-off" },
        { label: DISCARD_CHOICE, description: "Nothing is sent" },
      ],
      topic: "sending",
      ownerOnly: true,
      createdAt: draft.createdAt,
      draftId: draft.id,
      draft: { connector: draft.connector, destination: draft.destination, subject: draft.subject, body: draft.body },
    };
  }

  async answerPending(id: string, answer: PendingAnswer): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (!item) return;
    // Read-only until this device is paired: it answers nothing.
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    if (item.pairing) {
      // Another device's request: only Approve or Deny, through `gate.pair_answer`, and never one
      // about this device (it isn't listed here anyway; rlxd answers it self_confirm).
      if (isOwnPairingRequest(item, pairingDevice(this.state.pairing))) return;
      if (answer.kind !== "choice" || (answer.label !== PAIR_APPROVE && answer.label !== PAIR_DENY)) return;
      const { requestId } = item.pairing;
      const result = await this.engine.gate.pairAnswer(requestId, answer.label === PAIR_APPROVE).catch(() => null);
      // rlx #713: on one host, a device pinned to the asker's own code can't answer it. The card
      // then says calmly that the host's CLI decides it; the request stays open for that.
      if (result && "error" in result && result.error === "not_gate" && result.detail?.reason === "self_confirm" && !this.state.selfConfirmRefused.includes(requestId)) {
        this.set({ selfConfirmRefused: [...this.state.selfConfirmRefused, requestId] });
      }
      await Promise.all([this.readGate(), this.readPending()]);
      return;
    }
    // The gate's decisions: only an explicit Approve or Discard, recorded by the host first.
    // Any other choice decides nothing; free text goes to the list as a note and never sends.
    if (item.kind === "approval" && answer.kind === "choice" && answer.label !== APPROVE_CHOICE && answer.label !== DISCARD_CHOICE) return;
    // An Approve of a draft this window doesn't hold fails closed: it couldn't send it, so the host
    // never records an approval nothing here carries out. A Discard still works.
    if (item.kind === "approval" && answer.kind === "choice" && answer.label === APPROVE_CHOICE && !this.holdsDraft(item)) return;
    // A send is approved only once the account it goes out on can be named, and its Approve names
    // it: the send goes out on that account or not at all. It fails closed.
    let decided = answer;
    if (item.kind === "approval" && item.draft && answer.kind === "choice" && answer.label === APPROVE_CHOICE) {
      const named = this.namedAccount(item.draft.connector, item.draft.account);
      if (!named) return;
      decided = { ...answer, account: accountRef(named) };
      if (item.draftId) this.setDrafts(this.state.drafts.map((d) => (d.id === item.draftId ? withoutNotSent(d) : d)));
    }
    const confirmed = await this.engine.pending.answer(id, decided).catch(() => null);
    if (confirmed) await this.executeGate(confirmed);
    await this.readPending();
  }

  /** Whether this window holds an approval's draft (a denied write carries its own content). */
  private holdsDraft(item: PendingItem): boolean {
    return !item.draftId || this.state.drafts.some((d) => d.id === item.draftId);
  }

  async confirmSent(id: string): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (item?.status !== "open" || !item.sourceResolved) return;
    await this.engine.pending.confirm(id).catch(() => null);
    await this.readPending();
  }

  async confirmAssumed(id: string): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (item?.status !== "assumed" || item.answer === undefined) return;
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    const kept: PendingAnswer = item.suggested.some((s) => s.label === item.answer) ? { kind: "choice", label: item.answer } : { kind: "text", text: item.answer };
    await this.engine.pending.answer(id, kept);
    await this.readPending();
  }

  /** Closes an open item unanswered. Never an approval: a send is decided only by Approve or Discard. */
  async dismissPending(id: string): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (!item || item.status !== "open" || item.kind === "approval") return;
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return;
    await this.engine.pending.dismiss(id);
    await this.readPending();
  }

  private seePending(): void {
    const newest = newestSeq(this.state.pending);
    if (newest <= this.state.pendingMarker.seen) return;
    this.set({ pendingMarker: { ...this.state.pendingMarker, seen: newest } });
    void this.engine.pending.seen(newest).catch(() => {});
  }

  async markPendingSeen(): Promise<void> {
    this.seePending();
    await this.readPending();
  }

  async setPendingMuted(muted: boolean): Promise<void> {
    this.set({ pendingMarker: { ...this.state.pendingMarker, muted } });
    await this.engine.pending.mute(muted);
  }

  async setPendingEnabled(enabled: boolean): Promise<void> {
    await this.updateServiceSettings({ pendingOn: enabled });
  }

  // ---- pairing this device -------------------------------------------------------------------

  /**
   * Whether this device is paired, failing closed: synchronous once the pairing has been read,
   * else after the first read. Every send, decision and answer checks it first.
   */
  private pairedNow(): boolean | Promise<boolean> {
    if (this.state.pairing !== null) return isConfirmed(this.state.pairing);
    return this.gateRead.then(() => isConfirmed(this.state.pairing));
  }

  private setPairing(pairing: Pairing): void {
    const was = this.state.pairing;
    this.set({ pairing });
    // Who is in the gate role, and which requests this device may see, follow the pairing.
    if (was?.state !== pairing.state || pairingDevice(was) !== pairingDevice(pairing)) void this.readPending();
  }

  private paired(reply: GatePaired): Pairing {
    return { state: "paired", device: reply.device, trust: reply.trust, ...(reply.pin ? { pin: reply.pin } : {}) };
  }

  /**
   * Connects as the app role (`hello`) and reads the paired devices; a slow older read never
   * overwrites a newer one. Without a working credential it asks to pair once, at first connect;
   * after an update (`app_changed`) it re-pairs. A credential revoked since (`rlxd gate unpair`)
   * waits for the person to ask again.
   */
  private async readGate(): Promise<void> {
    const read = ++this.gateReadsIssued;
    let hello: GatePaired | GateRefusal | null;
    let devices: PairedDevice[];
    try {
      [hello, devices] = await Promise.all([this.engine.gate.hello(), this.engine.gate.devices()]);
    } catch (error: unknown) {
      // The pairing stays as last read (null: unconfirmed): nothing sends on a guess. While it
      // has never been read, the window says it is checking, and the core tries again.
      console.error("gate hello failed", error);
      if (this.state.pairing === null && !this.disposed && this.gateRetry === null) {
        this.gateRetry = setTimeout(() => {
          this.gateRetry = null;
          void this.readGate();
        }, GATE_RETRY_MS);
      }
      return;
    }
    if (this.disposed || read < this.gateReadsApplied) return;
    this.gateReadsApplied = read;
    this.set({ devices });
    const now = this.state.pairing;
    if (hello === null) {
      if (now === null) {
        this.setPairing({ state: "not_paired" });
        void this.askToPair();
      } else if (now.state === "paired") this.setPairing({ state: "not_paired", reason: "unpaired" });
      return;
    }
    if (!("error" in hello)) this.setPairing(this.paired(hello));
    else if (now?.state !== "pending" && now?.state !== "app_changed") this.refused(hello);
  }

  /** A gate refusal, as this device's pairing: re-pair after an update, the signature message, or why it isn't paired. */
  private refused(refusal: GateRefusal): void {
    const reason = refusal.error === "not_gate" ? refusal.detail?.reason : undefined;
    if (refusal.error === "not_gate" && refusal.detail?.reason === "app_changed") {
      const { device, pinned, now } = refusal.detail;
      this.setPairing({ state: "app_changed", device, pinned, now });
      void this.askToPair();
      return;
    }
    if (reason === "signature_required") this.setPairing({ state: "signature_required" });
    else if (reason === "denied" || reason === "expired" || reason === "too_many_tries" || reason === "not_the_requester") this.setPairing({ state: "not_paired", reason });
    // Anything else (self_confirm, wrong_code, a request rlxd lost, no reason at all) still fails
    // closed, said neutrally: nothing was paired. Never "denied": nobody denied it.
    else this.setPairing({ state: "not_paired", reason: "refused" });
  }

  async askToPair(): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    let reply: Awaited<ReturnType<Engine["gate"]["pair"]>> | null;
    try {
      // `gate.pair` only asks. A paired device or the host's CLI confirms it; nothing here does.
      reply = await this.engine.gate.pair().catch((error: unknown) => {
        console.error("gate.pair failed", error);
        return null;
      });
    } finally {
      this.asking = false;
    }
    if (!reply || this.disposed) return;
    if ("error" in reply) this.refused(reply);
    else if (reply.status === "paired") this.setPairing(this.paired(reply));
    else {
      this.setPairing({ state: "pending", request: reply });
      void this.waitOn(reply.requestId);
    }
  }

  /** `gate.pair_wait` on this connection: the request's outcome becomes this device's pairing. */
  private async waitOn(requestId: string): Promise<void> {
    this.waitingOn = requestId;
    const result = await this.engine.gate.pairWait(requestId).catch((error: unknown) => {
      console.error("gate.pair_wait failed", error);
      return null;
    });
    // A newer request replaced this one: its answer is moot.
    if (this.disposed || this.waitingOn !== requestId || !result) return;
    this.waitingOn = null;
    if ("error" in result) this.refused(result);
    else this.setPairing(this.paired(result));
    await this.readGate();
  }

  async unpairDevice(name: string): Promise<boolean> {
    const paired = this.pairedNow();
    if (paired !== true && !(await paired)) return false;
    const self = name === pairingDevice(this.state.pairing);
    const before = this.state.pairing;
    // Unpairing itself: it stops being the gate at once, and waits for the person to ask again.
    if (self) this.setPairing({ state: "not_paired", reason: "unpaired" });
    const result = await this.engine.gate.unpair(name).catch(() => null);
    const ok = result !== null && "ok" in result;
    if (self && !ok && before) this.setPairing(before);
    await Promise.all([this.readGate(), this.readPending()]);
    return ok;
  }
}
