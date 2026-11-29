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
 * decisions, whichever surface made them.
 */
import { BRIEFING_SCHEMA, isAgentRun, type Briefing } from "../../engine/runs.ts";
import {
  AUTO_ACCOUNT,
  type Engine,
  type HostSettings,
  type RunEvent,
  type RunId,
  type RunStatus,
  type RunSummary,
  type Seq,
  type Unsubscribe,
} from "../../engine/types.ts";
import { MANAGER_ID, START_OF_DAY_ID, avatarFor, jobIdFor, nextWake, scheduleLabel, seedAgents, wakeLabel, type Agent } from "../../state/agents.ts";
import { signOffText, type ActivityItem, type Card, type Draft, type Message, type Proposal, type SendMode, type Settings, type WidgetInstance } from "../../state/model.ts";
import type { ConnectorId } from "../connectors.ts";
import { pickDevice, type DeviceStore } from "../device.ts";
import { HOLD_MS, sendCheck, type SendResult } from "../gate.ts";
import { DEFAULT_APP_SETTINGS, MemoryHostStore, pickHost, type HostStore } from "../host.ts";
import { newRunId, nextId } from "../ids.ts";
import {
  APPROVE_CHOICE,
  DEFAULT_PENDING_MARKER,
  DISCARD_CHOICE,
  newestSeq,
  type NewPendingItem,
  type PendingAnswer,
  type PendingDraft,
  type PendingItem,
} from "../pending.ts";
import type { Core, CoreSnapshot, NewDraft, PriorityCard, SettingsPatch, Surface, WidgetData } from "../types.ts";
import { dataJob, linkedAgent, refreshOutcome, type DataJob } from "../widgets.ts";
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

/** A widget's data job while anyone watches it. */
interface WidgetJob {
  widget: WidgetInstance;
  watchers: number;
  /** The job's spec as last started, to restart it when settings change it. */
  key: string;
  timer?: ReturnType<typeof setInterval>;
  /** Stops the refresh in flight, cancelling its run if it hasn't finished. */
  stop: () => void;
}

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
  /** What became of each draft the gate decided (and who sent it), so its item closes even if it arrives late. */
  private readonly decided = new Map<string, { outcome: "sent"; by: ActivityItem["approvedBy"] } | { outcome: "discarded" }>();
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
  /** The host blob's migration marker, kept on every save. */
  private readonly migratedFrom?: string;

  constructor(options: FakeCoreOptions) {
    this.engine = options.engine;
    this.device = options.device;
    this.host = options.host ?? new MemoryHostStore();
    this.now = options.now ?? Date.now;
    const stored = this.host.load();
    this.migratedFrom = stored?.migratedFrom;
    const now = this.now();
    const agents = options.agents ?? (stored?.agents.length ? stored.agents : seedAgents(now));
    const hostSettings = { ...DEFAULT_APP_SETTINGS, ...stored?.settings, ...pickHost(options.settings ?? {}) };
    const widgets = hostSettings.widgets.map((w) => (w.agentId ? w : { ...w, agentId: linkedAgent(w, agents) }));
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
      service: null,
    };
    this.saveHost();
    this.offs.push(this.device.subscribe((device) => this.set({ settings: { ...this.state.settings, ...device } })));
    this.offs.push(this.engine.onRunsChanged(() => this.readRuns()));
    this.offs.push(this.engine.onHostSettingsChanged((service) => this.setService(service)));
    this.offs.push(this.engine.pending.onChanged(() => void this.readPending()));
    this.readRuns();
    void this.readPending();
    // The drafts the gate already holds wait on the owner too.
    for (const draft of this.state.drafts) void this.raiseApproval(draft);
    this.engine
      .hostSettings()
      .then((service) => this.setService(service))
      .catch((error: unknown) => console.error("hostSettings() failed", error));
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
    const data = { settings: pickHost(this.state.settings), agents: this.state.agents };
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
    for (const job of this.jobs.values()) this.stopJob(job);
    this.holds.clear();
    this.jobs.clear();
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

  async updateServiceSettings(patch: Partial<HostSettings>): Promise<void> {
    this.setService(await this.engine.updateHostSettings(patch));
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
    const linked = widget.agentId ?? linkedAgent(widget, this.state.agents);
    this.setWidgets([...this.state.settings.widgets, linked ? { ...widget, agentId: linked } : widget]);
  }

  async removeWidget(id: string): Promise<void> {
    this.setWidgets(this.state.settings.widgets.filter((w) => w.id !== id));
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
   * One refresh: one engine run whose finished output is the data. A failed or empty refresh
   * keeps the last good data and reports `error`. `announce` shows "refreshing" (first load and
   * Refresh now); interval refreshes stay quiet.
   */
  private refresh(job: WidgetJob, announce: boolean): void {
    const spec = this.jobFor(job.widget);
    if (!spec) return;
    job.stop();
    const widgetId = job.widget.id;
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
    if (announce || !this.state.widgetData[widgetId]) this.setWidgetData(widgetId, { status: "refreshing" });
    const connectors = spec.mount.kind === "connectors" ? spec.mount.connectors : [];
    this.engine
      .run({ id, kind: spec.kind, prompt: spec.prompt, mount: spec.mount, needsConnectors: connectors, persist: false, agentId: spec.agentId, account: spec.account })
      .then(() => {
        if (!active) return;
        off = this.follow(id, ({ event }) => {
          if (event.type !== "finished") return;
          finished = true;
          if (!active) return;
          if (event.status === "done" && event.output !== undefined && event.output !== null) {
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

  // ---- agents --------------------------------------------------------------------------------

  private updateAgent(id: string, patch: Partial<Agent>): void {
    this.set({ agents: this.state.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  }

  async wake(agentId: string): Promise<void> {
    const agent = this.state.agents.find((a) => a.id === agentId);
    if (!agent || this.state.runningAgents.includes(agent.id)) return;
    await this.engine.run({
      id: newRunId(),
      kind: "task",
      prompt: `${agent.name}\n${agent.purpose}`,
      jobId: agent.jobId,
      agentId: agent.id,
      loud: agent.mode === "loud",
      account: agent.account ?? AUTO_ACCOUNT,
      outputSchema: agent.role === "briefing" ? BRIEFING_SCHEMA : undefined,
      mount: { kind: "connectors", connectors: agent.connectors },
      needsConnectors: [],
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
    if (agent.mode === "loud" && !late) this.notify(agent.id, agent.name, outcome);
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
    if (agent.mode === "loud" && !late) this.notify(channel, agent.name, `${b.doNow.length} to do now. First: ${b.doNow[0]?.text ?? ""}`);
    const outcome = `Posted the briefing: ${b.doNow.length} now, ${b.today.length} today, ${b.waiting.length} waiting on you`;
    this.updateAgent(agent.id, { lastRun: { at, outcome, modelTurn: true, runId } });
  }

  private notify(channel: string, title: string, body: string): void {
    this.set({ notices: [...this.state.notices, { id: nextId("n"), channel, title, body }].slice(-3) });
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
    // An agent's channel: a chat turn with that agent; its reply streams in.
    const replyId = this.post(channel, "agent", { text: "", streaming: true });
    try {
      const run = await this.engine.run({ id: newRunId(), kind: "task", prompt: body, agentId: channel, mount: { kind: "no_tools" }, needsConnectors: [], persist: true });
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
    void this.raiseApproval(created);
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

  private removeDraft(id: string): void {
    if (!this.state.drafts.some((d) => d.id === id)) return;
    this.clearHold(id);
    this.decided.set(id, { outcome: "discarded" });
    this.setDrafts(this.state.drafts.filter((d) => d.id !== id));
    void this.closeApproval(id);
  }

  async discardDraft(id: string): Promise<void> {
    this.removeDraft(id);
    await this.readPending();
  }

  async approveDraft(id: string): Promise<void> {
    this.patchDraft(id, { status: "approved" });
  }

  async approveAndSend(id: string): Promise<void> {
    this.deliver(id, "owner");
    await this.readPending();
  }

  async send(id: string): Promise<SendResult> {
    const draft = this.state.drafts.find((d) => d.id === id);
    if (!draft || draft.status === "held") return "refused";
    const { mode, covered } = sendCheck(draft, this.state.settings, this.state.approvals);
    if (draft.status === "approved") {
      this.deliver(id, "owner");
      return "sent";
    }
    if (mode === "auto") {
      this.patchDraft(id, { status: "held" });
      this.holds.set(
        id,
        setTimeout(() => {
          this.holds.delete(id);
          this.deliver(id, "auto");
        }, HOLD_MS),
      );
      return "held";
    }
    if (mode === "preapproved" && covered) {
      this.deliver(id, "standing approval");
      return "sent";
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

  /** What a send adds to the activity log, with the sign-off. */
  private activityFor(id: string, content: Omit<PendingDraft, "tool" | "args">, approvedBy: ActivityItem["approvedBy"]): ActivityItem {
    const { agentName, ownerName } = this.state.settings;
    return {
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

  /** Sends a draft: it leaves the queue and enters the activity log with the sign-off. */
  private deliver(id: string, approvedBy: ActivityItem["approvedBy"]): void {
    const draft = this.state.drafts.find((d) => d.id === id);
    if (!draft) return;
    this.clearHold(id);
    this.decided.set(id, { outcome: "sent", by: approvedBy });
    this.setDrafts(
      this.state.drafts.filter((d) => d.id !== id),
      { activity: [this.activityFor(draft.id, draft, approvedBy), ...this.state.activity] },
    );
    void this.closeApproval(id);
  }

  async revokeApproval(id: string): Promise<void> {
    this.set({ approvals: this.state.approvals.map((a) => (a.id === id ? { ...a, status: "revoked" } : a)) });
  }

  // ---- Pending on you ------------------------------------------------------------------------

  /** Reads the host's list and the marker; a slow older read never overwrites a newer one. */
  private async readPending(): Promise<void> {
    const read = ++this.pendingReadsIssued;
    try {
      const [items, seen] = await Promise.all([this.engine.pending.list(), this.engine.pending.seen()]);
      if (this.disposed || read < this.pendingReadsApplied) return;
      this.pendingReadsApplied = read;
      this.applyPending(items, seen);
    } catch (error: unknown) {
      console.error("pending.list() failed", error);
    }
  }

  private applyPending(items: PendingItem[], seen: number): void {
    // While the section is on screen here, what arrives counts as seen, on every device.
    const newest = newestSeq(items);
    const open = this.viewing?.kind === "pending";
    // The marker only moves forward, so a read that left before the latest move can't pull it back.
    const known = Math.max(seen, this.state.pendingMarker.seen);
    this.set({ pending: items, pendingMarker: { ...this.state.pendingMarker, seen: open ? Math.max(known, newest) : known } });
    if (open && newest > seen) void this.engine.pending.seen(newest).catch(() => {});
    this.followGateDecisions(items);
  }

  /**
   * The gate is an approval's asker: a decision made on any surface (here, the TUI, the Claude
   * Code panel) sends or discards the draft; a draft decided here closes its item.
   */
  private followGateDecisions(items: PendingItem[]): void {
    for (const item of items) {
      if (item.kind !== "approval" || !item.draftId) continue;
      const draftId = item.draftId;
      const outcome = this.decided.get(draftId);
      if (item.status === "open") {
        // Decided here before its item arrived.
        if (outcome) void this.closeApproval(draftId);
        continue;
      }
      if (outcome || !this.state.drafts.some((d) => d.id === draftId)) continue;
      if (item.status === "answered" && item.answer === APPROVE_CHOICE) this.deliver(draftId, "owner");
      else if (item.status === "answered" || item.status === "dismissed") this.removeDraft(draftId);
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

  private async raiseApproval(draft: Draft): Promise<void> {
    await this.engine.pending.add(this.approvalFor(draft)).catch((error: unknown) => console.error("pending.add() failed", error));
  }

  /**
   * Closes a decided draft's item. The owner's decision is its answer; a send the owner didn't
   * make (Auto's hold, a standing approval) withdraws it, saying how it went.
   */
  private async closeApproval(draftId: string): Promise<void> {
    const item = this.state.pending.find((i) => i.draftId === draftId && i.status === "open");
    const decision = this.decided.get(draftId);
    if (!item || !decision) return;
    if (decision.outcome === "sent" && decision.by !== "owner") {
      const how = decision.by === "auto" ? "Sent by Auto after its 10-second hold" : "Sent under your standing approval";
      await this.engine.pending.dismiss(item.id, how).catch(() => null);
      return;
    }
    const label = decision.outcome === "sent" ? APPROVE_CHOICE : DISCARD_CHOICE;
    await this.engine.pending.answer(item.id, { kind: "choice", label }).catch(() => null);
  }

  async answerPending(id: string, answer: PendingAnswer): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (!item) return;
    if (item.kind === "approval" && item.status === "open" && answer.kind === "choice") {
      // The gate's decisions. Any other choice decides nothing.
      if (answer.label === APPROVE_CHOICE) this.approve(item);
      else if (answer.label === DISCARD_CHOICE) this.discard(item);
      await this.readPending();
      return;
    }
    // Everything else goes to the list, which delivers it to the asker (free text on an
    // approval is a note there, and sends nothing).
    await this.engine.pending.answer(id, answer);
    await this.readPending();
  }

  private approve(item: PendingItem): void {
    if (item.draftId) {
      this.deliver(item.draftId, "owner");
      return;
    }
    // A write rlxd denied while the app was away: the gate is back, and the owner said send.
    if (!item.draft) return;
    this.set({ activity: [this.activityFor(item.id, item.draft, "owner"), ...this.state.activity] });
    void this.engine.pending.answer(item.id, { kind: "choice", label: APPROVE_CHOICE }).catch(() => null);
  }

  private discard(item: PendingItem): void {
    if (item.draftId && this.state.drafts.some((d) => d.id === item.draftId)) {
      this.removeDraft(item.draftId);
      return;
    }
    void this.engine.pending.answer(item.id, { kind: "choice", label: DISCARD_CHOICE }).catch(() => null);
  }

  async confirmAssumed(id: string): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (item?.status !== "assumed" || item.answer === undefined) return;
    const kept: PendingAnswer = item.suggested.some((s) => s.label === item.answer) ? { kind: "choice", label: item.answer } : { kind: "text", text: item.answer };
    await this.engine.pending.answer(id, kept);
    await this.readPending();
  }

  async dismissPending(id: string): Promise<void> {
    const item = this.state.pending.find((i) => i.id === id);
    if (!item || item.status !== "open") return;
    if (item.kind === "approval") this.discard(item);
    else await this.engine.pending.dismiss(id);
    await this.readPending();
  }

  private seePending(): void {
    const newest = newestSeq(this.state.pending);
    if (newest > this.state.pendingMarker.seen) this.set({ pendingMarker: { ...this.state.pendingMarker, seen: newest } });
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
}
