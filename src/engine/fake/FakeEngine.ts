/**
 * FakeEngine: the Engine interface on scripted, mock data. It drives the UI shell and its tests
 * until RlxEngine (rlx 0.11.0's rlxd) exists. Nothing here touches the network, Claude Code,
 * rlx or a connector.
 */
import { GMAIL as GMAIL_ID, GOOGLE_CALENDAR, GOOGLE_DRIVE, LINEAR, SLACK, connectorLabel, type ConnectorId } from "../../core/connectors.ts";
import type { AccountScenario, ClaudeMock, DemoControls, InstallKind, PairingDecider, PairingOutcome, PairingScenario, PreviewOutside, RoutingWriter } from "../demo.ts";
import type {
  BoardTask,
  ClaudeAccount,
  Connector,
  ConnectorSignInStep,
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
  HostSettings,
  PairedDevice,
  Seq,
  SignInStep,
  Unsubscribe,
} from "../types.ts";
import {
  BOARD,
  CHAT_REPLIES,
  CONNECTORS,
  FLEET,
  GMAIL,
  LINEAR_FEED,
  MOCK_ACCOUNT,
  PANE_LINES,
  SLACK_DIGEST,
  TASK_SCRIPTS,
  BRIEFING,
  mockAccounts,
  signedInIdentity,
} from "./data.ts";
import { offersHtml, wantsBriefing } from "../runs.ts";
import type { PendingCall, PendingDevice, PendingItem } from "../../core/pending.ts";
import { FakeGate, INSTALL_TRUST, binaryPin } from "./gate.ts";
import { FakePending, OTHER_DEVICE, THIS_DEVICE, seedPending, type ELSEWHERE } from "./pending.ts";
import { FakeRouting, ROUTING_ACTORS } from "./routing.ts";
import { FakePolicy } from "./policy.ts";
import type { ConnectorPreferences } from "../../core/accounts.ts";
import { accountRef, sendAccount } from "../../core/routing.ts";
import { withMemory } from "../../core/claudeMemory.ts";
import type { PolicySet, RoutingSet, SettingsActor } from "../types.ts";
import { PIPELINE_NOTES, exampleFor, htmlFor, pinnedResult } from "./widgetData.ts";

export type { AccountScenario, ClaudeMock } from "../demo.ts";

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
  /** Seed the task list with one run in each state, and "Pending on you" with every source and status. */
  seed?: boolean;
  /** "Pending on you"'s items, instead of the seed's. */
  pending?: PendingItem[];
  /** This app's paired gate device (its connection's `answered_device`); a placeholder name by default. */
  gateDevice?: PendingDevice;
  /** The host's routing preferences to start with (`routing.connectors`), as this app set them. */
  routing?: ConnectorPreferences;
  /** The host's paired app devices, by name; by default this one and one other ("Desk PC"). */
  paired?: string[];
  /** The host's paired app devices with their trust, instead of `paired`. */
  devices?: PairedDevice[];
  /** This device's pairing to start in (the preview's browser checks); paired by default. */
  pairing?: PairingScenario;
  /** How this app was installed; a user-writable install (the weaker pin) by default. */
  install?: InstallKind;
  now?: () => number;
  /** The host's service settings to start from (tests; the preview's browser checks). */
  hostSettings?: Partial<HostSettings>;
  /**
   * The current space's id this host reports (`Engine.space()`); `FAKE_SPACE` by default. Pass
   * `null` to model rlxd not having named the space yet, so the per-space switch stays disabled.
   */
  space?: string | null;
}

/**
 * The fake current-space id. The app has no explicit space view yet, so one "This space" section
 * stands for the host's rlx home / project this window shows; FakeEngine serves one host, so one
 * path-like id is enough. The real `RlxEngine` reports the actual space path from rlxd (handoff
 * §2.5 / the settings space key). A placeholder path: no real name. // align to rlxd #68 / handoff 2.5
 */
export const FAKE_SPACE = "/Users/demo/project";

const MAX_RUNNING_TASKS = 2;

/** The next 17:00 after `now`: when the limited scenario's account resets. */
export function nextFivePm(now: number): number {
  const at = new Date(now);
  at.setHours(17, 0, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** rlx's defaults: the service starts at login, and its tray icon is the colour '\'. */
export const DEFAULT_HOST_SETTINGS: HostSettings = {
  startAtLogin: true,
  serviceTrayIcon: "color",
  pendingOn: true,
  pendingMuted: false,
  // Custom HTML widgets are an opt-in: never on by default.
  customHtml: { on: false, acceptedResiduals: [] },
};

const DAY_MS = 24 * 3_600_000;

export class FakeEngine implements Engine, DeveloperEngine, DemoControls, PreviewOutside {
  private readonly records = new Map<RunId, RunRecord>();
  private readonly changeListeners = new Set<() => void>();
  private claude: ClaudeMock = "signed-in";
  private readonly stepMs: number;
  private readonly now: () => number;
  private counter = 0;
  /** New Slack messages the next fetch finds; the first fetch finds 3. */
  private slackNew = 3;
  /** "New data arrives" demos so far: declarative widgets' pinned reads change with each. */
  private widgetRound = 0;
  private readonly links: string[] = [];
  /** Host settings, per host; this mock serves one host. */
  private readonly hosts = new Map<string, HostSettings>([["local", { ...DEFAULT_HOST_SETTINGS }]]);
  private readonly host = "local";
  private readonly hostListeners = new Set<(settings: HostSettings) => void>();
  /** The current space's id this host reports (`FAKE_SPACE`, or null when a test models it unknown). */
  private readonly spaceId: string | null;
  /** The host's "Pending on you" list (rlxd's `pending.*`). */
  readonly pending: FakePending;
  /** rlxd's per-device gate: this device's pairing and the host's paired devices (`gate.*`). */
  readonly gate: FakeGate;
  /** The host's routing preferences (`routing.*`), with who changed each. */
  readonly routing: FakeRouting;
  /** The host's protected policy keys (`policy.claude_memory`): gate-only, with who changed each. */
  readonly policy: FakePolicy;
  private scenario: AccountScenario = "measured";
  /** Every Claude account rlx has, with its connectors: the brief's measured map at first. */
  private claudeAccounts: ClaudeAccount[];
  private readonly accountListeners = new Set<() => void>();

  constructor(options: FakeEngineOptions = {}) {
    this.stepMs = options.stepMs ?? 1400;
    this.now = options.now ?? Date.now;
    const seed = options.seed ?? true;
    const me = options.gateDevice?.name ?? THIS_DEVICE.name ?? "";
    const other = OTHER_DEVICE.name ?? "";
    const trust = INSTALL_TRUST[options.install ?? "user"];
    const devices: PairedDevice[] =
      options.devices ??
      (options.paired ?? [me, other]).map((device): PairedDevice =>
        // The preview's own build is unsigned: pinned to its binary in a user-writable install.
        // Desk PC runs a signed one.
        device === other ? { device, trust: "signed", route: "ssh" } : { device, trust, route: "local", ...(trust === "unsigned_user" ? { pin: binaryPin(1) } : {}) },
      );
    // This app's connection, as rlxd names it on its settings changes. // align to rlxd #716
    const self: SettingsActor = { by_role: "app", by_client: "rlx.app", by_device: me };
    this.routing = new FakeRouting({ now: () => this.now(), me: self });
    if (options.routing) this.routing.setFrom(self, "routing.connectors", options.routing);
    this.pending = new FakePending(
      {
        now: () => this.now(),
        device: options.gateDevice ?? THIS_DEVICE,
        paired: () => this.gate.names(),
        pairingDecided: (item, approved) => this.gate.decided(item, approved),
        // Another device's card names the account from the same host's accounts and routing.
        nameAccount: (draft) => {
          const named = sendAccount(this.claudeAccounts, draft.connector, this.routing.current("routing.connectors") as ConnectorPreferences, this.now(), draft.account);
          return named ? accountRef(named) : null;
        },
        resumeRun: (run, reply) => this.resume(run, reply),
        setMuted: async (muted) => {
          await this.updateHostSettings({ pendingMuted: muted });
        },
      },
      options.pending ?? (seed ? seedPending(this.now()) : []),
    );
    this.gate = new FakeGate({
      now: () => this.now(),
      pending: this.pending,
      device: me,
      other: OTHER_DEVICE,
      devices,
      scenario: options.pairing,
      install: options.install,
    });
    // `policy.claude_memory` is gate-only: a write is allowed only from a paired app device, whose
    // vouched by_device is one of the host's paired devices now. Every other surface gets not_gate.
    this.policy = new FakePolicy({
      now: () => this.now(),
      me: self,
      isGate: (by) => by.by_role === "app" && by.by_device !== undefined && this.gate.names().includes(by.by_device),
    });
    if (options.hostSettings) this.hosts.set(this.host, { ...DEFAULT_HOST_SETTINGS, ...options.hostSettings });
    // Default to the fake space; `null` is an explicit choice (space not yet named), so don't ?? it away.
    this.spaceId = options.space === undefined ? FAKE_SPACE : options.space;
    const now = this.now();
    // Checked a little while ago, as a stored map would be.
    this.claudeAccounts = mockAccounts("measured", now - 12 * 60_000, nextFivePm(now));
    if (seed) this.seed();
  }

  // ---- DemoControls ----------------------------------------------------------------------

  /** Switches the mock Claude Code state shown during onboarding. */
  setClaudeState(state: ClaudeMock): void {
    this.claude = state;
  }

  /** Makes the next Slack fetch find `count` new messages, so it takes a model turn. */
  simulateNewSlack(count = 3): void {
    this.slackNew = count;
  }

  claudeState(): ClaudeMock {
    return this.claude;
  }

  /** Makes every declarative widget's next read find new data. */
  simulateNewWidgetData(): void {
    this.widgetRound += 1;
  }

  addPendingItem(): void {
    void this.pending.addDemoItem();
  }

  advancePendingClock(ms = DAY_MS): void {
    this.pending.advance(ms);
  }

  assumeDue(): number {
    return this.pending.assumeDue();
  }

  openPendingElsewhere(): void {
    this.pending.openElsewhere();
  }

  decideApprovalElsewhere(from: keyof typeof ELSEWHERE, decision: "approve" | "discard", agoMs?: number): Promise<PendingCall | null> {
    return this.pending.decideElsewhere(from, decision, agoMs);
  }

  pairingScenario(): PairingScenario {
    return this.gate.scenario();
  }

  setPairingScenario(scenario: PairingScenario): void {
    this.gate.setScenario(scenario);
  }

  installKind(): InstallKind {
    return this.gate.installKind();
  }

  reinstall(kind: InstallKind): void {
    this.gate.reinstall(kind);
  }

  requestPairingElsewhere(options?: { sameCode?: boolean }): void {
    this.gate.requestElsewhere(options);
  }

  // The window's demo menu acts on another device's request only, never this app's own.
  decidePairing(from: PairingDecider, decision: "approve" | "deny"): Promise<PairingOutcome | null> {
    return this.gate.decide(from, decision, "other");
  }

  enterPairingCode(code: string): PairingOutcome | null {
    return this.gate.enterCode(code, "other");
  }

  expirePairing(): boolean {
    return this.gate.expire("other");
  }

  // ---- PreviewOutside: the outside world, on this app's own request ------------------------------

  decideOwnPairing(from: PairingDecider, decision: "approve" | "deny"): Promise<PairingOutcome | null> {
    return this.gate.decide(from, decision, "own");
  }

  enterOwnPairingCode(code: string): PairingOutcome | null {
    return this.gate.enterCode(code, "own");
  }

  expireOwnPairing(): boolean {
    return this.gate.expire("own");
  }

  changeRoutingElsewhere(who: RoutingWriter, connector: ConnectorId, account: string | null): RoutingSet {
    // The manager agent's `rlx accounts prefer`, the TUI, the CLI or another paired device: it
    // reads the key, changes one entry, and sets it. Routing never sends anything.
    const by: SettingsActor = who === "device" ? { by_role: "app", by_client: "rlx.app", by_device: OTHER_DEVICE.name ?? "" } : ROUTING_ACTORS[who];
    const { [connector]: _was, ...rest } = this.routing.current("routing.connectors");
    const found = account ? this.claudeAccounts.find((a) => a.id === account) : undefined;
    const identity = found?.connectors.find((c) => c.id === connector)?.identity;
    return this.routing.setFrom(by, "routing.connectors", account ? { ...rest, [connector]: identity ? { account, identity } : { account } } : rest);
  }

  changeSpaceElsewhere(who: RoutingWriter, space: string, account: string | null): RoutingSet {
    const by: SettingsActor = who === "device" ? { by_role: "app", by_client: "rlx.app", by_device: OTHER_DEVICE.name ?? "" } : ROUTING_ACTORS[who];
    const { [space]: _was, ...rest } = this.routing.current("routing.spaces");
    return this.routing.setFrom(by, "routing.spaces", account ? { ...rest, [space]: { account } } : rest);
  }

  /**
   * Another surface turns the current space's Claude Code memory on or off (`policy.claude_memory`).
   * `device` is another paired app device ("Desk PC"), the only outside surface that may: its change
   * shows in one quiet vouched-first line. The manager agent, the terminal and the CLI are not the
   * gate: their write gets `not_gate` and changes nothing. This key never sends anything.
   */
  changeMemoryElsewhere(who: RoutingWriter, on: boolean): PolicySet {
    const by: SettingsActor = who === "device" ? { by_role: "app", by_client: "rlx.app", by_device: OTHER_DEVICE.name ?? "" } : ROUTING_ACTORS[who];
    // Another surface writes the space this window shows; it only ever runs with a known space.
    return this.policy.setFrom(by, withMemory(this.policy.current(), this.spaceId ?? FAKE_SPACE, on));
  }

  accountScenario(): AccountScenario {
    return this.scenario;
  }

  setAccountScenario(scenario: AccountScenario): void {
    const now = this.now();
    this.scenario = scenario;
    this.claudeAccounts = mockAccounts(scenario, now, nextFivePm(now));
    this.accountsChanged();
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

  /** The stored map; with `refresh`, every account is checked again, which takes a moment. */
  accounts(options: { refresh?: boolean } = {}): Promise<ClaudeAccount[]> {
    if (!options.refresh) return Promise.resolve(structuredClone(this.claudeAccounts));
    return new Promise((resolve) => {
      setTimeout(() => {
        const now = this.now();
        this.claudeAccounts = this.claudeAccounts.map((a) => ({ ...a, checkedAt: now }));
        this.accountsChanged();
        resolve(structuredClone(this.claudeAccounts));
      }, this.stepMs / 2);
    });
  }

  /** A mock sign-in: a moment's wait, then the connector is connected on that account. */
  connectConnector(account: string, connector: string, onStep: (step: ConnectorSignInStep) => void): Promise<boolean> {
    const target = this.claudeAccounts.find((a) => a.id === account);
    if (!target?.connectors.some((c) => c.id === connector)) {
      onStep({ kind: "error", message: `${target?.name ?? account} doesn't list ${connectorLabel(connector)}` });
      return Promise.resolve(false);
    }
    onStep({ kind: "waiting" });
    return new Promise((resolve) => {
      setTimeout(() => {
        const now = this.now();
        const identity = signedInIdentity(connector);
        this.claudeAccounts = this.claudeAccounts.map((a) =>
          a.id !== account
            ? a
            : {
                ...a,
                checkedAt: now,
                // The account signs in to the workspace it remembers, else the mock's default.
                connectors: a.connectors.map((c) => (c.id === connector ? { ...c, status: "connected" as const, ...((c.identity ?? identity) ? { identity: c.identity ?? identity } : {}) } : c)),
              },
        );
        onStep({ kind: "connected" });
        this.accountsChanged();
        resolve(true);
      }, this.stepMs);
    });
  }

  onAccountsChanged(listener: () => void): Unsubscribe {
    this.accountListeners.add(listener);
    return () => this.accountListeners.delete(listener);
  }

  private accountsChanged(): void {
    for (const listener of this.accountListeners) listener();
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
      // An agent's run takes a moment, so its "running" state shows; the briefing a little longer.
      const delay = req.jobId === undefined ? 300 : wantsBriefing(req.outputSchema) ? 2 * this.stepMs : this.stepMs;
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
    // Answered in the run itself: its question leaves the list as answered (a no-op when the list delivered it).
    if (reply) this.pending.closeRun(run, reply);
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
    // A cancelled run's questions are moot: dismissed, never answered.
    this.pending.closeRun(run);
    this.emit(record, { type: "finished", status: "cancelled", reason: "cancelled" });
    this.schedule();
    this.changed();
    return Promise.resolve();
  }

  onRunsChanged(listener: () => void): Unsubscribe {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  gateDevices(): Promise<string[]> {
    return Promise.resolve(this.gate.names());
  }

  /** The current space's id this host shows (`FAKE_SPACE`), or null when a test models it unknown. */
  space(): Promise<string | null> {
    return Promise.resolve(this.spaceId);
  }

  hostSettings(): Promise<HostSettings> {
    return Promise.resolve({ ...(this.hosts.get(this.host) ?? DEFAULT_HOST_SETTINGS) });
  }

  updateHostSettings(patch: Partial<HostSettings>): Promise<HostSettings> {
    const next = { ...(this.hosts.get(this.host) ?? DEFAULT_HOST_SETTINGS), ...patch };
    this.hosts.set(this.host, next);
    for (const listener of this.hostListeners) listener({ ...next });
    return Promise.resolve({ ...next });
  }

  onHostSettingsChanged(listener: (settings: HostSettings) => void): Unsubscribe {
    this.hostListeners.add(listener);
    return () => this.hostListeners.delete(listener);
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
    // A run's question is one of rlxd's own sources for "Pending on you".
    if (event.type === "question") this.pending.addRunQuestion(record.req.id, seq.seq, event.text, record.title, record.req.agentId ?? "Your task");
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

  private mountedConnectors(record: RunRecord): [ConnectorId, "connected"][] {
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
    const connector = record.req.mount.kind === "connectors" ? (record.req.mount.connectors[0] ?? "") : "";
    let output: unknown = null;
    if (record.req.kind === "widget_author") {
      // The agent describes the widget; it offers HTML only where the request leaves room for it.
      // Its HTML, when it has one that draws this spec's own data.
      const spec = exampleFor(record.req.prompt);
      const html = offersHtml(record.req.outputSchema) ? htmlFor(spec) : undefined;
      output = html ? { spec, html } : { spec };
    } else if (record.req.call) {
      // A declarative widget's pinned read: the call's raw result, and no model turn.
      output = pinnedResult(record.req.call.tool, this.widgetRound);
    } else if (record.req.jobId !== undefined) {
      // An agent's job fired: the mock does what that agent does.
      const id = record.req.agentId ?? "";
      if (wantsBriefing(record.req.outputSchema)) {
        for (const line of ["Read Meetings, Gmail and Slack outcomes.", "Merged 2 duplicates.", "Re-prioritized 9 items."]) {
          this.emit(record, { type: "text", delta: line });
        }
        output = BRIEFING;
      } else if (id === "slack-agent" && this.slackNew > 0) {
        output = { outcome: `Claude reviewed ${this.slackNew} new`, modelTurn: true };
        this.slackNew = 0;
      } else {
        output = { outcome: "Fetched, nothing new, no Claude usage", modelTurn: false };
      }
    } else if (connector === SLACK) {
      // Each interval fetches with no model turn; Claude reviews only what's new.
      output = { ...SLACK_DIGEST, reviewed: this.slackNew };
      this.slackNew = 0;
    } else if (connector === GMAIL_ID) {
      output = GMAIL;
    } else if (connector === LINEAR) {
      output = LINEAR_FEED;
    } else if (record.req.kind === "parse_instruction") {
      output = parseInstruction(record.req.prompt);
    } else if (record.req.kind === "check") {
      output = { verdict: "match", reason: "The body matches the approval." };
    } else {
      const reply = CHAT_REPLIES[this.counter % CHAT_REPLIES.length] ?? "";
      this.counter += 1;
      for (const word of reply.split(" ")) this.emit(record, { type: "text", delta: `${word} ` });
      output = { reply };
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
      mount: { kind: "connectors", connectors: [SLACK, GMAIL_ID] },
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

/**
 * The mock of the manager's ParseInstruction run: it proposes an agent from what the owner typed.
 * Connectors are suggestions the owner edits; nothing is hard-wired.
 */
export function parseInstruction(text: string): {
  role?: "briefing";
  purpose: string;
  name: string;
  connectors: ConnectorId[];
  schedule: { kind: "weekdays" | "daily" | "interval"; at?: string; everyMin?: number };
  mode: "silent" | "loud";
  outputs: ("channel" | "widget" | "dashboard")[];
  reply: string;
} {
  const lower = text.toLowerCase();
  const time = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(lower);
  let at = "09:00";
  if (time) {
    let hour = Number(time[1]);
    if (time[3] === "pm" && hour < 12) hour += 12;
    at = `${String(hour).padStart(2, "0")}:${time[2] ?? "00"}`;
  }
  const weekdays = /weekday|every day of the week|mon(day)?.{0,4}fri/.test(lower);
  if (/start of (the )?day|briefing|morning/.test(lower)) {
    return {
      role: "briefing",
      purpose: "Gathers your agents' latest outcomes, removes duplicates, and re-prioritizes them into one briefing.",
      name: "Start of day",
      connectors: [GOOGLE_CALENDAR, GOOGLE_DRIVE, GMAIL_ID, SLACK],
      schedule: { kind: weekdays || !/daily|every day/.test(lower) ? "weekdays" : "daily", at },
      mode: "loud",
      outputs: ["channel", "dashboard"],
      reply: "Here's what I'd set up. Change anything, then confirm.",
    };
  }
  const connectors = [SLACK, GMAIL_ID, LINEAR, GOOGLE_CALENDAR].filter((c) => lower.includes(connectorLabel(c).toLowerCase().split(" ")[0] ?? ""));
  return {
    purpose: text.trim(),
    name: "New agent",
    connectors: connectors.length ? connectors : [SLACK],
    schedule: { kind: weekdays ? "weekdays" : "daily", at },
    mode: "silent",
    outputs: ["channel"],
    reply: "Here's a first version. Change anything, then confirm.",
  };
}
