/**
 * FakePolicy: the FakeEngine's stand-in for rlxd's PROTECTED settings key `policy.claude_memory`
 * (rlxd #68). It keeps the key's value and the version of its last change (one count for the whole
 * home, as rlxd's settings store has), and every change's who, when, before and after
 * (`settings.history`). `settings.changed` carries who set it: `by_role` and `by_device` (vouched)
 * and `by_client` (self-declared). // align to rlxd #716
 *
 * Unlike routing, this key is gate-only: only a paired app device (the gate role) may set or
 * delete it, both ways. Every other surface — the CLI, the TUI, an agent, a remote, and an app
 * whose device isn't a paired gate (unpaired, or app_changed) — gets `not_gate`. The app writes
 * through its own connection (`set`); the demo and the tests play another paired device (which may)
 * and the other writers (which get `not_gate`). This key never sends anything by itself.
 */
import type { ClaudeMemoryValue, PolicyApi, PolicyChange, PolicyKey, PolicySet, SettingsActor, Unsubscribe } from "../types.ts";

/** How many changes rlxd keeps for `settings.history`. */
export const POLICY_HISTORY = 50;

export interface FakePolicyHooks {
  now: () => number;
  /** This app's connection, as rlxd names it on its changes. */
  me: SettingsActor;
  /** Whether a connection holds the gate role (a paired app device): only it may write a protected key. */
  isGate: (by: SettingsActor) => boolean;
}

const EMPTY: ClaudeMemoryValue = { spaces: {} };

export class FakePolicy implements PolicyApi {
  private value: { value: ClaudeMemoryValue; version: number } = { value: structuredClone(EMPTY), version: 0 };
  private count = 0;
  private changes: PolicyChange[] = [];
  private readonly listeners = new Set<(change: PolicyChange) => void>();
  private readonly hooks: FakePolicyHooks;

  constructor(hooks: FakePolicyHooks) {
    this.hooks = hooks;
  }

  get(_key: PolicyKey): Promise<{ value: ClaudeMemoryValue; version: number }> {
    return Promise.resolve(structuredClone(this.value));
  }

  set(_key: PolicyKey, value: ClaudeMemoryValue, expectedVersion?: number): Promise<PolicySet> {
    return Promise.resolve(this.setFrom(this.hooks.me, value, expectedVersion));
  }

  history(limit = 20): Promise<PolicyChange[]> {
    return Promise.resolve(structuredClone(this.changes.slice(0, Math.max(0, limit))));
  }

  onChanged(listener: (change: PolicyChange) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  self(): SettingsActor {
    return structuredClone(this.hooks.me);
  }

  /**
   * A set from any client, in rlxd's order for a protected key: the gate first (only a paired app
   * device may; `not_gate` for every other surface, both to set and to delete), then the version
   * (`conflict`, with the version now). Each change is kept with who made it.
   */
  setFrom(by: SettingsActor, value: ClaudeMemoryValue, expectedVersion?: number): PolicySet {
    if (!this.hooks.isGate(by)) return { ok: false, error: "not_gate" };
    const now = this.value;
    if (expectedVersion !== undefined && expectedVersion !== now.version) return { ok: false, error: "conflict", version: now.version };
    this.count += 1;
    const change: PolicyChange = {
      key: "policy.claude_memory",
      version: this.count,
      at: this.hooks.now(),
      by: structuredClone(by),
      value: structuredClone(value),
      previous: now.value,
    };
    this.value = { value: structuredClone(value), version: this.count };
    this.changes = [change, ...this.changes].slice(0, POLICY_HISTORY);
    for (const listener of this.listeners) listener(structuredClone(change));
    return { ok: true, version: this.count };
  }

  /** The key's value now, for the engine's own reads. */
  current(): ClaudeMemoryValue {
    return structuredClone(this.value.value);
  }
}
