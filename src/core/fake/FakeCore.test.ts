import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeEngine } from "../../engine/fake/FakeEngine.ts";
import { DEFAULT_WIDGETS, type Settings } from "../../state/model.ts";
import { DEVICE_STORAGE_KEY, DeviceStore, LEGACY_SETTINGS_KEY, migrateLegacySettings, type DeviceStorage } from "../device.ts";
import { MemoryDashboards } from "./dashboards.ts";
import { MemoryHostStore, type HostStore } from "../host.ts";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../widgetExamples.ts";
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
  engine?: FakeEngine;
  storage?: MemoryStorage;
  device?: DeviceStore;
  host?: HostStore;
  settings?: Partial<Settings>;
  dashboards?: MemoryDashboards;
  now?: () => number;
}

/** The core's dashboards, once it has read them (and moved the old Dashboard in). */
async function dashboardsOf(core: FakeCore) {
  await vi.waitFor(() => expect(core.snapshot().dashboards?.migrated).toBe(true));
  return core.snapshot().dashboards!;
}

function make({ engine = new FakeEngine({ stepMs: 5, seed: false }), storage = new MemoryStorage(), device, host = new MemoryHostStore(), ...rest }: MakeOptions = {}) {
  const deviceStore = device ?? new DeviceStore(storage);
  const core = new FakeCore({ engine, device: deviceStore, host, ...rest });
  cores.push(core);
  return { engine, storage, device: deviceStore, host, core };
}

const stored = (storage: MemoryStorage, key: string) => JSON.parse(storage.getItem(key) ?? "{}") as Record<string, unknown> & { settings?: Record<string, unknown> };

describe("FakeCore storage: the host's settings and this device's", () => {
  it("keeps only device-local settings in this device's storage, whatever else changes", async () => {
    const { core, storage, host } = make();
    await core.updateSettings({ mode: "light", family: "solarized" });
    await core.updateSettings({ engineHome: "/tmp/rlx-sandbox-test" });
    const main = (await dashboardsOf(core)).dashboards[0]!;
    await core.applyDashboards({ op: "add_widget", dashboard_id: main.id, widget: { kind: "builtin", type: "clock" } });

    expect([...storage.items.keys()]).toEqual([DEVICE_STORAGE_KEY]);
    expect(stored(storage, DEVICE_STORAGE_KEY)).toEqual({ engineHome: "/tmp/rlx-sandbox-test", terminalFont: "", terminalFontSize: 13 });
    // The host has the rest; the dashboards are the dashboards store's.
    expect(host.load()?.settings).toMatchObject({ mode: "light", family: "solarized" });
    expect(host.load()?.settings).not.toHaveProperty("engineHome");
  });

  it("survives a relaunch: the host keeps the theme, the store the dashboards; the device keeps its own", async () => {
    const storage = new MemoryStorage();
    const host = new MemoryHostStore();
    const dashboards = new MemoryDashboards();
    const first = make({ storage, host, dashboards });
    await first.core.updateSettings({ mode: "light", accent: { kind: "preset", id: "violet" }, density: "compact", engineHome: "~/.rlx-sandbox-2" });
    const main = (await dashboardsOf(first.core)).dashboards[0]!;
    const { id } = await first.core.applyDashboards({ op: "add_widget", dashboard_id: main.id, widget: { kind: "builtin", type: "stopwatch" } });
    first.core.dispose();

    const { core } = make({ storage, host, dashboards });
    expect(core.snapshot().settings).toMatchObject({ mode: "light", accent: { kind: "preset", id: "violet" }, density: "compact", engineHome: "~/.rlx-sandbox-2" });
    const view = await dashboardsOf(core);
    expect(view.dashboards).toHaveLength(1);
    expect(view.dashboards[0]?.placements.map((p) => p.widget_id)).toContain(id);
  });

  it("persists the preview's fake host in the browser's storage, under its own key", async () => {
    const storage = new MemoryStorage();
    const { core } = make({ storage, host: new LocalHostStore(storage) });
    await core.updateSettings({ family: "catppuccin" });
    expect(stored(storage, FAKE_HOST_STORAGE_KEY)).toMatchObject({ settings: { family: "catppuccin" } });
    expect(new LocalHostStore(storage).load()?.settings.family).toBe("catppuccin");
  });

  it("shares one DeviceStore between cores: a device setting changed in one shows in the other", async () => {
    const device = new DeviceStore(new MemoryStorage());
    const a = make({ device });
    const b = make({ device });
    await a.core.updateSettings({ engineHome: "~/.rlx-sandbox-2" });
    expect(b.core.snapshot().settings.engineHome).toBe("~/.rlx-sandbox-2");
  });
});

describe("the developer pivot keeps the owner's settings (same storage keys)", () => {
  /** What the general-user app had stored under the same two keys, before the pivot. */
  function seedPrePivot(storage: MemoryStorage): void {
    storage.setItem(
      FAKE_HOST_STORAGE_KEY,
      JSON.stringify({
        settings: {
          agentName: "Kai",
          ownerName: "Ana Li",
          family: "catppuccin",
          mode: "light",
          accent: { kind: "preset", id: "violet" },
          density: "compact",
          sendModes: { "claude.ai Slack": "preapproved" },
          keySenders: ["Board Office"],
          widgets: [
            { id: "w-slack", type: "slack", agentId: "slack-agent" },
            { id: "w-clock", type: "clock" },
            { id: "w-linear", type: "generic", connector: "claude.ai Linear" },
            { id: "w-prs", type: "declarative", spec: OPEN_PRS_SPEC },
            { id: "w-html", type: "agent", title: "Repo chart", html: "<p>chart</p>", spec: OPEN_PRS_SPEC },
            { id: "w-ask", type: "ask" },
          ],
          connectorAccounts: { "claude.ai Slack": { account: "slot-1" } },
        },
        agents: [{ id: "start-of-day", name: "Start of day", jobId: "job-start-of-day" }],
        staleRules: { "p-1": "auto" },
        migratedFrom: LEGACY_SETTINGS_KEY,
      }),
    );
    storage.setItem(DEVICE_STORAGE_KEY, JSON.stringify({ onboarded: true, devMode: true, engineHome: "~/.rlx-sandbox-2", notifications: false }));
  }

  /** One launch, in main.tsx's order: the device store, the host (migrating first), then the core. */
  function launch(storage: MemoryStorage) {
    const device = new DeviceStore(storage);
    const core = new FakeCore({ engine: new FakeEngine({ stepMs: 5, seed: false }), device, host: openFakeHost(storage, device) });
    cores.push(core);
    return core;
  }

  it("reads the theme and the engine home from the keys the old app wrote, and the old Developer-mode key harmlessly", () => {
    const storage = new MemoryStorage();
    seedPrePivot(storage);
    const { settings } = launch(storage).snapshot();
    expect(settings).toMatchObject({
      family: "catppuccin",
      mode: "light",
      accent: { kind: "preset", id: "violet" },
      density: "compact",
      engineHome: "~/.rlx-sandbox-2",
    });
    // Developer is always on now: the stored switch is neither read into the settings nor dropped.
    expect(settings).not.toHaveProperty("devMode");
    // The Dashboard shows the kept kinds, in their order; the rest is never shown.
    expect(settings.widgets.map((w) => w.id)).toEqual(["w-clock", "w-prs", "w-ask"]);
  });

  it("writes back everything else it found: the old app's settings, agents and widgets, and this device's keys", async () => {
    const storage = new MemoryStorage();
    seedPrePivot(storage);
    const core = launch(storage);
    await core.updateSettings({ mode: "dark", engineHome: "~/.rlx-sandbox-3" });
    const main = (await dashboardsOf(core)).dashboards[0]!;
    await core.applyDashboards({ op: "move_widget", dashboard_id: main.id, widget_id: main.placements[1]!.widget_id, to: 0 });

    const host = stored(storage, FAKE_HOST_STORAGE_KEY);
    expect(host.settings).toMatchObject({ agentName: "Kai", ownerName: "Ana Li", mode: "dark", family: "catppuccin", sendModes: { "claude.ai Slack": "preapproved" }, keySenders: ["Board Office"] });
    expect(host.settings?.connectorAccounts).toEqual({ "claude.ai Slack": { account: "slot-1" } });
    expect(host).toMatchObject({ agents: [{ id: "start-of-day" }], staleRules: { "p-1": "auto" }, migratedFrom: LEGACY_SETTINGS_KEY });
    // The old Dashboard's entry exactly as it was: the dashboards store has its widgets now.
    expect(((host.settings?.widgets ?? []) as { id: string }[]).map((w) => w.id)).toEqual(["w-slack", "w-clock", "w-linear", "w-prs", "w-html", "w-ask"]);
    expect(stored(storage, DEVICE_STORAGE_KEY)).toEqual({ onboarded: true, devMode: true, engineHome: "~/.rlx-sandbox-3", notifications: false, terminalFont: "", terminalFontSize: 13 });

    // And a relaunch reads the same.
    core.dispose();
    expect(launch(storage).snapshot().settings).toMatchObject({ family: "catppuccin", mode: "dark", density: "compact", engineHome: "~/.rlx-sandbox-3" });
  });
});

describe("rc's pre-seam key (rlx.settings.v1) still migrates once", () => {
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
      widgets: [{ id: "w-slack", type: "slack" }, { id: "w-clock", type: "clock" }, { id: "w-linear", type: "generic", connector: "Linear" }],
      agents: [
        rcAgent("meetings-agent", "Meetings agent", ["Google Calendar", "Meet transcripts (Google Drive)"], { state: "paused" }),
        rcAgent("start-of-day", "Start of day", ["Google Calendar", "Gmail", "Slack"], { role: "briefing" }),
        rcAgent("my-own", "My own", ["Slack"]),
      ],
    });
  }

  function launch(storage: MemoryStorage, host: (device: DeviceStore) => HostStore = (device) => openFakeHost(storage, device)) {
    const device = new DeviceStore(storage);
    const core = new FakeCore({ engine: new FakeEngine({ stepMs: 5, seed: false }), device, host: host(device) });
    cores.push(core);
    return core;
  }

  it("moves the device keys to the device and the rest to the host, connectors as ids, then removes the old key", async () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    const host = new MemoryHostStore();
    const device = new DeviceStore(storage);
    expect(migrateLegacySettings(storage, device, host)).toBe(true);
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(stored(storage, DEVICE_STORAGE_KEY)).toEqual({ onboarded: true, devMode: true, engineHome: "~/.rlx-sandbox-2", terminalFont: "", terminalFontSize: 13 });
    expect(host.load()?.settings).not.toHaveProperty("devMode");
    expect(host.load()?.settings).toMatchObject({ agentName: "Kai", sendModes: { "claude.ai Slack": "preapproved" } });
    expect(host.load()?.agents).toMatchObject([
      { id: "meetings-agent", jobId: "job-meetings-agent", state: "paused", connectors: ["claude.ai Google Calendar", "claude.ai Google Drive"] },
      { id: "start-of-day", jobId: "job-start-of-day", connectors: ["claude.ai Google Calendar", "claude.ai Gmail", "claude.ai Slack"] },
      { id: "my-own", jobId: "job-my-own" },
    ]);

    const { core } = make({ storage, device, host });
    expect(core.snapshot().settings).toMatchObject({ mode: "light", engineHome: "~/.rlx-sandbox-2" });
    expect(core.snapshot().settings.widgets.map((w) => w.id)).toEqual(["w-clock"]);
    expect(((host.load()?.settings.widgets ?? []) as unknown as { id: string; connector?: string }[]).find((w) => w.id === "w-linear")?.connector).toBe("claude.ai Linear");

    // Once: what changed since stays, and the old key is gone, so nothing migrates again.
    await core.updateSettings({ mode: "dark" });
    core.dispose();
    const again = new DeviceStore(storage);
    expect(migrateLegacySettings(storage, again, host)).toBe(false);
    expect(make({ storage, device: again, host }).core.snapshot().settings.mode).toBe("dark");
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
    expect(host.load()?.settings).toMatchObject({ mode: "light", agentName: "Kai" });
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
    expect(core.snapshot().settings).toMatchObject({ mode: "light", engineHome: "~/.rlx-sandbox-2" });
    expect(host.load()?.agents).toMatchObject([{ id: "meetings-agent", state: "paused" }, { id: "start-of-day" }, { id: "my-own" }]);
  });

  it("in main.tsx's launch order, a host write that fails once never costs rc's data", () => {
    const storage = new MemoryStorage();
    storage.setItem(LEGACY_SETTINGS_KEY, rcSettings());
    storage.failOnce.add(FAKE_HOST_STORAGE_KEY);

    // Launch 1: the migration's host write throws; this launch runs on rc's data, in memory.
    const first = launch(storage);
    expect(first.snapshot().settings).toMatchObject({ mode: "light" });
    expect(storage.getItem(FAKE_HOST_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).not.toBeNull();
    first.dispose();

    // Launch 2, healthy: it migrates fully, and the old key goes.
    const second = launch(storage);
    expect(second.snapshot().settings).toMatchObject({ mode: "light", engineHome: "~/.rlx-sandbox-2" });
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
    expect(stored(storage, FAKE_HOST_STORAGE_KEY)).toMatchObject({ migratedFrom: LEGACY_SETTINGS_KEY, settings: { agentName: "Kai" }, agents: [{ id: "meetings-agent" }, { id: "start-of-day" }, { id: "my-own" }] });

    // Launch 3: the owner's own changes stay.
    void second.updateSettings({ family: "solarized" });
    second.dispose();
    expect(launch(storage).snapshot().settings.family).toBe("solarized");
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
    expect(stored(storage, FAKE_HOST_STORAGE_KEY)).toMatchObject({ settings: { mode: "dark" } });
    first.dispose();

    const second = launch(storage);
    expect(second.snapshot().settings).toMatchObject({ mode: "light" });
    expect(stored(storage, FAKE_HOST_STORAGE_KEY)).toMatchObject({ settings: { agentName: "Kai" }, agents: [{ id: "meetings-agent" }, { id: "start-of-day" }, { id: "my-own" }] });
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
    expect(device.get()).toEqual({ engineHome: "", terminalFont: "", terminalFontSize: 13 });
    expect(storage.getItem(LEGACY_SETTINGS_KEY)).toBeNull();
  });
});

describe("FakeCore widget data jobs", () => {
  const prs = DEFAULT_WIDGETS.find((w) => w.type === "declarative")!;

  it("runs a watched declarative widget's pinned read on its account, with no model turn", async () => {
    const { core, engine } = make();
    const pinned = { ...prs, account: { kind: "pinned" as const, account: "slot-1" } };
    const off = core.watchWidget(pinned);
    await vi.waitFor(() => expect(core.snapshot().widgetData[prs.id]).toMatchObject({ status: "ok", data: expect.objectContaining({ items: expect.any(Array) }) }));
    const run = (await engine.runs()).find((r) => r.kind === "widget_refresh");
    expect(run).toMatchObject({ account: { kind: "pinned", account: "slot-1" } });
    expect((await engine.getRun(run?.id ?? ""))?.status).toBe("done");
    off();
  });

  it("uses Auto when a widget pins no account, and refreshes on demand", async () => {
    const { core, engine } = make();
    const off = core.watchWidget(prs);
    await vi.waitFor(() => expect(core.snapshot().widgetData[prs.id]?.status).toBe("ok"));
    await core.refreshWidget(prs.id);
    expect(core.snapshot().widgetData[prs.id]?.status).toBe("refreshing");
    await vi.waitFor(() => expect(core.snapshot().widgetData[prs.id]?.status).toBe("ok"));
    const refreshes = (await engine.runs()).filter((r) => r.kind === "widget_refresh");
    expect(refreshes).toHaveLength(2);
    expect(refreshes.every((r) => r.account?.kind === "auto")).toBe(true);
    off();
  });

  it("keeps the last good data through a refresh, and stops the job when the last watcher leaves, cancelling a refresh in flight", async () => {
    const { core, engine } = make();
    const refreshes = async () => (await engine.runs()).filter((r) => r.kind === "widget_refresh");
    const first = core.watchWidget(prs);
    await vi.waitFor(() => expect(core.snapshot().widgetData[prs.id]?.status).toBe("ok"));
    const second = core.watchWidget(prs);
    await core.refreshWidget(prs.id);
    expect(core.snapshot().widgetData[prs.id]).toMatchObject({ status: "refreshing", data: expect.objectContaining({ items: expect.any(Array) }) });
    first();
    expect(core.snapshot().widgetData[prs.id]).toBeDefined();
    await vi.waitFor(async () => expect(await refreshes()).toHaveLength(2));
    second();
    await vi.waitFor(async () => expect((await refreshes()).map((r) => r.state)).toContain("failed"));
    expect(core.snapshot().widgetData[prs.id]).toBeUndefined();
  });

  it("refuses a spec that shows an agent's output: rlx.app has no agents of its own now", async () => {
    const notes = EXAMPLE_SPECS.find((s) => s.source.kind === "agent")!;
    const kept = { id: "w-notes", type: "declarative" as const, spec: notes };
    const { core, engine } = make({ settings: { widgets: [kept] } });
    await expect(core.applyDashboards({ op: "add_widget", widget: { kind: "declarative", spec: notes } })).rejects.toThrow(/agent's output/);
    const off = core.watchWidget(kept);
    await vi.waitFor(() => expect(core.snapshot().widgetData[kept.id]?.status).toBe("error"));
    expect(core.snapshot().widgetProblems[kept.id]).toMatch(/must read a connector/);
    expect(await engine.runs()).toEqual([]);
    off();
  });

  it("stops following the engine once disposed", async () => {
    const { core } = make();
    const before = core.snapshot();
    core.dispose();
    await core.updateSettings({ mode: "light" });
    expect(core.watchWidget(prs)).toBeTypeOf("function");
    await new Promise((r) => setTimeout(r, 40));
    expect(core.snapshot()).toBe(before);
  });
});

describe("pushed widgets", () => {
  const pushed = (mode: "silent" | "loud") => {
    const { refresh: _refresh, ...rest } = structuredClone(OPEN_PRS_SPEC);
    return { ...rest, mode, title: `Builds (${mode})`, source: { kind: "pushed" as const } };
  };

  it("pass the core's gate with no connector to check, and a loud one notifies once per new push", async () => {
    const dashboards = new MemoryDashboards({ seed: { migrated: true } });
    const { core } = make({ dashboards, settings: { widgets: [] } });
    await dashboardsOf(core);
    const maker = "agent:prj_a.coder-1" as const;
    const loud = dashboards.applyAs({ op: "add_widget", widget: { kind: "declarative", spec: pushed("loud") } }, maker).id as string;
    const quiet = dashboards.applyAs({ op: "add_widget", widget: { kind: "declarative", spec: pushed("silent") } }, maker).id as string;
    await vi.waitFor(() => expect(core.snapshot().dashboards?.widgets).toHaveLength(2));
    expect(core.snapshot().widgetProblems).toEqual({});
    dashboards.applyAs({ op: "push_data", id: loud, data: { items: [] } }, maker);
    dashboards.applyAs({ op: "push_data", id: quiet, data: { items: [] } }, maker);
    await vi.waitFor(() => expect(core.snapshot().notices.map((n) => n.title)).toEqual(["Builds (loud)"]));
    // Its link opens only while its pushed data shows it.
    expect(await core.openLink(loud, "https://github.com/o/r/pull/1")).toBe(false);
  });
});
