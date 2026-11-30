/**
 * The per-space "Let Claude Code keep its own memory" switch, backed by the PROTECTED settings key
 * `policy.claude_memory` (hub ruling + rlxd #68): default OFF, gate-only. On the fakes, through the
 * core and the whole app. The space id the switch reads and writes is the engine's current-space id
 * (`Engine.space()`, `FAKE_SPACE` on the fake), carried on core state — never a UI constant.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import {
  CLAUDE_MEMORY_KEY,
  CLAUDE_MEMORY_LABEL,
  CLAUDE_MEMORY_LOCKED,
  CLAUDE_MEMORY_ON_NOTE,
  CLAUDE_MEMORY_UNKNOWN_SPACE,
  externalMemoryChange,
  memoryChangedBy,
  memoryOn,
} from "../core/claudeMemory.ts";
import { DeviceStore } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { MemoryHostStore } from "../core/host.ts";
import { FAKE_SPACE, FakeEngine, type FakeEngineOptions } from "../engine/fake/FakeEngine.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS, type Settings } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

const onboarded: Settings = { ...DEFAULT_SETTINGS, onboarded: true };

const cores: FakeCore[] = [];
beforeEach(() => localStorage.clear());
afterEach(() => {
  for (const core of cores.splice(0)) core.dispose();
});

function make(options: FakeEngineOptions = {}) {
  const engine = new FakeEngine({ stepMs: 5, seed: false, ...options });
  const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
  cores.push(core);
  return { engine, core };
}

/** The policy read has landed: `self` is set, like routing's `accountsRead`. */
const policyRead = (core: FakeCore) => vi.waitFor(() => expect(core.snapshot().claudeMemory.self).not.toBeNull());
const spaces = (core: FakeCore) => core.snapshot().claudeMemory.spaces;
/** The current-space id the core carries, read from the engine (never a constant). */
const spaceOf = (core: FakeCore) => core.snapshot().claudeMemory.space;

describe("the protected policy.claude_memory key, through the core", () => {
  it("(a) defaults OFF when the space is absent", async () => {
    const { engine, core } = make();
    await policyRead(core);
    // The core carries the engine's current-space id; the switch reads it, never a UI constant.
    expect(spaceOf(core)).toBe(FAKE_SPACE);
    expect(spaces(core)).toEqual({});
    expect(memoryOn({ spaces: spaces(core) }, FAKE_SPACE)).toBe(false);
    expect(await engine.policy.get(CLAUDE_MEMORY_KEY)).toEqual({ value: { spaces: {} }, version: 0 });
  });

  it("(b) ON writes {\"spaces\":{<space>:\"on\"}} under the engine's id and OFF deletes the entry, from a paired app device", async () => {
    const { engine, core } = make();
    await policyRead(core);
    const set = vi.spyOn(engine.policy, "set");
    // The write uses the engine's space id, carried on core state.
    const space = spaceOf(core)!;
    expect(space).toBe(FAKE_SPACE);
    await core.setClaudeMemory(space, true);
    expect(set).toHaveBeenLastCalledWith(CLAUDE_MEMORY_KEY, { spaces: { [FAKE_SPACE]: "on" } }, 0);
    expect(engine.policy.current()).toEqual({ spaces: { [FAKE_SPACE]: "on" } });
    await waitFor(() => expect(spaces(core)).toEqual({ [FAKE_SPACE]: "on" }));
    // The change is vouched as this app's own paired device.
    const change = core.snapshot().claudeMemory.changes[0]!;
    expect(change.by).toMatchObject({ by_role: "app", by_device: "Work laptop" });

    await core.setClaudeMemory(space, false);
    expect(engine.policy.current()).toEqual({ spaces: {} });
    await waitFor(() => expect(spaces(core)).toEqual({}));
    // One space's entry only: another space set meanwhile is untouched.
    engine.policy.setFrom({ by_role: "app", by_client: "rlx.app", by_device: "Work laptop" }, { spaces: { other: "on" } });
    await waitFor(() => expect(spaces(core)).toEqual({ other: "on" }));
    await core.setClaudeMemory(space, true);
    expect(engine.policy.current()).toEqual({ spaces: { other: "on", [FAKE_SPACE]: "on" } });
  });

  it("(c) only a paired app device (the gate) may write; every other surface gets not_gate", async () => {
    const { engine, core } = make();
    await policyRead(core);
    // The manager agent, the terminal and the CLI are not the gate.
    for (const who of ["manager", "terminal", "cli"] as const) {
      expect(engine.changeMemoryElsewhere(who, true)).toEqual({ ok: false, error: "not_gate" });
    }
    expect(engine.policy.current()).toEqual({ spaces: {} });
    // A remote connection is never the gate either.
    expect(engine.policy.setFrom({ by_role: "remote", by_client: "rlx on Phone", by_device: "Phone" }, { spaces: { [FAKE_SPACE]: "on" } })).toEqual({ ok: false, error: "not_gate" });
  });

  it("(c) an unpaired app device's own write gets not_gate too, and the key is unchanged", async () => {
    const { engine } = make({ pairing: "new" });
    // This app holds no credential, so its own connection isn't the gate.
    expect(await engine.policy.set(CLAUDE_MEMORY_KEY, { spaces: { [FAKE_SPACE]: "on" } })).toEqual({ ok: false, error: "not_gate" });
    expect(engine.policy.current()).toEqual({ spaces: {} });
  });

  it("(d) a change from another paired device shows the quiet vouched-first line", async () => {
    const { engine, core } = make();
    await policyRead(core);
    const space = spaceOf(core)!;
    expect(externalMemoryChange(core.snapshot().claudeMemory.changes, space, core.snapshot().claudeMemory.self)).toBeUndefined();
    expect(engine.changeMemoryElsewhere("device", true)).toMatchObject({ ok: true });
    await waitFor(() => expect(memoryOn({ spaces: spaces(core) }, space)).toBe(true));
    const change = externalMemoryChange(core.snapshot().claudeMemory.changes, space, core.snapshot().claudeMemory.self)!;
    expect(memoryChangedBy(change.by)).toBe("Changed on Desk PC");
    // This app's own change says nothing more: the line goes.
    await core.setClaudeMemory(space, false);
    expect(externalMemoryChange(core.snapshot().claudeMemory.changes, space, core.snapshot().claudeMemory.self)).toBeUndefined();
  });

  it("(e) a write refused as a version conflict reloads and is made again, once", async () => {
    const { engine, core } = make();
    await policyRead(core);
    const space = spaceOf(core)!;
    const set = vi.spyOn(engine.policy, "set");
    // The first set lands a conflict (another device wrote between this device's read and its set);
    // the core reloads and writes again over the version it then read.
    set.mockResolvedValueOnce({ ok: false, error: "conflict", version: 0 });
    await core.setClaudeMemory(space, true);
    expect(set).toHaveBeenCalledTimes(2);
    expect(engine.policy.current()).toEqual({ spaces: { [FAKE_SPACE]: "on" } });
    await waitFor(() => expect(spaces(core)).toEqual({ [FAKE_SPACE]: "on" }));
    // The fake enforces expected_version directly: a stale version is a conflict.
    expect(await engine.policy.get(CLAUDE_MEMORY_KEY)).toMatchObject({ version: 1 });
    expect(await engine.policy.set(CLAUDE_MEMORY_KEY, { spaces: {} }, 0)).toEqual({ ok: false, error: "conflict", version: 1 });
  });

  it("carries null when the engine hasn't named the space yet", async () => {
    const { core } = make({ space: null });
    await policyRead(core);
    expect(spaceOf(core)).toBeNull();
  });
});

describe("the switch in Settings › This space", () => {
  const openSettings = async () => {
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    return screen.findByRole("switch", { name: CLAUDE_MEMORY_LABEL });
  };

  it("(a) starts OFF, and (b) turning it on writes under the engine's space id, with the one-line note; off removes it", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const toggle = (await openSettings()) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(screen.queryByTestId("claude-memory-note")).toBeNull();

    fireEvent.click(toggle);
    expect((await screen.findByTestId("claude-memory-note")).textContent).toBe(CLAUDE_MEMORY_ON_NOTE);
    // The screen read the engine's id from state and wrote under it, not a UI constant.
    await waitFor(() => expect(services.core.snapshot().claudeMemory.spaces).toEqual({ [FAKE_SPACE]: "on" }));
    expect(services.engine.policy.current()).toEqual({ spaces: { [FAKE_SPACE]: "on" } });
    expect((screen.getByRole("switch", { name: CLAUDE_MEMORY_LABEL }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole("switch", { name: CLAUDE_MEMORY_LABEL }));
    await waitFor(() => expect(services.core.snapshot().claudeMemory.spaces).toEqual({}));
    expect(screen.queryByTestId("claude-memory-note")).toBeNull();
  });

  it("(c) is disabled on an unpaired device, with how to change it", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false, pairing: "new" });
    render(<App platform={browserPlatform} {...services} />);
    const toggle = (await openSettings()) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(true));
    expect(screen.getByTestId("claude-memory-locked").textContent).toBe(CLAUDE_MEMORY_LOCKED);
  });

  it("(c) is disabled on an app_changed device too", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false, pairing: "updated" });
    render(<App platform={browserPlatform} {...services} />);
    const toggle = (await openSettings()) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(true));
    expect(screen.getByTestId("claude-memory-locked")).toBeTruthy();
  });

  it("is disabled and writes nothing when the engine hasn't named the space yet", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false, space: null });
    const set = vi.spyOn(services.engine.policy, "set");
    render(<App platform={browserPlatform} {...services} />);
    const toggle = (await openSettings()) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(true));
    expect(screen.getByTestId("claude-memory-unknown").textContent).toBe(CLAUDE_MEMORY_UNKNOWN_SPACE);
    expect(screen.queryByTestId("claude-memory-locked")).toBeNull();
    // A click on the disabled switch writes nothing: no phantom-space entry lands.
    fireEvent.click(toggle);
    expect(set).not.toHaveBeenCalled();
    expect(services.engine.policy.current()).toEqual({ spaces: {} });
  });

  it("(d) a change on another paired device shows 'Changed on Desk PC', and the switch follows", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const toggle = (await openSettings()) as HTMLInputElement;
    fireEvent.click(within(screen.getByRole("heading", { name: "This space" }).parentElement!).getByRole("button", { name: "This space demo controls" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Desk PC turns on Claude Code memory (demo)" }));
    const line = await screen.findByTestId("claude-memory-changed");
    expect(line.textContent).toBe("Changed on Desk PC · just now");
    await waitFor(() => expect((screen.getByRole("switch", { name: CLAUDE_MEMORY_LABEL }) as HTMLInputElement).checked).toBe(true));
    expect(toggle).toBe(screen.getByRole("switch", { name: CLAUDE_MEMORY_LABEL }));
  });

  it("the Why reveal carries the erase explainer", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openSettings();
    const why = screen.getByTestId("claude-memory-why");
    expect(within(why).getByText(/rlx keeps its own memory of what matters/)).toBeTruthy();
  });
});
