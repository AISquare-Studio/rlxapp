import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import srcTauriSession from "../../src-tauri/src/session.rs?raw";
import { PREVIEW_POLICIES } from "../platform/previewPolicy.ts";
import type { WidgetPolicy } from "../platform/widgetHost.ts";
import { DEVICE_SESSIONS_KEY, DEVICE_STORAGE_KEY, DeviceStore, cleanSessions } from "./device.ts";
import { FAKE_SSH_HOSTS, FakeSsh } from "./fake/FakeSsh.ts";
import { fakeHosts } from "./fake/hosts.ts";
import { MemoryHostStore, type HostStore } from "./host.ts";
import { DEFAULT_SSH_PORT, LOCAL, RECENT_LIMIT, SUPPORTED_PROTOCOLS, SessionController, targetKey, type SessionTarget, type SshTarget } from "./sessions.ts";

const PASSWORD = "correct horse battery staple";

function target(host: string, username = "sam", port = DEFAULT_SSH_PORT): SshTarget {
  return { host, port, username };
}

/** A window's sessions over the fake hosts, each host's store in memory (seedable). */
function setup(seeds: Record<string, HostStore> = {}) {
  const device = new DeviceStore(localStorage);
  const ssh = new FakeSsh({ stepMs: 0 });
  const stores = new Map<string, HostStore>(Object.entries(seeds));
  const store = (t: SessionTarget) => {
    const key = targetKey(t);
    if (!stores.has(key)) stores.set(key, new MemoryHostStore());
    return stores.get(key)!;
  };
  const sessions = new SessionController({ device, transport: ssh, open: fakeHosts({ storage: localStorage, device, ssh, store }), now: () => 1_700_000_000_000 });
  const step = () => sessions.snapshot().connect.step;
  const until = (name: string) => vi.waitFor(() => expect(step()).toBe(name));
  return { device, ssh, sessions, step, until, stores };
}

/** Everything this device and the window keep: storage, and the sessions' snapshot. */
function everythingKept(sessions: SessionController): string {
  const stored = Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`);
  const { current, ...rest } = sessions.snapshot();
  return JSON.stringify({ stored, rest, current: { key: current.key, target: current.target, label: current.label } });
}

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("sessions: the four outcomes of connecting", () => {
  it("1. supported: connects and shows that host", async () => {
    const { sessions, step } = setup();
    await sessions.connect(target("devbox"));
    expect(step()).toBe("idle");
    expect(sessions.snapshot().current).toMatchObject({ key: "ssh:sam@devbox:22", label: "sam@devbox", target: { kind: "ssh", host: "devbox" } });
  });

  it("2. unsupported: says so, and upgrades on the host only when asked", async () => {
    const { sessions, until } = setup();
    const done = sessions.connect(target("legacy"));
    await until("unsupported");
    expect(sessions.snapshot().connect).toMatchObject({ step: "unsupported", version: "0.9.2" });
    expect(sessions.snapshot().current.key).toBe("local");
    const pct: number[] = [];
    const off = sessions.subscribe(() => {
      const c = sessions.snapshot().connect;
      if (c.step === "upgrading") pct.push(c.pct);
    });
    await sessions.upgradeOnHost();
    await done;
    off();
    expect(pct.at(-1)).toBe(100);
    expect(sessions.snapshot().current.key).toBe("ssh:sam@legacy:22");
  });

  it("3. installed but stopped: starts it with progress, and never shows an error", async () => {
    const { sessions } = setup();
    const steps: string[] = [];
    const pct: number[] = [];
    const off = sessions.subscribe(() => {
      const c = sessions.snapshot().connect;
      steps.push(c.step);
      if (c.step === "starting") pct.push(c.pct);
    });
    await sessions.connect(target("sleepy"));
    off();
    expect(steps).toContain("starting");
    expect(steps).not.toContain("failed");
    expect([...new Set(pct)]).toEqual([0, 25, 50, 75, 100]);
    expect(sessions.snapshot().current.key).toBe("ssh:sam@sleepy:22");
  });

  it("4. not found: says so and stays where it was", async () => {
    const { sessions, step } = setup();
    await sessions.connect(target("bare"));
    expect(sessions.snapshot().connect).toMatchObject({ step: "not-found", target: { host: "bare" } });
    expect(sessions.snapshot().current.key).toBe("local");
    await sessions.cancelConnect();
    expect(step()).toBe("idle");
  });
});

describe("sessions: SSH auth", () => {
  it("asks for the password every time, and nothing ever stores it", async () => {
    const { sessions, until } = setup();
    // A new host: confirm its key, then the password (no agent, key or config signs in).
    let done = sessions.connect(target("newbox"), { saveAs: { name: "" } });
    await until("host-key");
    await sessions.acceptHostKey();
    await until("password");
    await sessions.submitPassword("wrong");
    await vi.waitFor(() => expect(sessions.snapshot().connect).toMatchObject({ step: "password", retry: true }));
    await sessions.submitPassword(PASSWORD);
    await done;
    expect(sessions.snapshot().current.key).toBe("ssh:sam@newbox:22");
    expect(sessions.snapshot().profiles).toEqual([expect.objectContaining({ name: "sam@newbox", host: "newbox", port: 22, username: "sam" })]);

    // Back to Local, then the saved profile again: the key is known now, the password is asked again.
    await sessions.openLocal();
    const profile = sessions.snapshot().profiles[0]!;
    done = sessions.connect(profile, { label: profile.name });
    await until("password");
    await sessions.submitPassword(PASSWORD);
    await done;
    expect(sessions.snapshot().current.key).toBe("ssh:sam@newbox:22");

    expect(everythingKept(sessions)).not.toContain(PASSWORD);
    expect(everythingKept(sessions)).not.toMatch(/password/i);
  });

  it("the profile store keeps only host, port, username and a name, whatever it's handed", () => {
    const device = new DeviceStore(localStorage);
    const handed = { profiles: [{ id: "p1", name: "box", host: "box", port: 22, username: "sam", password: PASSWORD }], recent: [] };
    device.saveSessions(handed as never);
    const stored = localStorage.getItem(DEVICE_SESSIONS_KEY) ?? "";
    expect(stored).not.toContain(PASSWORD);
    expect(JSON.parse(stored).profiles).toEqual([{ id: "p1", name: "box", host: "box", port: 22, username: "sam" }]);
    expect(cleanSessions({ profiles: [{ id: "p", host: "h", username: "u", port: 99999 }] }).profiles[0]?.port).toBe(DEFAULT_SSH_PORT);
  });

  it("confirms a new host key, and warns on a changed one; cancelling trusts nothing", async () => {
    const { sessions, until, ssh, step } = setup();
    let done = sessions.connect(target("newbox"));
    await until("host-key");
    expect(sessions.snapshot().connect).toMatchObject({ check: { kind: "new" } });
    await sessions.cancelConnect();
    await done;
    expect(step()).toBe("idle");
    expect(await ssh.hostKey(target("newbox"))).toMatchObject({ kind: "new" });

    done = sessions.connect(target("rekeyed"));
    await until("host-key");
    expect(sessions.snapshot().connect).toMatchObject({ check: { kind: "changed", fingerprint: FAKE_SSH_HOSTS.rekeyed!.fingerprint } });
    await sessions.acceptHostKey();
    await until("password");
    await sessions.submitPassword(PASSWORD);
    await done;
    expect(sessions.snapshot().current.key).toBe("ssh:sam@rekeyed:22");
  });

  it("keys trust by host and port: trusting devbox on 22 doesn't trust it on 2222", async () => {
    const { sessions, ssh } = setup();
    await sessions.connect(target("devbox"));
    expect(sessions.snapshot().current.key).toBe("ssh:sam@devbox:22");
    expect(await ssh.hostKey(target("devbox", "sam", 2222))).toMatchObject({ kind: "new" });
    expect(await ssh.hostKey(target("devbox", "sam", 22))).toEqual({ kind: "known" });
  });

  it("uses ssh-agent, keys and config entries without asking for a password", async () => {
    const { sessions } = setup();
    const steps = new Set<string>();
    const off = sessions.subscribe(() => steps.add(sessions.snapshot().connect.step));
    for (const host of ["devbox", "legacy", "sleepy"]) {
      await sessions.openLocal();
      void sessions.connect(target(host));
      await vi.waitFor(() => expect(["idle", "unsupported"]).toContain(sessions.snapshot().connect.step));
      await sessions.cancelConnect();
    }
    off();
    expect(steps.has("password")).toBe(false);
  });
});

describe("sessions: host settings follow the session, device settings don't", () => {
  it("switches the theme with the host, and keeps this device's own settings", async () => {
    const devbox = new MemoryHostStore({ settings: { family: "catppuccin", mode: "light", agentName: "Ada" }, agents: [] });
    const local = new MemoryHostStore({ settings: { family: "rlx", mode: "dark", agentName: "Nova" }, agents: [] });
    const { sessions, device } = setup({ local, "ssh:sam@devbox:22": devbox });
    device.update({ devMode: true, notifications: false });
    const settings = () => sessions.snapshot().current.services.core.snapshot().settings;

    expect(settings()).toMatchObject({ family: "rlx", mode: "dark", agentName: "Nova", devMode: true, notifications: false });
    await sessions.connect(target("devbox"));
    expect(settings()).toMatchObject({ family: "catppuccin", mode: "light", agentName: "Ada", devMode: true, notifications: false });

    // A change on devbox stays with devbox; a device change follows the window everywhere.
    await sessions.snapshot().current.services.core.updateSettings({ density: "compact", notifications: true });
    expect(devbox.load()?.settings.density).toBe("compact");
    await sessions.openLocal();
    expect(settings()).toMatchObject({ family: "rlx", mode: "dark", density: "default", notifications: true });
    expect(local.load()?.settings.density).not.toBe("compact");
    expect(JSON.parse(localStorage.getItem(DEVICE_STORAGE_KEY) ?? "{}")).toMatchObject({ devMode: true, notifications: true });
    expect(localStorage.getItem(DEVICE_STORAGE_KEY)).not.toMatch(/catppuccin|density|family/);
  });

  it("disposes the host it leaves, and keeps each host's engine for when it comes back", async () => {
    const { sessions } = setup();
    const localServices = sessions.snapshot().current.services;
    const dispose = vi.spyOn(localServices.core, "dispose");
    await sessions.connect(target("devbox"));
    expect(dispose).toHaveBeenCalledOnce();
    await sessions.openLocal();
    expect(sessions.snapshot().current.services.engine).toBe(localServices.engine);
    expect(sessions.snapshot().current.services.core).not.toBe(localServices.core);
  });

  it("gives every host's core this device's widget policy: Custom HTML eligibility is the window's", async () => {
    const device = new DeviceStore(localStorage);
    const ssh = new FakeSsh({ stepMs: 0 });
    const widgetPolicy = vi.fn<() => Promise<WidgetPolicy>>(() => Promise.resolve(PREVIEW_POLICIES.windows));
    const sessions = new SessionController({ device, transport: ssh, open: fakeHosts({ storage: localStorage, device, ssh, store: () => new MemoryHostStore(), widgetPolicy }) });
    const policyHere = () => vi.waitFor(() => expect(sessions.snapshot().current.services.core.snapshot().widgetPolicy).toEqual(PREVIEW_POLICIES.windows));

    await policyHere();
    await sessions.connect(target("devbox"));
    expect(sessions.snapshot().current.key).toBe("ssh:sam@devbox:22");
    await policyHere();
    expect(widgetPolicy).toHaveBeenCalledTimes(2);
  });
});

describe("sessions: saved profiles and recent sessions", () => {
  it("saves a profile with an optional name, lists recent sessions newest first, and forgets", async () => {
    const { sessions } = setup();
    await sessions.connect(target("devbox"), { saveAs: { name: "Dev box" } });
    await sessions.connect(target("sleepy"), { saveAs: null });
    expect(sessions.snapshot().profiles.map((p) => p.name)).toEqual(["Dev box"]);
    expect(sessions.snapshot().recent.map((r) => r.label)).toEqual(["sam@sleepy", "Dev box"]);
    expect(sessions.snapshot().current.label).toBe("sam@sleepy");

    // They're this device's: a new window on it reads them back.
    const again = setup();
    expect(again.sessions.snapshot().profiles.map((p) => p.name)).toEqual(["Dev box"]);
    expect(again.sessions.snapshot().recent).toHaveLength(2);

    await sessions.forgetProfile(sessions.snapshot().profiles[0]!.id);
    expect(sessions.snapshot().profiles).toEqual([]);
  });

  it("keeps at most a few recent sessions", async () => {
    const { sessions } = setup();
    for (let i = 0; i < RECENT_LIMIT + 2; i += 1) await sessions.connect(target("devbox", `user${i}`));
    expect(sessions.snapshot().recent).toHaveLength(RECENT_LIMIT);
    expect(sessions.snapshot().recent[0]?.username).toBe(`user${RECENT_LIMIT + 1}`);
  });

  it("starts on Local", () => {
    expect(setup().sessions.snapshot().current).toMatchObject({ key: "local", target: LOCAL, label: "Local" });
  });
});

describe("the supported protocol range", () => {
  it("matches the Rust core's", () => {
    const range = /SUPPORTED_PROTOCOLS: RangeInclusive<u32> = (\d+)..=(\d+);/.exec(srcTauriSession);
    expect(range?.slice(1).map(Number)).toEqual([SUPPORTED_PROTOCOLS.min, SUPPORTED_PROTOCOLS.max]);
  });
});
