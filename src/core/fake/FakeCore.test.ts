import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeEngine } from "../../engine/fake/FakeEngine.ts";
import { ELSEWHERE, OTHER_DEVICE, THIS_DEVICE, seedPending } from "../../engine/fake/pending.ts";
import { BRIEFING_SCHEMA } from "../../engine/runs.ts";
import { seedAgents, type Agent } from "../../state/agents.ts";
import { DEFAULT_WIDGETS, DEVICE_SETTING_KEYS, type Settings } from "../../state/model.ts";
import { GMAIL, LINEAR, SLACK } from "../connectors.ts";
import { DEVICE_STORAGE_KEY, DeviceStore, LEGACY_SETTINGS_KEY, migrateLegacySettings, type DeviceStorage } from "../device.ts";
import { HOLD_MS } from "../gate.ts";
import { MemoryHostStore, type HostStore } from "../host.ts";
import { APPROVE_CHOICE, DISCARD_CHOICE, decidedLine, pendingUnread, staleLine, type PendingDevice, type PendingItem } from "../pending.ts";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../widgetExamples.ts";
import { usesAccount } from "../widgets.ts";
import { FakeCore } from "./FakeCore.ts";
import { FAKE_HOST_STORAGE_KEY, LocalHostStore, openFakeHost } from "./hostStore.ts";

class MemoryStorage implements DeviceStorage {
  readonly items = new Map<string, string>();
  /** Writes throw, as a full or locked-down storage does: all of them, or to these keys. */
  failWrites = false;
  readonly failKeys = new Set<string>();
  /** Keys whose next write throws, once. */
  readonly failOnce = new Set<string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failOnce.delete(key) || this.failWrites || this.failKeys.has(key)) throw new Error("QuotaExceededError");
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const cores: FakeCore[] = [];
afterEach(() => {
  for (const core of cores.splice(0)) core.dispose();
  vi.useRealTimers();
});

interface MakeOptions {
  seedRuns?: boolean;
  engine?: FakeEngine;
  storage?: MemoryStorage;
  device?: DeviceStore;
  host?: HostStore;
  settings?: Partial<Settings>;
  agents?: Agent[];
  now?: () => number;
}

function make({ seedRuns = false, engine = new FakeEngine({ stepMs: 5, seed: seedRuns }), storage = new MemoryStorage(), device, host = new MemoryHostStore(), ...rest }: MakeOptions = {}) {
  const deviceStore = device ?? new DeviceStore(storage);
  const core = new FakeCore({ engine, device: deviceStore, host, ...rest });
  cores.push(core);
  return { engine, storage, device: deviceStore, host, core };
}

const byIdOf = (core: FakeCore, id: string) => core.snapshot().pending.find((i) => i.id === id);

const draftFor = (destination: string) => ({ origin: "widget" as const, connector: GMAIL, destination, body: "Hi", context: "" });

describe("FakeCore storage: the host's settings and this device's", () => {
  it("keeps only device-local settings in this device's storage, whatever else changes", async () => {
    const { core, storage, host } = make();
    await core.updateSettings({ mode: "light", agentName: "Atlas", onboarded: true });
    await core.setSendMode(SLACK, "preapproved");
    await core.updateSettings({ devMode: true, engineHome: "/tmp/rlx-sandbox-test" });
    await core.addWidget({ id: "w-extra", type: "clock" });
    await core.createDraft(draftFor("Lena"));
    await core.approveAndSend("d-seed-1");

    expect([...storage.items.keys()]).toEqual([DEVICE_STORAGE_KEY]);
    const stored = JSON.parse(storage.getItem(DEVICE_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual([...DEVICE_SETTING_KEYS].sort());
    expect(stored).toEqual({ onboarded: true, devMode: true, engineHome: "/tmp/rlx-sandbox-test", notifications: true });
    // The host has the rest.
    expect(host.load()?.settings).toMatchObject({ mode: "light", agentName: "Atlas", sendModes: { [SLACK]: "preapproved" } });
    expect(host.load()?.settings).not.toHaveProperty("devMode");
  });

  it("survives a relaunch: the host keeps settings, agents and widgets; the device keeps its own", async () => {
    const storage = new MemoryStorage();
    const host = new MemoryHostStore();
    const first = make({ storage, host });
    await first.core.updateSettings({ agentName: "Atlas", ownerName: "Ada Park", mode: "light", onboarded: true });
    await first.core.setSendMode(GMAIL, "preapproved");
    await first.core.addWidget({ id: "w-clock-2", type: "clock" });
    await first.core.sendMessage("manager", "Every weekday at 9 give me a start of day briefing");
    const proposal = first.core.snapshot().messages.find((m) => m.card?.type === "proposal");
    if (proposal?.card?.type !== "proposal") throw new Error("no proposal");
    await first.core.confirmProposal(proposal.id, proposal.card.proposal);
    first.core.dispose();

    const { core } = make({ storage, host });
    expect(core.snapshot().settings).toMatchObject({ agentName: "Atlas", ownerName: "Ada Park", mode: "light", onboarded: true, sendModes: { [GMAIL]: "preapproved" } });
    expect(core.snapshot().settings.widgets.map((w) => w.id)).toContain("w-clock-2");
    expect(core.snapshot().agents.map((a) => a.id)).toContain("start-of-day");
    expect(core.snapshot().activity[0]?.signOff).toBe("— Atlas, Ada Park's AI Agent");
  });

  it("persists the preview's fake host in the browser's storage, under its own key", async () => {
    const storage = new MemoryStorage();
    const { core } = make({ storage, host: new LocalHostStore(storage) });
    await core.updateSettings({ agentName: "Atlas" });
    expect(JSON.parse(storage.getItem(FAKE_HOST_STORAGE_KEY) ?? "{}")).toMatchObject({ settings: { agentName: "Atlas" }, agents: expect.any(Array) });
    expect(new LocalHostStore(storage).load()?.settings.agentName).toBe("Atlas");
  });

  /** What rc's shell stored: every setting, agents included, with connectors as people name them. */
  function rcSettings(): string {
    const rcAgent = (id: string, name: string, connectors: string[], patch: Record<string, unknown> = {}) => ({
      id,
      name,
      avatar: name[0],
      purpose: `${name} things`,
      connectors,
      schedule: { kind: "daily", at: "08:45" },
      mode: "silent",
      outputs: ["dashboard"],
      state: "asleep",
      ...patch,
    });
    return JSON.stringify({
      onboarded: true,
      devMode: true,
      engineHome: "~/.rlx-sandbox-2",
      agentName: "Kai",
      ownerName: "Ana Li",
      family: "rlx",
      mode: "light",
      sendModes: { "claude.ai Slack": "preapproved", "claude.ai Gmail": "draft", "claude.ai Linear": "draft" },
      widgets: [{ id: "w-slack", type: "slack" }, { id: "w-linear", type: "generic", connector: "claude.ai Linear" }],
      agents: [
        rcAgent("meetings-agent", "Meetings agent", ["Google Calendar", "Meet transcripts (Google Drive)"], { state: "paused" }),
        rcAgent("start-of-day", "Start of day", ["Google Calendar", "Meet transcripts (Google Drive)", "Gmail", "Slack"], {
          role: "briefing",
          schedule: { kind: "weekdays", at: "09:00" },
          mode: "loud",
          outputs: ["channel", "dashboard"],
        }),
        rcAgent("my-own", "My own", ["Slack"], { mode: "loud", outputs: ["channel"] }),
      ],
    });
  }

  /** One launch of the preview, in main.tsx's order: the device store, the host (migrating first), then the core. */
  function launch(storage: MemoryStorage, host: (device: DeviceStore) => HostStore = (device) => openFakeHost(storage, device)) {
    const device = new DeviceStore(storage);
    const core = new FakeCore({ engine: new FakeEngine({ stepMs: 5, seed: false }), device, host: host(device) });
    cores.push(core);
    return core;
  }

  it("migrates rc's settings once: device keys to the device, the rest to the host, then removes the old key", async () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    const host = new MemoryHostStore();
    const device = new DeviceStore(storage);
    expect(migrateLegacySettings(storage, device, host)).toBe(true);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(JSON.parse(storage.getItem(DEVICE_STORAGE_KEY) ?? "{}")).toEqual({ onboarded: true, devMode: true, engineHome: "~/.rlx-sandbox-2", notifications: true });
    expect(host.load()?.settings).not.toHaveProperty("devMode");

    const { core } = make({ storage, device, host });
    expect(core.snapshot().settings).toMatchObject({ onboarded: true, devMode: true, agentName: "Kai", ownerName: "Ana Li", mode: "light", sendModes: { [SLACK]: "preapproved" } });
    expect(core.snapshot().settings.widgets).toEqual([
      { id: "w-slack", type: "slack", agentId: undefined },
      { id: "w-linear", type: "generic", connector: "claude.ai Linear", agentId: undefined },
    ]);
    const [meetings, startOfDay] = core.snapshot().agents;
    expect(meetings).toMatchObject({ id: "meetings-agent", jobId: "job-meetings-agent", state: "paused", connectors: ["claude.ai Google Calendar", "claude.ai Google Drive"] });
    expect(startOfDay).toMatchObject({ id: "start-of-day", jobId: "job-start-of-day", role: "briefing", connectors: ["claude.ai Google Calendar", "claude.ai Google Drive", GMAIL, SLACK] });

    // Once: what changed since stays, and the old key is gone, so nothing migrates again.
    await core.updateSettings({ agentName: "New" });
    core.dispose();
    const again = new DeviceStore(storage);
    expect(migrateLegacySettings(storage, again, host)).toBe(false);
    expect(make({ storage, device: again, host }).core.snapshot().settings.agentName).toBe("New");
  });

  it("keeps rc's settings until the writes land: a failed write leaves the old key for the next launch", () => {
    const storage = new MemoryStorage();
    const legacy = rcSettings();
    storage.setItem(LEGACY_SETTINGS_KEY, legacy);
    storage.failWrites = true;
    expect(migrateLegacySettings(storage, new DeviceStore(storage), new LocalHostStore(storage))).toBe(false);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBe(legacy);

    storage.failWrites = false;
    const host = new LocalHostStore(storage);
    expect(migrateLegacySettings(storage, new DeviceStore(storage), host)).toBe(true);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(host.load()?.settings.agentName).toBe("Kai");
  });

  it("writes the host first: if the host's write fails, nothing else changes, and a healthy relaunch migrates fully", () => {
    const storage = new MemoryStorage();
    const legacy = rcSettings();
    storage.setItem(LEGACY_SETTINGS_KEY, legacy);
    storage.failKeys.add(FAKE_HOST_STORAGE_KEY);
    expect(migrateLegacySettings(storage, new DeviceStore(storage), new LocalHostStore(storage))).toBe(false);
    // The device wasn't written either, so the next launch still sees a device with nothing stored.
    expect(storage.getItem(DEVICE_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBe(legacy);

    storage.failKeys.clear();
    const device = new DeviceStore(storage);
    const host = new LocalHostStore(storage);
    expect(migrateLegacySettings(storage, device, host)).toBe(true);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    const { core } = make({ storage, device, host });
    expect(core.snapshot().settings).toMatchObject({ onboarded: true, devMode: true, agentName: "Kai", ownerName: "Ana Li", mode: "light" });
    expect(core.snapshot().agents.find((a) => a.id === "meetings-agent")?.state).toBe("paused");
  });

  it("in main.tsx's launch order, a host write that fails once never costs rc's data", () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    storage.failOnce.add(FAKE_HOST_STORAGE_KEY);

    // Launch 1: the migration's host write throws; this launch runs on rc's data, in memory.
    const first = launch(storage);
    expect(first.snapshot().settings).toMatchObject({ agentName: "Kai", ownerName: "Ana Li", mode: "light" });
    expect(storage.getItem(FAKE_HOST_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).not.toBeNull();
    first.dispose();

    // Launch 2, healthy: it migrates fully, and the old key goes.
    const second = launch(storage);
    expect(second.snapshot().settings).toMatchObject({ onboarded: true, devMode: true, agentName: "Kai", ownerName: "Ana Li", mode: "light" });
    expect(second.snapshot().agents.map((a) => a.id)).toContain("my-own");
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(JSON.parse(storage.getItem(FAKE_HOST_STORAGE_KEY) ?? "{}")).toMatchObject({ migratedFrom: LEGACY_SETTINGS_KEY, settings: { agentName: "Kai" } });

    // Launch 3: the owner's own changes stay.
    void second.updateSettings({ agentName: "Kai 2" });
    second.dispose();
    expect(launch(storage).snapshot().settings.agentName).toBe("Kai 2");
  });

  it("never takes defaults a core wrote before rc's data arrived for the owner's data", () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    storage.failOnce.add(FAKE_HOST_STORAGE_KEY);
    // A launch that migrates, fails, and then lets its core save defaults to the real host anyway.
    const first = launch(storage, (device) => {
      const host = new LocalHostStore(storage);
      migrateLegacySettings(storage, device, host);
      return host;
    });
    expect(JSON.parse(storage.getItem(FAKE_HOST_STORAGE_KEY) ?? "{}")).toMatchObject({ settings: { agentName: "Nova" } });
    first.dispose();

    const second = launch(storage);
    expect(second.snapshot().settings).toMatchObject({ agentName: "Kai", ownerName: "Ana Li" });
    expect(second.snapshot().agents.map((a) => a.id)).toEqual(["meetings-agent", "start-of-day", "my-own"]);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
  });

  it("finishes a migration an earlier build left half done: the device was written, the host wasn't", () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    storage.setItem(DEVICE_STORAGE_KEY, JSON.stringify({ onboarded: true, devMode: false, engineHome: "" }));
    const device = new DeviceStore(storage);
    const host = new LocalHostStore(storage);
    expect(migrateLegacySettings(storage, device, host)).toBe(true);
    expect(host.load()?.settings).toMatchObject({ agentName: "Kai", mode: "light" });
    // The device's own settings since then are kept, not overwritten by rc's.
    expect(device.get()).toEqual({ onboarded: true, devMode: false, engineHome: "", notifications: true });
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
  });

  it("shares one DeviceStore between cores: a device setting changed in one shows in the other", async () => {
    const device = new DeviceStore(new MemoryStorage());
    const a = make({ device });
    const b = make({ device });
    await a.core.updateSettings({ devMode: true });
    expect(b.core.snapshot().settings.devMode).toBe(true);
  });

  it("changes send modes only through setSendMode", async () => {
    const { core } = make();
    await core.updateSettings({ sendModes: { [SLACK]: "auto" } } as Partial<Settings>);
    expect(core.snapshot().settings.sendModes[SLACK]).toBe("draft");
    await expect(core.setSendMode(SLACK, "auto")).resolves.toBe(true);
    expect(core.snapshot().settings.sendModes[SLACK]).toBe("auto");
  });
});

describe("FakeCore send gate", () => {
  it("refuses an unapproved draft in Draft mode, and sends it as the owner once approved", async () => {
    const { core } = make();
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    expect(core.snapshot().drafts.map((d) => d.id)).toContain("d-seed-1");
    await core.approveDraft("d-seed-1");
    await expect(core.send("d-seed-1")).resolves.toBe("sent");
    expect(core.snapshot().activity[0]).toMatchObject({ id: "act-d-seed-1", approvedBy: "owner", signOff: "— Nova, Sam Rivera's AI Agent" });
  });

  it("sends under a covering standing approval on Pre-approved", async () => {
    const { core } = make({ settings: { sendModes: { [SLACK]: "preapproved" } } });
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green. Deploy?", context: "" });
    await expect(core.send(id)).resolves.toBe("sent");
    expect(core.snapshot().activity[0]).toMatchObject({ destination: "#dev", approvedBy: "standing approval" });
    const uncovered = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#random", body: "Hi", context: "" });
    await expect(core.send(uncovered)).resolves.toBe("refused");
  });

  it("holds an Auto send for 10 seconds, with Undo", async () => {
    vi.useFakeTimers();
    const { core } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    // The account it goes out on is named once the accounts are read: nothing sends before.
    await vi.advanceTimersByTimeAsync(50);
    await vi.waitFor(() => expect(core.snapshot().accounts.list).not.toBeNull());
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    expect(core.snapshot().drafts[0]?.status).toBe("held");
    await core.undoSend("d-seed-1");
    expect(core.snapshot().drafts[0]?.status).toBe("pending");
    vi.advanceTimersByTime(HOLD_MS);
    expect(core.snapshot().activity.some((a) => a.id === "act-d-seed-1")).toBe(false);
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    // After the hold, the gate claims the send at the host under its rule, then sends once the host confirms.
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(core.snapshot().activity[0]).toMatchObject({ id: "act-d-seed-1", approvedBy: "auto" }));
    expect(core.snapshot().drafts).toEqual([]);
  });
});

describe("FakeCore widget data jobs", () => {
  const slack = DEFAULT_WIDGETS.find((w) => w.type === "slack")!;

  it("runs a watched widget's refresh with its account and agent, and records the agent's outcome", async () => {
    const { core, engine } = make();
    const pinned = { ...slack, account: { kind: "pinned" as const, account: "slot-1" } };
    const off = core.watchWidget(pinned);
    const run = (await engine.runs()).find((r) => r.kind === "widget_refresh");
    expect(run).toMatchObject({ agentId: "slack-agent", account: { kind: "pinned", account: "slot-1" } });
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]).toMatchObject({ status: "ok", data: expect.objectContaining({ reviewed: 3 }) }));
    expect(core.snapshot().agents.find((a) => a.id === "slack-agent")?.lastRun).toMatchObject({ outcome: "Claude reviewed 3 new", modelTurn: true, runId: run?.id });
    off();
  });

  it("uses Auto when a widget pins no account, and refreshes on demand", async () => {
    const { core, engine } = make();
    const gmail = DEFAULT_WIDGETS.find((w) => w.type === "gmail")!;
    const off = core.watchWidget(gmail);
    await vi.waitFor(() => expect(core.snapshot().widgetData[gmail.id]?.status).toBe("ok"));
    await core.refreshWidget(gmail.id);
    expect(core.snapshot().widgetData[gmail.id]?.status).toBe("refreshing");
    await vi.waitFor(() => expect(core.snapshot().widgetData[gmail.id]?.status).toBe("ok"));
    const refreshes = (await engine.runs()).filter((r) => r.kind === "widget_refresh");
    expect(refreshes).toHaveLength(2);
    expect(refreshes.every((r) => r.account?.kind === "auto")).toBe(true);
    off();
  });

  it("keeps the last good data through a refresh, and stops the job when the last watcher leaves, cancelling a refresh in flight", async () => {
    const { core, engine } = make();
    const first = core.watchWidget(slack);
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]?.status).toBe("ok"));
    const second = core.watchWidget(slack);
    await core.refreshWidget(slack.id);
    expect(core.snapshot().widgetData[slack.id]).toMatchObject({ status: "refreshing", data: expect.objectContaining({ reviewed: 3 }) });
    first();
    expect(core.snapshot().widgetData[slack.id]).toBeDefined();
    second();
    await vi.waitFor(async () => expect((await engine.runs()).filter((r) => r.kind === "widget_refresh").map((r) => r.state)).toContain("failed"));
    expect(core.snapshot().widgetData[slack.id]).toBeUndefined();
  });

  it("restarts a watched job when a setting changes it (the Slack interval)", async () => {
    const { core, engine } = make();
    const off = core.watchWidget(slack);
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]?.status).toBe("ok"));
    await core.updateSettings({ slackIntervalMin: 30 });
    await vi.waitFor(async () => expect((await engine.runs()).filter((r) => r.kind === "widget_refresh")).toHaveLength(2));
    off();
  });

  it("links an added widget to the agent that outputs to a widget from its connector", async () => {
    const { core } = make();
    await core.addWidget({ id: "w-slack-2", type: "slack" });
    await core.addWidget({ id: "w-clock-2", type: "clock" });
    const widgets = core.snapshot().settings.widgets;
    expect(widgets.find((w) => w.id === "w-slack-2")?.agentId).toBe("slack-agent");
    expect(widgets.find((w) => w.id === "w-clock-2")?.agentId).toBeUndefined();
  });
});

describe("FakeCore agents (the scheduler's follow-up)", () => {
  it("wakes an agent's job with its job, agent, loud flag and account, and records the outcome when it ends", async () => {
    const agents: Agent[] = seedAgents(Date.now()).map((a) => (a.id === "slack-agent" ? { ...a, account: { kind: "pinned", account: "slot-1" } } : a));
    const { core, engine } = make({ agents });
    await core.wake("slack-agent");
    const run = (await engine.runs()).find((r) => r.agentId === "slack-agent");
    expect(run).toMatchObject({ jobId: "job-slack-agent", agentId: "slack-agent", loud: false, account: { kind: "pinned", account: "slot-1" } });
    await vi.waitFor(() => expect(core.snapshot().runningAgents).toEqual([]));
    await vi.waitFor(() => expect(core.snapshot().agents.find((a) => a.id === "slack-agent")?.lastRun?.outcome).toBe("Claude reviewed 3 new"));
    expect(core.snapshot().messages.at(-1)).toMatchObject({ channel: "slack-agent", from: "system", text: "Woke · Claude reviewed 3 new · asleep again" });
  });

  it("runs Auto when an agent pins no account", async () => {
    const { core, engine } = make();
    await core.wake("gmail-agent");
    expect((await engine.runs()).find((r) => r.agentId === "gmail-agent")?.account).toEqual({ kind: "auto" });
  });

  it("follows runs by agent id, so renaming an agent never loses its outcome", async () => {
    const { core } = make();
    const gmail = core.snapshot().agents.find((a) => a.id === "gmail-agent");
    await core.editAgent("gmail-agent", { ...gmail!, name: "Inbox watcher" });
    await core.wake("gmail-agent");
    await vi.waitFor(() => expect(core.snapshot().messages.some((m) => m.channel === "gmail-agent" && m.from === "system")).toBe(true));
    expect(core.snapshot().agents.find((a) => a.id === "gmail-agent")).toMatchObject({ name: "Inbox watcher", avatar: "I" });
  });

  it("counts an agent's replies unread only while its channel isn't on screen", async () => {
    const { core } = make();
    await core.sendMessage("slack-agent", "What needs me today?");
    expect(core.snapshot().unread["slack-agent"]).toBe(1);
    const reply = core.snapshot().messages.at(-1);
    expect(reply).toMatchObject({ channel: "slack-agent", from: "agent", streaming: false });
    expect(reply?.text).toBeTruthy();
    core.view({ kind: "channel", id: "slack-agent" });
    expect(core.snapshot().unread["slack-agent"]).toBe(0);
    await core.sendMessage("slack-agent", "Thanks");
    expect(core.snapshot().unread["slack-agent"]).toBe(0);
  });

  it("ends a reply that never started instead of leaving it streaming", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    vi.spyOn(engine, "run").mockRejectedValue(new Error("rlxd unreachable"));
    const { core } = make({ engine });
    await core.sendMessage("slack-agent", "Hello?");
    expect(core.snapshot().messages.at(-1)).toMatchObject({ from: "agent", streaming: false, text: "Sorry, that didn't go through. Try again." });
  });

  it("turns a confirmed proposal into an agent with its own job, scheduled and asleep", async () => {
    const { core } = make();
    await core.sendMessage("manager", "Every weekday at 9 give me a start of day briefing");
    const message = core.snapshot().messages.find((m) => m.card?.type === "proposal");
    if (message?.card?.type !== "proposal") throw new Error("no proposal card");
    const agent = await core.confirmProposal(message.id, message.card.proposal);
    expect(agent).toMatchObject({ id: "start-of-day", jobId: "job-start-of-day", role: "briefing", state: "asleep", mode: "loud" });
    expect(core.snapshot().messages.find((m) => m.id === message.id)?.card).toMatchObject({ status: "confirmed" });
    expect(core.snapshot().messages.at(-1)?.text).toMatch(/^Done\. Start of day is scheduled for weekdays at 09:00\./);
  });

  it("stops following the engine once disposed", async () => {
    const { core } = make();
    const before = core.snapshot();
    core.dispose();
    await core.wake("slack-agent");
    await new Promise((r) => setTimeout(r, 40));
    expect(core.snapshot()).toBe(before);
  });
});

describe("FakeCore accounts and their connectors (task #23)", () => {
  const slack = DEFAULT_WIDGETS.find((w) => w.type === "slack")!;
  const gmail = DEFAULT_WIDGETS.find((w) => w.type === "gmail")!;
  const linear = DEFAULT_WIDGETS.find((w) => w.id === "w-linear")!;
  const accountsRead = (core: FakeCore) => vi.waitFor(() => expect(core.snapshot().accounts.list).not.toBeNull());
  const refreshes = async (engine: FakeEngine) => (await engine.runs()).filter((r) => r.kind === "widget_refresh");

  it("reads every account's connectors from the engine: the measured map, with labels only", async () => {
    const { core } = make();
    await accountsRead(core);
    const list = core.snapshot().accounts.list ?? [];
    expect(list.map((a) => a.label)).toEqual(["slot 1 (work)", "slot 2 (work)", "slot 3 (work)", "slot 4 (personal)"]);
    const status = (id: string) => list.map((a) => a.connectors.find((c) => c.id === id)?.status ?? "absent");
    expect(status(SLACK)).toEqual(["connected", "needs-auth", "needs-auth", "absent"]);
    expect(status(GMAIL)).toEqual(["connected", "connected", "connected", "absent"]);
    expect(status(LINEAR)).toEqual(["needs-auth", "needs-auth", "needs-auth", "absent"]);
    expect(list[0]?.connectors.find((c) => c.id === "chrome-devtools")).toMatchObject({ status: "connected", kind: "local" });
    expect(list[3]?.connectors.map((c) => c.id)).toEqual(["claude.ai Claude Docs", "claude.ai TickTick"]);
  });

  it("holds a widget no account can run (Linear): no run, until Connect signs it in; then it runs on Auto", async () => {
    const { core, engine } = make();
    await accountsRead(core);
    const off = core.watchWidget(linear);
    expect(core.snapshot().widgetData[linear.id]?.status).toBe("held");
    expect(await refreshes(engine)).toHaveLength(0);
    const connecting = core.connectConnector("slot-2", LINEAR);
    expect(core.snapshot().accounts.connecting).toEqual({ account: "slot-2", connector: LINEAR });
    expect(await connecting).toBe(true);
    expect(core.snapshot().accounts.connecting).toBeNull();
    expect(core.snapshot().accounts.list?.[1]?.connectors.find((c) => c.id === LINEAR)?.status).toBe("connected");
    await vi.waitFor(() => expect(core.snapshot().widgetData[linear.id]?.status).toBe("ok"));
    expect((await refreshes(engine)).map((r) => r.account)).toEqual([{ kind: "auto" }]);
    off();
  });

  it("sends a widget's pinned account in its RunRequest, and holds it when that account lacks the connector", async () => {
    const { core, engine } = make();
    await accountsRead(core);
    await core.setWidgetAccount(gmail.id, { kind: "pinned", account: "slot-3" });
    const pinned = core.snapshot().settings.widgets.find((w) => w.id === gmail.id)!;
    expect(pinned.account).toEqual({ kind: "pinned", account: "slot-3" });
    const off = core.watchWidget(pinned);
    await vi.waitFor(() => expect(core.snapshot().widgetData[gmail.id]?.status).toBe("ok"));
    expect((await refreshes(engine)).map((r) => r.account)).toEqual([{ kind: "pinned", account: "slot-3" }]);
    off();
    // Pinned to an account with no Slack: it waits for the owner, never for another account.
    const lost = { ...slack, account: { kind: "pinned" as const, account: "slot-4" } };
    const offSlack = core.watchWidget(lost);
    expect(core.snapshot().widgetData[slack.id]?.status).toBe("held");
    expect((await refreshes(engine)).filter((r) => r.agentId === "slack-agent")).toHaveLength(0);
    offSlack();
  });

  it("never moves Slack silently when its only account is limited: the widget and the wake hold, Wait waits, Connect on slot 2 runs it", async () => {
    const { core, engine } = make();
    engine.setAccountScenario("limited");
    await vi.waitFor(() => expect(core.snapshot().accounts.list?.[0]?.limitedUntil).toBeDefined());
    const off = core.watchWidget(slack);
    expect(core.snapshot().widgetData[slack.id]?.status).toBe("held");
    await core.wake("slack-agent");
    expect((await engine.runs()).filter((r) => r.agentId === "slack-agent")).toHaveLength(0);
    expect(core.snapshot().messages.at(-1)).toMatchObject({ channel: "slack-agent", from: "system" });
    // The next 17:00 is tomorrow's after 17:00.
    expect(core.snapshot().messages.at(-1)?.text).toMatch(/^Didn't wake: Slack is only connected on slot 1, limited until (tomorrow )?17:00\. Nothing ran\.$/);
    // Gmail isn't stuck: other accounts have it.
    await core.wake("gmail-agent");
    expect((await engine.runs()).filter((r) => r.agentId === "gmail-agent")).toHaveLength(1);

    await core.waitFor("slot-1");
    expect(core.snapshot().accounts.waitingFor).toEqual(["slot-1"]);
    expect((await refreshes(engine)).filter((r) => r.agentId === "slack-agent")).toHaveLength(0);
    await core.connectConnector("slot-2", SLACK);
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]?.status).toBe("ok"));
    off();
  });

  it("runs the held work once the limit resets, and the wait ends", async () => {
    let t = new Date(2026, 10, 29, 10, 0).getTime();
    const now = () => t;
    const engine = new FakeEngine({ stepMs: 5, seed: false, now });
    const { core } = make({ engine, now });
    engine.setAccountScenario("limited");
    await vi.waitFor(() => expect(core.snapshot().accounts.list?.[0]?.limitedUntil).toBe(new Date(2026, 10, 29, 17, 0).getTime()));
    const off = core.watchWidget(slack);
    await core.waitFor("slot-1");
    expect(core.snapshot().widgetData[slack.id]?.status).toBe("held");
    t = new Date(2026, 10, 29, 17, 1).getTime();
    await core.refreshAccounts();
    expect(core.snapshot().accounts.waitingFor).toEqual([]);
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]?.status).toBe("ok"));
    off();
  });

  it("asks once when Slack is on two workspaces, saves the answer as a host setting, and every Slack run follows it", async () => {
    const host = new MemoryHostStore();
    const { core, engine } = make({ host });
    engine.setAccountScenario("two-workspaces");
    await vi.waitFor(() => expect(core.snapshot().accounts.list?.[2]?.connectors.find((c) => c.id === SLACK)?.status).toBe("connected"));
    const off = core.watchWidget(slack);
    expect(core.snapshot().widgetData[slack.id]?.status).toBe("held");
    await core.wake("slack-agent");
    expect((await engine.runs()).filter((r) => r.agentId === "slack-agent")).toHaveLength(0);

    await core.preferAccount(SLACK, "slot-3");
    const saved = { [SLACK]: { account: "slot-3", identity: "Other workspace" } };
    expect(core.snapshot().settings.connectorAccounts).toEqual(saved);
    expect(host.load()?.settings.connectorAccounts).toEqual(saved);
    await vi.waitFor(() => expect(core.snapshot().widgetData[slack.id]?.status).toBe("ok"));
    await core.wake("slack-agent");
    expect((await engine.runs()).filter((r) => r.agentId === "slack-agent" && r.kind === "task")).toHaveLength(1);

    await core.forgetPreference(SLACK);
    expect(core.snapshot().settings.connectorAccounts).toEqual({});
    off();
  });

  it("sends an agent's connectors with its wake (F-b), and its account with its chat turns", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const run = vi.spyOn(engine, "run");
    const agents: Agent[] = seedAgents(Date.now()).map((a) => (a.id === "gtm-agent" ? { ...a, account: { kind: "pinned", account: "slot-1" } } : a));
    const { core } = make({ engine, agents });
    await accountsRead(core);
    await core.wake("gtm-agent");
    expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ agentId: "gtm-agent", needsConnectors: [SLACK, GMAIL], account: { kind: "pinned", account: "slot-1" } });
    await core.sendMessage("gtm-agent", "Anything new?");
    expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ agentId: "gtm-agent", kind: "task", account: { kind: "pinned", account: "slot-1" } });
  });

  it("holds authoring and chat turns on a limited account the same way, with the reason", async () => {
    const agents: Agent[] = seedAgents(Date.now()).map((a) => (a.id === "gmail-agent" ? { ...a, account: { kind: "pinned", account: "slot-1" } } : a));
    const { core, engine } = make({ agents });
    engine.setAccountScenario("limited");
    await vi.waitFor(() => expect(core.snapshot().accounts.list?.[0]?.limitedUntil).toBeDefined());
    await expect(core.proposeWidget("My open pull requests", { kind: "pinned", account: "slot-1" })).rejects.toThrow(/^slot 1 is usage-limited until (tomorrow )?17:00$/);
    await core.sendMessage("gmail-agent", "Anything new?");
    expect(core.snapshot().messages.at(-1)?.text).toMatch(/^Can't reply now: slot 1 is usage-limited until (tomorrow )?17:00\. Nothing ran\.$/);
    expect((await engine.runs()).filter((r) => r.kind === "widget_author" || r.agentId === "gmail-agent")).toHaveLength(0);
    // On Auto, other accounts are open: both go ahead.
    await core.proposeWidget("My open pull requests", { kind: "auto" });
    expect((await engine.runs()).filter((r) => r.kind === "widget_author")).toHaveLength(1);
  });

  it("makes the Ask flow's widget through the core, on the account it was asked from (F-b)", async () => {
    const { core, engine } = make();
    await accountsRead(core);
    const made = await core.proposeWidget("My open pull requests", { kind: "pinned", account: "slot-2" });
    expect(made.spec.title).toBe("Open pull requests");
    expect(made.sample).toMatchObject({ total: 4 });
    expect((await engine.runs()).find((r) => r.kind === "widget_author")?.account).toEqual({ kind: "pinned", account: "slot-2" });
  });

  it("runs a declarative widget on its own Using account, holds it where that account lacks the connector, and never holds an agent-output one", async () => {
    const { core, engine } = make();
    await accountsRead(core);
    const prs = { id: "w-prs-test", type: "declarative" as const, spec: { ...OPEN_PRS_SPEC, account: { kind: "pinned" as const, account: "slot-1" } } };
    await core.addWidget(prs);
    // The spec's account becomes the widget's; the owner's choice then wins over the spec's.
    expect(core.snapshot().settings.widgets.find((w) => w.id === prs.id)?.account).toEqual({ kind: "pinned", account: "slot-1" });
    await core.setWidgetAccount(prs.id, { kind: "pinned", account: "slot-2" });
    const pinned = core.snapshot().settings.widgets.find((w) => w.id === prs.id)!;
    const off = core.watchWidget(pinned);
    await vi.waitFor(() => expect(core.snapshot().widgetData[prs.id]?.status).toBe("ok"));
    expect((await refreshes(engine)).map((r) => r.account)).toEqual([{ kind: "pinned", account: "slot-2" }]);
    off();
    // Slot 4 has no GitHub: held, and nothing runs.
    const lost = { ...pinned, account: { kind: "pinned" as const, account: "slot-4" } };
    const offLost = core.watchWidget(lost);
    expect(core.snapshot().widgetData[prs.id]?.status).toBe("held");
    expect(await refreshes(engine)).toHaveLength(1);
    offLost();
    // An agent-output widget reads that agent's latest run: no account, no hold, no picker.
    const notes = EXAMPLE_SPECS.find((s) => s.source.kind === "agent")!;
    const fromAgent = { id: "w-notes-test", type: "declarative" as const, spec: notes, account: { kind: "pinned" as const, account: "slot-4" } };
    expect(usesAccount(fromAgent)).toBe(false);
    const offNotes = core.watchWidget(fromAgent);
    await vi.waitFor(() => expect(core.snapshot().widgetData[fromAgent.id]?.status).not.toBe("refreshing"));
    expect(core.snapshot().widgetData[fromAgent.id]?.status).not.toBe("held");
    offNotes();
  });

  it("previews a spec whose account can't run it with no run and no data: the Ask flow shows the notice", async () => {
    const { core, engine } = make();
    await accountsRead(core);
    // Linear needs sign-in on every account.
    const checklist = EXAMPLE_SPECS.find((s) => s.source.kind === "connector" && s.source.connector === LINEAR)!;
    await expect(core.previewWidget(checklist)).resolves.toBeNull();
    expect(await refreshes(engine)).toHaveLength(0);
  });

  it("checks every account again on Refresh, and saves an agent's account with its definition", async () => {
    const { core } = make();
    await accountsRead(core);
    const before = Math.min(...(core.snapshot().accounts.list ?? []).map((a) => a.checkedAt));
    const refreshing = core.refreshAccounts();
    expect(core.snapshot().accounts.refreshing).toBe(true);
    await refreshing;
    expect(core.snapshot().accounts.refreshing).toBe(false);
    expect(Math.min(...(core.snapshot().accounts.list ?? []).map((a) => a.checkedAt))).toBeGreaterThan(before);

    const gtm = core.snapshot().agents.find((a) => a.id === "gtm-agent")!;
    await core.editAgent("gtm-agent", { ...gtm, account: { kind: "pinned", account: "slot-1" } });
    expect(core.snapshot().agents.find((a) => a.id === "gtm-agent")?.account).toEqual({ kind: "pinned", account: "slot-1" });
  });
});

describe("FakeCore delivers what ran while the app was closed (F-d)", () => {
  const briefingAgent = (): Agent => ({
    id: "start-of-day",
    jobId: "job-start-of-day",
    name: "Start of day",
    avatar: "SD",
    purpose: "Gathers outcomes.",
    role: "briefing",
    connectors: [SLACK, GMAIL],
    schedule: { kind: "weekdays", at: "09:00" },
    mode: "loud",
    outputs: ["channel", "dashboard"],
    state: "asleep",
  });

  /** The 9:00 briefing ran (twice, say) before any app was open. */
  async function ranWhileClosed(engine: FakeEngine): Promise<string> {
    const run = (id: string) =>
      engine.run({ id, kind: "task", prompt: "Start of day", jobId: "job-start-of-day", agentId: "start-of-day", loud: true, outputSchema: BRIEFING_SCHEMA, mount: { kind: "no_tools" }, needsConnectors: [], persist: true });
    await run("older");
    // A later start, so it's the newer run.
    await new Promise((r) => setTimeout(r, 5));
    await run("latest");
    await vi.waitFor(async () => expect((await engine.runs()).filter((r) => r.state === "done")).toHaveLength(2));
    return "latest";
  }

  it("delivers each job's latest outcome once on start, without a second notification", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const latest = await ranWhileClosed(engine);
    const host = new MemoryHostStore();
    const { core } = make({ engine, host, agents: [briefingAgent()] });
    await vi.waitFor(() => expect(core.snapshot().briefing).not.toBeNull());
    expect(core.snapshot().messages.filter((m) => m.text?.startsWith("Good morning"))).toHaveLength(1);
    expect(core.snapshot().notices).toEqual([]);
    expect(core.snapshot().agents[0]?.lastRun?.runId).toBe(latest);
    core.dispose();

    // A relaunch onto the same host: already delivered, so nothing again.
    const again = make({ engine, host });
    await new Promise((r) => setTimeout(r, 20));
    expect(again.core.snapshot().messages.filter((m) => m.text?.startsWith("Good morning"))).toHaveLength(0);
  });
});

describe("FakeCore: only a paired app device approves a send", () => {
  const SURFACES: PendingDevice[] = [{ surface: "tui", client: "rlx" }, { surface: "cli", client: "rlx" }, { surface: "remote", name: "Phone" }];
  const approve = { kind: "choice", label: APPROVE_CHOICE } as const;
  const itemOf = (core: FakeCore, draftId: string) => core.snapshot().pending.find((i) => i.draftId === draftId);
  const sends = (core: FakeCore, id: string) => core.snapshot().activity.filter((a) => a.id === `act-${id}`).length;

  it("(a) sends another paired app device's approval exactly once, however often its event arrives", async () => {
    const { core, engine } = make();
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    const id = itemOf(core, "d-seed-1")!.id;
    await engine.pending.approveFrom(OTHER_DEVICE, id);
    // The change arrives twice more while the first claim is in flight, then again after it.
    void core.markPendingSeen();
    void core.markPendingSeen();
    await vi.waitFor(() => expect(sends(core, "d-seed-1")).toBe(1));
    engine.addPendingItem();
    await core.markPendingSeen();
    expect(sends(core, "d-seed-1")).toBe(1);
    expect(core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false);
    // A second answer from anywhere is refused: the first decision wins.
    await expect(engine.pending.answerFrom(THIS_DEVICE, id, { kind: "choice", label: DISCARD_CHOICE })).resolves.toMatchObject({ ok: false, error: "already_answered" });
  });

  it("(a) sends it once across two windows on one host: the host's claim picks one", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const one = make({ engine }).core;
    const two = make({ engine }).core;
    await vi.waitFor(() => expect(itemOf(one, "d-seed-1")?.status).toBe("open"));
    await vi.waitFor(() => expect(itemOf(two, "d-seed-1")?.status).toBe("open"));
    await engine.pending.approveFrom(OTHER_DEVICE, itemOf(one, "d-seed-1")!.id);
    await vi.waitFor(() => expect(one.snapshot().drafts.some((d) => d.id === "d-seed-1") || two.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false));
    expect(sends(one, "d-seed-1") + sends(two, "d-seed-1")).toBe(1);
    await expect(engine.pending.carry(itemOf(one, "d-seed-1")!.id)).resolves.toMatchObject({ ok: false, error: "already_carried" });
  });

  it("(a) sends it from the window that holds the draft, even when an older window hears first", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const older = make({ engine }).core;
    const newer = make({ engine }).core;
    // Drafts are each window's own: this one is only in the newer window.
    const id = await newer.createDraft(draftFor("ops team"));
    await vi.waitFor(() => expect(itemOf(older, id)?.status).toBe("open"));
    expect(older.snapshot().drafts.some((d) => d.id === id)).toBe(false);
    const carry = vi.spyOn(engine.pending, "carry");
    await engine.pending.approveFrom(OTHER_DEVICE, itemOf(newer, id)!.id);
    await vi.waitFor(() => expect(sends(newer, id)).toBe(1));
    await older.markPendingSeen();
    expect(sends(older, id)).toBe(0);
    // Only the window that can send it asks for the claim, and it wins.
    expect(carry).toHaveBeenCalledTimes(1);
    expect(itemOf(newer, id)?.carriedBy).toMatchObject({ device: "Work laptop" });
  });

  it("(b) never sends an Approve from the terminal, the CLI or Remote: rlxd answers not_gate, and the item stays open", async () => {
    const { core, engine } = make();
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    const id = itemOf(core, "d-seed-1")!.id;
    const before = core.snapshot();
    for (const device of [...SURFACES, { surface: "app", name: "Unpaired laptop" } as const]) {
      await expect(engine.pending.answerFrom(device, id, approve)).resolves.toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
    }
    await core.markPendingSeen();
    // Nothing new in the app: the item is open as it was, the draft waits, nothing sent, no notice.
    expect(itemOf(core, "d-seed-1")).toEqual(before.pending.find((i) => i.id === id));
    expect(core.snapshot().drafts).toEqual(before.drafts);
    expect(core.snapshot().activity).toEqual(before.activity);
    expect(core.snapshot().notices).toEqual(before.notices);
    // It is still the owner's to decide here.
    await core.answerPending(id, approve);
    expect(sends(core, "d-seed-1")).toBe(1);
  });

  it("(b) never sends an Approve the host recorded from a surface that isn't a paired app (fails closed)", async () => {
    const at = Date.now();
    const seed = seedPending(at).map((i) =>
      i.id === "pnd-seed-absent-write"
        ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: at, answeredDevice: { surface: "tui" as const } }
        : i,
    );
    const engine = new FakeEngine({ stepMs: 5, pending: seed });
    // The app checks it itself: it never even asks the host to claim the send.
    const carry = vi.spyOn(engine.pending, "carry");
    const { core } = make({ engine });
    await vi.waitFor(() => expect(byIdOf(core, "pnd-seed-absent-write")?.status).toBe("answered"));
    await core.markPendingSeen();
    expect(carry).not.toHaveBeenCalled();
    expect(sends(core, "pnd-seed-absent-write")).toBe(0);
    expect(byIdOf(core, "pnd-seed-absent-write")?.carriedBy).toBeUndefined();
    expect(decidedLine(byIdOf(core, "pnd-seed-absent-write")!, core.snapshot().gateDevices)).toBe("Not sent: only rlx.app approves a send");
  });

  it("(b) never sends an Approve the host recorded from an unpaired app device, and never says it was approved", async () => {
    const at = Date.now();
    const stranger: PendingDevice = { surface: "app", name: "Unpaired laptop", route: "local", client: "rlx.app" };
    const seed = seedPending(at).map((i) =>
      i.id === "pnd-seed-absent-write" ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: at, answeredDevice: stranger } : i,
    );
    const engine = new FakeEngine({ stepMs: 5, pending: seed });
    const carry = vi.spyOn(engine.pending, "carry");
    const { core } = make({ engine });
    await vi.waitFor(() => expect(core.snapshot().gateDevices).toEqual(["Work laptop", "Desk PC"]));
    await vi.waitFor(() => expect(byIdOf(core, "pnd-seed-absent-write")?.status).toBe("answered"));
    await core.markPendingSeen();
    // The core checks pairing itself, before any claim.
    expect(carry).not.toHaveBeenCalled();
    expect(sends(core, "pnd-seed-absent-write")).toBe(0);
    expect(decidedLine(byIdOf(core, "pnd-seed-absent-write")!, core.snapshot().gateDevices)).toBe("Not sent: Unpaired laptop isn't a paired device");
  });

  it("(b) never sends an Approve from a device unpaired since it decided", async () => {
    const at = Date.now();
    const seed = seedPending(at).map((i) =>
      i.id === "pnd-seed-absent-write" ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: at, answeredDevice: OTHER_DEVICE } : i,
    );
    // Desk PC was unpaired (`rlxd gate unpair`): only this device is left.
    const engine = new FakeEngine({ stepMs: 5, pending: seed, paired: ["Work laptop"] });
    const carry = vi.spyOn(engine.pending, "carry");
    const { core } = make({ engine });
    await vi.waitFor(() => expect(byIdOf(core, "pnd-seed-absent-write")?.status).toBe("answered"));
    await core.markPendingSeen();
    expect(carry).not.toHaveBeenCalled();
    expect(sends(core, "pnd-seed-absent-write")).toBe(0);
    expect(decidedLine(byIdOf(core, "pnd-seed-absent-write")!, core.snapshot().gateDevices)).toBe("Not sent: Desk PC isn't a paired device");
  });

  it("says a claimed send was approved, even once its device is unpaired or the device list can't be read", async () => {
    const at = Date.now();
    const carried = seedPending(at).map((i) =>
      i.id === "pnd-seed-absent-write"
        ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: at, answeredDevice: OTHER_DEVICE, carriedBy: { device: "Work laptop", at } }
        : i,
    );
    // Desk PC was unpaired after its Approve went out.
    const unpaired = new FakeEngine({ stepMs: 5, pending: carried, paired: ["Work laptop"] });
    const first = make({ engine: unpaired }).core;
    await vi.waitFor(() => expect(first.snapshot().gateDevices).toEqual(["Work laptop"]));
    await vi.waitFor(() => expect(byIdOf(first, "pnd-seed-absent-write")?.status).toBe("answered"));
    expect(decidedLine(byIdOf(first, "pnd-seed-absent-write")!, first.snapshot().gateDevices)).toBe("Approved on Desk PC");
    // The host can't say who is paired (the first read fails): the list stays empty, the line holds.
    const unreadable = new FakeEngine({ stepMs: 5, pending: carried });
    vi.spyOn(unreadable, "gateDevices").mockRejectedValue(new Error("gate.devices unavailable"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const second = make({ engine: unreadable }).core;
    await vi.waitFor(() => expect(byIdOf(second, "pnd-seed-absent-write")?.status).toBe("answered"));
    quiet.mockRestore();
    expect(second.snapshot().gateDevices).toEqual([]);
    expect(decidedLine(byIdOf(second, "pnd-seed-absent-write")!, second.snapshot().gateDevices)).toBe("Approved on Desk PC");
    // It was sent once, before: neither window sends it again.
    expect(sends(first, "pnd-seed-absent-write") + sends(second, "pnd-seed-absent-write")).toBe(0);
  });

  it("(c) drops the draft and never sends on a Discard from the terminal, the CLI, Remote or another app device", async () => {
    const { core, engine } = make();
    const drafts = await Promise.all(["ops team", "design team", "sales team", "support team"].map((to) => core.createDraft(draftFor(to))));
    const [tui, cli, remote, desk] = drafts.map((d) => itemOf(core, d)!.id) as [string, string, string, string];
    SURFACES.forEach((device, i) => expect(engine.pending.dismissFrom(device, [tui, cli, remote][i]!)).toMatchObject({ ok: true }));
    await engine.pending.answerFrom(OTHER_DEVICE, desk, { kind: "choice", label: DISCARD_CHOICE });
    await vi.waitFor(() => expect(core.snapshot().drafts.filter((d) => drafts.includes(d.id))).toEqual([]));
    await core.markPendingSeen();
    for (const d of drafts) expect(sends(core, d)).toBe(0);
    expect(drafts.map((d) => decidedLine(itemOf(core, d)!, core.snapshot().gateDevices))).toEqual([
      "Discarded in the terminal",
      "Discarded from the command line",
      "Discarded on Phone",
      "Discarded on Desk PC",
    ]);
  });

  it("(d) never re-sends a decided approval after a relaunch; one approved while no app was open is sent once", async () => {
    const at = Date.now();
    const seed = seedPending(at).map((i) =>
      i.id === "pnd-seed-absent-write"
        ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: at, answeredDevice: OTHER_DEVICE }
        : i,
    );
    const engine = new FakeEngine({ stepMs: 5, pending: seed });
    const host = new MemoryHostStore();
    const storage = new MemoryStorage();
    const first = make({ engine, host, storage });
    // Desk PC approved the denied write while no app was open: nobody claimed it, so this launch carries it, once.
    await vi.waitFor(() => expect(sends(first.core, "pnd-seed-absent-write")).toBe(1));
    // And Desk PC approves the held draft while this window is open: sent here, once.
    await vi.waitFor(() => expect(itemOf(first.core, "d-seed-1")?.status).toBe("open"));
    await engine.pending.approveFrom(OTHER_DEVICE, itemOf(first.core, "d-seed-1")!.id);
    await vi.waitFor(() => expect(sends(first.core, "d-seed-1")).toBe(1));
    first.core.dispose();

    // A relaunch onto the same host and device: the drafts come back from the seed, and neither is sent again.
    const second = make({ engine, host, storage });
    await vi.waitFor(() => expect(itemOf(second.core, "d-seed-1")?.carriedBy).toBeTruthy());
    await second.core.markPendingSeen();
    expect(sends(second.core, "d-seed-1")).toBe(0);
    expect(sends(second.core, "pnd-seed-absent-write")).toBe(0);
    // The claimed draft's local copy goes, unsent.
    expect(second.core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false);
  });

  it("(d) never claims a draft no open window holds: after a relaunch there is no copy to send", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const host = new MemoryHostStore();
    const storage = new MemoryStorage();
    const first = make({ engine, host, storage });
    const id = await first.core.createDraft(draftFor("ops team"));
    const item = itemOf(first.core, id)!.id;
    first.core.dispose();
    // Desk PC approves it while no window is open.
    await engine.pending.approveFrom(OTHER_DEVICE, item);
    const carry = vi.spyOn(engine.pending, "carry");
    const second = make({ engine, host, storage });
    await vi.waitFor(() => expect(byIdOf(second.core, item)?.status).toBe("answered"));
    await second.core.markPendingSeen();
    expect(sends(second.core, id)).toBe(0);
    // Not claimed: a window without the draft can't send it, so it never burns the claim.
    expect(carry).not.toHaveBeenCalled();
    expect(byIdOf(second.core, item)?.carriedBy).toBeUndefined();
  });

  // ---- Auto and standing approvals take the same claim; a stale approval waits (rlx #691 6.3) ----

  const DAY = 24 * 60 * 60_000;
  const discard = { kind: "choice", label: DISCARD_CHOICE } as const;
  /** The seed's denied write, approved on Desk PC `ago` ms before the host's `now`. */
  const approvedAgo = (now: number, ago: number) =>
    seedPending(now).map((i) =>
      i.id === "pnd-seed-absent-write"
        ? { ...i, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: now - ago, answeredDevice: OTHER_DEVICE }
        : i,
    );

  it("(a) Auto claims at the host first, then sends once, recorded by its rule: never answered or dismissed by the person", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    const carry = vi.spyOn(engine.pending, "carry");
    const dismiss = vi.spyOn(engine.pending, "dismiss");
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    const id = itemOf(core, "d-seed-1")!.id;
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    // Nothing is claimed or sent during the hold.
    expect(carry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(sends(core, "d-seed-1")).toBe(1));
    expect(carry).toHaveBeenCalledWith(id, { rule: "auto", account: expect.objectContaining({ account: expect.any(String) }) });
    expect(dismiss).not.toHaveBeenCalled();
    expect(core.snapshot().activity.find((a) => a.id === "act-d-seed-1")?.approvedBy).toBe("auto");
    const item = itemOf(core, "d-seed-1")!;
    expect(item).toMatchObject({ status: "open", sourceResolved: { how: "gate_decided", origin: "unknown" }, carriedBy: { device: "Work laptop", rule: "auto" } });
    for (const field of ["answer", "answeredBy", "answeredDevice", "dismissedBy"]) expect(item).not.toHaveProperty(field);
    // Owner-only, so it stays for the person to see; they confirm it, and nothing is sent again.
    await core.confirmSent(item.id);
    expect(byIdOf(core, item.id)).toMatchObject({ status: "answered", answeredBy: "elsewhere", confirmed: true });
    await core.markPendingSeen();
    expect(sends(core, "d-seed-1")).toBe(1);
  });

  it("(a) a standing approval takes the same claim, under its own rule", async () => {
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "preapproved" } } });
    const carry = vi.spyOn(engine.pending, "carry");
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    await expect(core.send(id)).resolves.toBe("sent");
    expect(carry).toHaveBeenCalledWith(itemOf(core, id)!.id, { rule: "standing", account: expect.objectContaining({ account: expect.any(String) }) });
    expect(sends(core, id)).toBe(1);
    expect(core.snapshot().activity.find((a) => a.id === `act-${id}`)?.approvedBy).toBe("standing approval");
    expect(itemOf(core, id)).toMatchObject({ status: "open", carriedBy: { rule: "standing" } });
    expect(itemOf(core, id)?.answeredBy).toBeUndefined();
  });

  it("(b) a Discard on another device that lands before the claim wins: nothing is sent", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    const fromDesk = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#ops", body: "Deploy at 5.", context: "" });
    const fromTerminal = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#qa", body: "Freeze at 4.", context: "" });
    await expect(core.send(fromDesk)).resolves.toBe("held");
    await expect(core.send(fromTerminal)).resolves.toBe("held");
    // During Auto's hold: Desk PC discards one, and the terminal the other.
    await engine.pending.answerFrom(OTHER_DEVICE, itemOf(core, fromDesk)!.id, discard);
    expect(engine.pending.dismissFrom(SURFACES[0]!, itemOf(core, fromTerminal)!.id)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(core.snapshot().drafts.filter((d) => d.id === fromDesk || d.id === fromTerminal)).toEqual([]));
    await core.markPendingSeen();
    expect(sends(core, fromDesk) + sends(core, fromTerminal)).toBe(0);
    for (const id of [fromDesk, fromTerminal]) expect(itemOf(core, id)?.carriedBy).toBeUndefined();
  });

  it("never leaves a draft held when the host refuses the rule's claim: it waits, unsent", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    // rlxd refuses the claim (this connection lost the gate role) before the core has seen why.
    vi.spyOn(engine.pending, "carry").mockResolvedValue({ ok: false, error: "not_gate", item: itemOf(core, "d-seed-1")! });
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(core.snapshot().drafts.find((d) => d.id === "d-seed-1")?.status).toBe("pending"));
    expect(sends(core, "d-seed-1")).toBe(0);
  });

  it("(c) an approval claimed 24 h + 1 min after it isn't sent and asks for a fresh confirm; one at 23 h 59 min is sent", async () => {
    let clock = Date.now();
    const staleEngine = new FakeEngine({ stepMs: 5, now: () => clock, pending: approvedAgo(clock, DAY + 60_000) });
    const stale = make({ engine: staleEngine, now: () => clock }).core;
    await vi.waitFor(() => expect(byIdOf(stale, "pnd-seed-absent-write")?.reopened?.reason).toBe("stale_approval"));
    await stale.markPendingSeen();
    expect(sends(stale, "pnd-seed-absent-write")).toBe(0);
    const reopened = byIdOf(stale, "pnd-seed-absent-write")!;
    expect(reopened).toMatchObject({ status: "open", reopened: { previous: { answeredDevice: OTHER_DEVICE } } });
    expect(staleLine(reopened, (then) => (clock - then > DAY ? "yesterday" : "today"))).toBe("Approved yesterday on Desk PC · confirm to send now");
    // Send now: the person's fresh Approve, from this paired device. Sent once, by the owner.
    await stale.answerPending("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(sends(stale, "pnd-seed-absent-write")).toBe(1));
    expect(stale.snapshot().activity.find((a) => a.id === "act-pnd-seed-absent-write")?.approvedBy).toBe("owner");

    clock = Date.now();
    const freshEngine = new FakeEngine({ stepMs: 5, now: () => clock, pending: approvedAgo(clock, DAY - 60_000) });
    const fresh = make({ engine: freshEngine, now: () => clock }).core;
    await vi.waitFor(() => expect(sends(fresh, "pnd-seed-absent-write")).toBe(1));
    expect(byIdOf(fresh, "pnd-seed-absent-write")?.reopened).toBeUndefined();
  });

  it("(c) a draft held over a day under Auto, or a standing approval, isn't sent: it waits for the person's Send now", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    // The app was asleep through the hold: a day passed before Auto's claim.
    engine.advancePendingClock(DAY + 60_000);
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.staleRule).toBe("auto"));
    expect(sends(core, "d-seed-1")).toBe(0);
    expect(itemOf(core, "d-seed-1")).toMatchObject({ status: "open" });
    expect(itemOf(core, "d-seed-1")?.carriedBy).toBeUndefined();
    expect(core.snapshot().drafts.find((d) => d.id === "d-seed-1")?.status).toBe("pending");
    await core.answerPending(itemOf(core, "d-seed-1")!.id, { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(sends(core, "d-seed-1")).toBe(1));
    expect(itemOf(core, "d-seed-1")?.staleRule).toBeUndefined();

    // A standing approval: the send says so, and nothing goes.
    await core.setSendMode(SLACK, "preapproved");
    const old = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    engine.advancePendingClock(DAY + 60_000);
    await expect(core.send(old)).resolves.toBe("stale");
    expect(sends(core, old)).toBe(0);
    expect(itemOf(core, old)?.staleRule).toBe("standing");
  });

  it("(c) a draft held over a day, then sent in Auto mode, needs the person's confirm even though they just pressed Send", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    // The gate held the draft for the person a day and a minute ago; they press Send only now.
    engine.advancePendingClock(DAY + 60_000);
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.staleRule).toBe("auto"));
    expect(sends(core, "d-seed-1")).toBe(0);
    expect(staleLine(itemOf(core, "d-seed-1")!, () => "")).toBe("Held over a day under Auto · confirm to send now");
    // Send now is the person's Approve: sent once, by the owner.
    await core.answerPending(itemOf(core, "d-seed-1")!.id, { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(sends(core, "d-seed-1")).toBe(1));
    expect(core.snapshot().activity.find((a) => a.id === "act-d-seed-1")?.approvedBy).toBe("owner");
  });

  it("(c) ages a send under a rule by the host's own clock: an app clock 10 h fast still finds a draft the host listed 30 h ago stale", async () => {
    let host = Date.now();
    const engine = new FakeEngine({ stepMs: 5, now: () => host });
    // The app's clock runs 10 h ahead of the host's: the draft it makes says so.
    const { core } = make({ engine, now: () => host + 10 * 60 * 60_000, settings: { sendModes: { [SLACK]: "preapproved" } } });
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    await vi.waitFor(() => expect(itemOf(core, id)?.status).toBe("open"));
    // The host listed it at its own time, whatever the app's draft said.
    expect(itemOf(core, id)?.createdAt).toBe(host);
    host += 30 * 60 * 60_000;
    // By the app's clock it is 20 h old; by the host's, 30 h. The host's decides: stale.
    await expect(core.send(id)).resolves.toBe("stale");
    expect(sends(core, id)).toBe(0);
    expect(itemOf(core, id)).toMatchObject({ status: "open", staleRule: "standing" });
    expect(itemOf(core, id)?.carriedBy).toBeUndefined();
  });

  it("(c) the reason a draft waits survives a relaunch, and Send says so at once instead of holding it again", async () => {
    vi.useFakeTimers();
    const engine = new FakeEngine({ stepMs: 5 });
    const host = new MemoryHostStore();
    const storage = new MemoryStorage();
    const first = make({ engine, host, storage, settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(first.core, "d-seed-1")?.status).toBe("open"));
    engine.advancePendingClock(DAY + 60_000);
    await expect(first.core.send("d-seed-1")).resolves.toBe("held");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(itemOf(first.core, "d-seed-1")?.staleRule).toBe("auto"));
    const id = itemOf(first.core, "d-seed-1")!.id;
    expect(host.load()?.staleRules).toEqual({ [id]: "auto" });
    // Pressing Send again doesn't hold it for another 10 seconds: it is stale, at once.
    const carry = vi.spyOn(engine.pending, "carry");
    await expect(first.core.send("d-seed-1")).resolves.toBe("stale");
    expect(carry).not.toHaveBeenCalled();
    first.core.dispose();

    const second = make({ engine, host, storage, settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(second.core, "d-seed-1")?.staleRule).toBe("auto"));
    expect(staleLine(itemOf(second.core, "d-seed-1")!, () => "")).toBe("Held over a day under Auto · confirm to send now");
    // Once the person decides it, the note goes, here and in the host's data.
    await second.core.answerPending(id, { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(sends(second.core, "d-seed-1")).toBe(1));
    expect(host.load()?.staleRules).toBeUndefined();
  });

  it("(b) a Discard after a rule's send is refused, here and from the terminal: never 'Discarded: nothing was sent'", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(core, "d-seed-1")?.status).toBe("open"));
    const id = itemOf(core, "d-seed-1")!.id;
    await core.send("d-seed-1");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(sends(core, "d-seed-1")).toBe(1));
    // The terminal, and another device, discard it after the send: refused.
    expect(engine.pending.dismissFrom(SURFACES[0]!, id)).toMatchObject({ ok: false, error: "already_carried" });
    expect(await engine.pending.answerFrom(OTHER_DEVICE, id, discard)).toMatchObject({ ok: false, error: "already_carried" });
    // This device's Discard, from a card it rendered before the send landed: refused too.
    await core.answerPending(id, discard);
    const item = byIdOf(core, id)!;
    expect(item).toMatchObject({ status: "open", sourceResolved: { how: "gate_decided" }, carriedBy: { rule: "auto" }, delivery: "Sent by Auto" });
    expect(item.dismissedBy).toBeUndefined();
    expect(decidedLine(item, core.snapshot().gateDevices) ?? "").not.toMatch(/Discarded|nothing was sent/);
    expect(sends(core, "d-seed-1")).toBe(1);
  });

  it("(c) fails closed on a host clock that reads earlier than the approval", async () => {
    const clock = Date.now();
    const engine = new FakeEngine({ stepMs: 5, now: () => clock, pending: approvedAgo(clock, -60_000) });
    const { core } = make({ engine, now: () => clock });
    await vi.waitFor(() => expect(byIdOf(core, "pnd-seed-absent-write")?.reopened?.reason).toBe("stale_approval"));
    await core.markPendingSeen();
    expect(sends(core, "pnd-seed-absent-write")).toBe(0);
  });

  it("(d) a fresh confirm from the terminal, the CLI or Remote gets not_gate, and nothing is sent", async () => {
    const clock = Date.now();
    const engine = new FakeEngine({ stepMs: 5, now: () => clock, pending: approvedAgo(clock, 2 * DAY) });
    const { core } = make({ engine, now: () => clock });
    await vi.waitFor(() => expect(byIdOf(core, "pnd-seed-absent-write")?.reopened?.reason).toBe("stale_approval"));
    for (const device of SURFACES) {
      expect(await engine.pending.answerFrom(device, "pnd-seed-absent-write", approve)).toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
    }
    await core.markPendingSeen();
    expect(byIdOf(core, "pnd-seed-absent-write")?.status).toBe("open");
    expect(sends(core, "pnd-seed-absent-write")).toBe(0);
  });

  it("(e) a relaunch never sends again: not what a rule sent, nor a stale approval", async () => {
    vi.useFakeTimers();
    const clock = Date.now();
    const engine = new FakeEngine({ stepMs: 5, pending: approvedAgo(clock, DAY + 60_000) });
    const host = new MemoryHostStore();
    const storage = new MemoryStorage();
    const first = make({ engine, host, storage, settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(itemOf(first.core, "d-seed-1")?.status).toBe("open"));
    await first.core.send("d-seed-1");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(sends(first.core, "d-seed-1")).toBe(1));
    await vi.waitFor(() => expect(byIdOf(first.core, "pnd-seed-absent-write")?.reopened).toBeTruthy());
    first.core.dispose();

    const carry = vi.spyOn(engine.pending, "carry");
    const second = make({ engine, host, storage });
    await vi.waitFor(() => expect(itemOf(second.core, "d-seed-1")?.carriedBy?.rule).toBe("auto"));
    await second.core.markPendingSeen();
    // The seed's copy of the draft goes, unsent; the stale approval waits for the person.
    expect(second.core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false);
    expect(sends(second.core, "d-seed-1") + sends(second.core, "pnd-seed-absent-write")).toBe(0);
    expect(carry).not.toHaveBeenCalled();
  });
});

describe("FakeCore Pending on you", () => {
  const byId = (core: FakeCore, id: string) => core.snapshot().pending.find((i) => i.id === id);

  it("follows the host's list: rlxd's sources, every status", async () => {
    const { core } = make({ engine: new FakeEngine({ stepMs: 5, pending: seedPending(Date.now()) }) });
    await vi.waitFor(() => expect(byId(core, "pnd-seed-board")).toBeTruthy());
    expect(new Set(core.snapshot().pending.map((i) => i.kind))).toEqual(new Set(["question", "blocked", "handover", "dialog", "approval"]));
    expect(byId(core, "pnd-seed-assumed")?.status).toBe("assumed");
  });

  it("lists a run's question, and answering it resumes the run and leaves Open", async () => {
    const { core, engine } = make({ seedRuns: true });
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.runId)).toBe(true));
    const question = core.snapshot().pending.find((i) => i.runId)!;
    expect(question).toMatchObject({ kind: "question", status: "open", title: "Triage my inbox and draft replies", ownerOnly: false });
    expect(question.text).toMatch(/clause 7/);
    await core.answerPending(question.id, { kind: "text", text: "Ask for a 30-day notice period" });
    expect(byId(core, question.id)).toMatchObject({ status: "answered", answer: "Ask for a 30-day notice period", answeredBy: "person", delivery: "Sent to the run, which picked up again" });
    const run = (await engine.runs()).find((r) => r.id === question.runId);
    expect(run?.state).not.toBe("needs-you");
  });

  it("dismisses a question whose run was cancelled: it was never answered by the person", async () => {
    const { core, engine } = make({ seedRuns: true });
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.runId)).toBe(true));
    const question = core.snapshot().pending.find((i) => i.runId)!;
    await engine.cancel(question.runId!);
    await vi.waitFor(() => expect(byId(core, question.id)?.status).toBe("dismissed"));
    expect(byId(core, question.id)?.answeredBy).toBeUndefined();
  });

  it("decides an approval only by an explicit choice: free text on an owner-only approval doesn't send", async () => {
    const { core } = make();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.draftId === "d-seed-1")).toBe(true));
    const item = core.snapshot().pending.find((i) => i.draftId === "d-seed-1")!;
    expect(item).toMatchObject({ kind: "approval", ownerOnly: true, topic: "sending", status: "open" });
    expect(item.draft).toMatchObject({ destination: "#launch", body: expect.stringMatching(/press kit/) });
    for (const text of ["wait, not yet", APPROVE_CHOICE, "yes send it"]) {
      await core.answerPending(item.id, { kind: "text", text });
    }
    expect(core.snapshot().drafts.map((d) => d.id)).toContain("d-seed-1");
    expect(core.snapshot().activity.some((a) => a.id === "act-d-seed-1")).toBe(false);
    expect(byId(core, item.id)).toMatchObject({ status: "open", note: "yes send it" });
    // A choice that isn't one of its decisions does nothing either.
    await core.answerPending(item.id, { kind: "choice", label: "Send it later" });
    expect(core.snapshot().drafts.map((d) => d.id)).toContain("d-seed-1");

    await core.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
    expect(core.snapshot().activity[0]).toMatchObject({ id: "act-d-seed-1", approvedBy: "owner" });
    expect(byId(core, item.id)).toMatchObject({ status: "answered", answer: APPROVE_CHOICE, delivery: "Approved: the app sends it to #launch" });

    const other = await core.createDraft(draftFor("Lena"));
    const otherItem = core.snapshot().pending.find((i) => i.draftId === other)!;
    await core.answerPending(otherItem.id, { kind: "choice", label: DISCARD_CHOICE });
    expect(core.snapshot().drafts.some((d) => d.id === other)).toBe(false);
    expect(byId(core, otherItem.id)).toMatchObject({ status: "answered", answer: DISCARD_CHOICE });
  });

  it("sends a write rlxd denied while the app was away from its drafted content, once the owner approves", async () => {
    const { core } = make({ engine: new FakeEngine({ stepMs: 5, pending: seedPending(Date.now()) }) });
    await vi.waitFor(() => expect(byId(core, "pnd-seed-absent-write")).toBeTruthy());
    await core.answerPending("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    expect(core.snapshot().activity[0]).toMatchObject({ id: "act-pnd-seed-absent-write", destination: "#launch", approvedBy: "owner" });
    expect(core.snapshot().activity[0]?.body).toMatch(/launch checklist/);
    expect(byId(core, "pnd-seed-absent-write")?.status).toBe("answered");
  });

  it("acts on another paired app device's Approve, and on a Discard from the terminal", async () => {
    const { core, engine } = make();
    const a = await core.createDraft(draftFor("Lena"));
    const b = await core.createDraft(draftFor("Ama"));
    const itemFor = (draftId: string) => core.snapshot().pending.find((i) => i.draftId === draftId)!;
    // Desk PC (another paired app) approves one; the TUI discards the other (a dismissal: only the app answers a send).
    await expect(engine.pending.approveFrom(OTHER_DEVICE, itemFor(a).id)).resolves.toMatchObject({ ok: true });
    expect(engine.pending.dismissFrom(ELSEWHERE.terminal, itemFor(b).id)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(core.snapshot().drafts.map((d) => d.id)).not.toContain(b));
    await vi.waitFor(() => expect(core.snapshot().activity[0]).toMatchObject({ id: `act-${a}`, destination: "Lena", approvedBy: "owner" }));
    expect(core.snapshot().activity.some((x) => x.id === `act-${b}`)).toBe(false);
    expect(decidedLine(itemFor(a), core.snapshot().gateDevices)).toBe("Approved on Desk PC");
    expect(itemFor(a).carriedBy).toMatchObject({ device: "Work laptop" });
    expect(decidedLine(itemFor(b), core.snapshot().gateDevices)).toBe("Discarded in the terminal");
  });

  it("never sends from a stale window what another surface discarded: the host's record decides", async () => {
    const { core, engine } = make();
    const id = await core.createDraft(draftFor("Lena"));
    const item = core.snapshot().pending.find((i) => i.draftId === id)!;
    // The TUI discards; this window still shows the item open and approves it.
    engine.pending.dismissFrom(ELSEWHERE.terminal, item.id);
    expect(core.snapshot().pending.find((i) => i.id === item.id)?.status).toBe("open");
    await core.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
    expect(core.snapshot().activity.some((a) => a.id === `act-${id}`)).toBe(false);
    expect(core.snapshot().drafts.some((d) => d.id === id)).toBe(false);
    expect(byId(core, item.id)).toMatchObject({ status: "dismissed", dismissedBy: "person", answeredDevice: { surface: "tui" } });
    // The same holds from the Approvals screen, and for another app device's Discard.
    const other = await core.createDraft(draftFor("Ama"));
    const otherItem = core.snapshot().pending.find((i) => i.draftId === other)!;
    void engine.pending.answerFrom(OTHER_DEVICE, otherItem.id, { kind: "choice", label: DISCARD_CHOICE });
    await core.approveAndSend(other);
    expect(core.snapshot().activity.some((a) => a.id === `act-${other}`)).toBe(false);
    expect(byId(core, otherItem.id)).toMatchObject({ status: "answered", answer: DISCARD_CHOICE, answeredDevice: OTHER_DEVICE });
  });

  it("sends a denied write another paired app device approved, once, through the one gate", async () => {
    const { core, engine } = make({ engine: new FakeEngine({ stepMs: 5, pending: seedPending(Date.now()) }) });
    await vi.waitFor(() => expect(byId(core, "pnd-seed-absent-write")?.status).toBe("open"));
    await engine.pending.approveFrom(OTHER_DEVICE, "pnd-seed-absent-write");
    await vi.waitFor(() => expect(core.snapshot().activity[0]).toMatchObject({ id: "act-pnd-seed-absent-write", approvedBy: "owner" }));
    // Re-reads never send it twice.
    await core.markPendingSeen();
    engine.addPendingItem();
    await vi.waitFor(() => expect(core.snapshot().pending.length).toBeGreaterThan(8));
    expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1);
  });

  it("lets a discard made elsewhere during Auto's hold win: nothing is sent", async () => {
    vi.useFakeTimers();
    const { core, engine } = make({ settings: { sendModes: { [SLACK]: "auto" } } });
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.draftId === "d-seed-1")).toBe(true));
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    const item = core.snapshot().pending.find((i) => i.draftId === "d-seed-1")!;
    engine.pending.dismissFrom(ELSEWHERE.terminal, item.id);
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false));
    expect(core.snapshot().activity.some((a) => a.id === "act-d-seed-1")).toBe(false);
  });

  it("never dismisses an approval: a send is decided only by Approve or Discard", async () => {
    const { core } = make();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.draftId === "d-seed-1")).toBe(true));
    const item = core.snapshot().pending.find((i) => i.draftId === "d-seed-1")!;
    await core.dismissPending(item.id);
    expect(byId(core, item.id)?.status).toBe("open");
    expect(core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(true);
  });

  it("normalises the host's items: an approval or a topic-less item is owner-only, and never shown as assumed", async () => {
    const at = (id: string, seq: number, patch: Partial<PendingItem>): PendingItem => ({
      id,
      seq,
      asker: "coder",
      kind: "question",
      title: id,
      text: "?",
      suggested: [{ label: "Yes" }, { label: "No" }],
      ownerOnly: false,
      createdAt: 0,
      status: "open",
      ...patch,
    });
    const engine = new FakeEngine({
      stepMs: 5,
      seed: false,
      pending: [
        at("approval", 1, { kind: "approval", topic: "preference", suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] }),
        at("untopical", 2, {}),
        at("bad-assume", 3, { topic: "release", status: "assumed", answer: "Yes", answeredBy: "manager-assumed", answeredAt: 1 }),
      ],
    });
    const { core } = make({ engine });
    // The host's three, plus the approval for the draft this core's gate holds (d-seed-1).
    await vi.waitFor(() => expect(core.snapshot().pending).toHaveLength(4));
    expect(core.snapshot().pending.every((i) => i.ownerOnly)).toBe(true);
    expect(byId(core, "bad-assume")).toMatchObject({ status: "open" });
    expect(byId(core, "bad-assume")?.answeredBy).toBeUndefined();
  });

  it("lets the owner confirm or change what the manager assumed; owner-only items stay open", async () => {
    const at = (id: string, patch: Partial<PendingItem> = {}): PendingItem => ({
      id,
      seq: 0,
      asker: "coder",
      kind: "question",
      title: "Theme",
      text: "Dark or light?",
      suggested: [{ label: "Dark" }, { label: "Light" }],
      topic: "preference",
      ownerOnly: false,
      createdAt: 0,
      assumeAfter: 2_000,
      status: "open",
      ...patch,
    });
    let clock = 1_000;
    const engine = new FakeEngine({ stepMs: 5, seed: false, now: () => clock, pending: [at("a", { seq: 1 }), at("b", { seq: 2 }), at("merge", { seq: 3, topic: "merge-to-main", text: "Merge to main?" })] });
    const { core } = make({ engine, now: () => clock });
    clock = 5_000;
    expect(engine.assumeDue()).toBe(2);
    await vi.waitFor(() => expect(byId(core, "a")?.status).toBe("assumed"));
    expect(byId(core, "a")).toMatchObject({ answer: "Dark", answeredBy: "manager-assumed" });
    expect(byId(core, "merge")?.status).toBe("open");

    await core.answerPending("a", { kind: "choice", label: "Light" });
    expect(byId(core, "a")).toMatchObject({ status: "answered", answer: "Light", previousAnswer: "Dark", answeredBy: "person", changed: true });
    await core.confirmAssumed("b");
    expect(byId(core, "b")).toMatchObject({ status: "answered", answer: "Dark", answeredBy: "manager-assumed", confirmed: true });
  });

  it("holds every draft as an owner-only approval item, closed when it's sent or discarded", async () => {
    const { core } = make();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.draftId === "d-seed-1")).toBe(true));
    const seeded = core.snapshot().pending.find((i) => i.draftId === "d-seed-1");
    expect(seeded).toMatchObject({ kind: "approval", status: "open", ownerOnly: true });
    const id = await core.createDraft(draftFor("Lena"));
    const added = core.snapshot().pending.find((i) => i.draftId === id);
    expect(added?.seq).toBeGreaterThan(seeded?.seq ?? 0);
    await core.approveAndSend("d-seed-1");
    await core.discardDraft(id);
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.draftId === id)?.answer).toBe(DISCARD_CHOICE));
    expect(core.snapshot().pending.find((i) => i.draftId === "d-seed-1")).toMatchObject({ status: "answered", answer: APPROVE_CHOICE });
  });

  it("closes a draft's item even when the draft is decided before its item arrives", async () => {
    const { core } = make();
    const id = await core.createDraft(draftFor("Lena"));
    // An immediate send, before anything re-reads the list: the item still closes.
    await core.send(id).catch(() => "refused");
    await core.approveAndSend(id);
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.draftId === id)?.status).toBe("answered"));
  });

  it("drives the unread dot from one last-seen marker: seen, open, another device, mute and the off switch", async () => {
    const { core, engine } = make();
    const unread = () => pendingUnread(core.snapshot().pending, core.snapshot().pendingMarker);
    const draft = () => core.createDraft(draftFor("Lena"));
    await vi.waitFor(() => expect(unread()).toBe(true));
    await core.markPendingSeen();
    expect(unread()).toBe(false);
    expect(await engine.pending.seen()).toBe(core.snapshot().pendingMarker.seen);
    await draft();
    expect(unread()).toBe(true);
    // Opening the section clears it, and items added while it's open never light it.
    core.view({ kind: "pending" });
    expect(unread()).toBe(false);
    await draft();
    expect(unread()).toBe(false);
    core.view(null);
    // Another device opening the section clears it here too.
    engine.addPendingItem();
    await vi.waitFor(() => expect(unread()).toBe(true));
    engine.openPendingElsewhere();
    await vi.waitFor(() => expect(unread()).toBe(false));
    // Muted: no dot, and the list still has the item; unmuted, the next new item lights it.
    await core.setPendingMuted(true);
    await expect(engine.hostSettings()).resolves.toMatchObject({ pendingMuted: true });
    await draft();
    expect(unread()).toBe(false);
    expect(core.snapshot().pending.filter((i) => i.status === "open").length).toBeGreaterThan(0);
    await core.setPendingMuted(false);
    expect(unread()).toBe(true);
    await core.setPendingEnabled(false);
    await expect(engine.hostSettings()).resolves.toMatchObject({ pendingOn: false });
    expect(unread()).toBe(false);
  });
});
