/**
 * FakeRouting: the FakeEngine's stand-in for rlxd's routing preferences, the settings keys
 * `routing.connectors` and `routing.spaces` (rlx #691 5.4). It keeps each key's value and the
 * version of its last change (one count for the whole home, as rlxd's settings store has), and
 * every change's who, when, before and after (`settings.history`). `settings.changed` carries who
 * set it: `by_role` and `by_device` (vouched) and `by_client` (self-declared). // align to rlxd #716
 *
 * The app writes through its own connection (`set`); the demo and the tests play the other
 * writers: the manager agent (`rlx accounts prefer`, a `cli` client), the user's TUI or CLI, and
 * another paired device. `remote` reads but never writes (`role_not_allowed`). Routing never sends
 * anything by itself.
 */
import type { RoutingApi, RoutingChange, RoutingKey, RoutingSet, RoutingValue, SettingsActor, Unsubscribe } from "../types.ts";

/** How many changes rlxd keeps for `settings.history`. */
export const ROUTING_HISTORY = 50;

/**
 * The writers the demo and the tests play. `by_role` and `by_device` are what rlxd vouches;
 * `by_client` is the self-declared label a connection sends at `hello` (the manager agent's verb,
 * the TUI, the CLI). Every name is a placeholder. // align to rlxd #716
 */
export const ROUTING_ACTORS = {
  manager: { by_role: "cli", by_client: "manager agent" },
  terminal: { by_role: "tui", by_client: "rlx TUI" },
  cli: { by_role: "cli", by_client: "rlx CLI" },
  phone: { by_role: "remote", by_client: "rlx on Phone", by_device: "Phone" },
} as const satisfies Record<string, SettingsActor>;

export interface FakeRoutingHooks {
  now: () => number;
  /** This app's connection, as rlxd names it on its changes. */
  me: SettingsActor;
}

export class FakeRouting implements RoutingApi {
  private readonly values: Record<RoutingKey, { value: RoutingValue; version: number }> = {
    "routing.connectors": { value: {}, version: 0 },
    "routing.spaces": { value: {}, version: 0 },
  };
  private count = 0;
  private changes: RoutingChange[] = [];
  private readonly listeners = new Set<(change: RoutingChange) => void>();
  private readonly hooks: FakeRoutingHooks;

  constructor(hooks: FakeRoutingHooks) {
    this.hooks = hooks;
  }

  get(key: RoutingKey): Promise<{ value: RoutingValue; version: number }> {
    return Promise.resolve(structuredClone(this.values[key]));
  }

  set(key: RoutingKey, value: RoutingValue, expectedVersion?: number): Promise<RoutingSet> {
    return Promise.resolve(this.setFrom(this.hooks.me, key, value, expectedVersion));
  }

  history(limit = 20): Promise<RoutingChange[]> {
    return Promise.resolve(structuredClone(this.changes.slice(0, Math.max(0, limit))));
  }

  onChanged(listener: (change: RoutingChange) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  self(): SettingsActor {
    return structuredClone(this.hooks.me);
  }

  /**
   * A set from any client, in rlxd's order: the role (`remote` may read, never write), then the
   * key's version (`conflict`, with the version now). Each change is kept with who made it.
   */
  setFrom(by: SettingsActor, key: RoutingKey, value: RoutingValue, expectedVersion?: number): RoutingSet {
    if (by.by_role === "remote") return { ok: false, error: "role_not_allowed" };
    const now = this.values[key];
    if (expectedVersion !== undefined && expectedVersion !== now.version) return { ok: false, error: "conflict", version: now.version };
    this.count += 1;
    const change: RoutingChange = { key, version: this.count, at: this.hooks.now(), by: structuredClone(by), value: structuredClone(value), previous: now.value };
    this.values[key] = { value: structuredClone(value), version: this.count };
    this.changes = [change, ...this.changes].slice(0, ROUTING_HISTORY);
    for (const listener of this.listeners) listener(structuredClone(change));
    return { ok: true, version: this.count };
  }

  /** A key's value now, for the engine's own reads. */
  current(key: RoutingKey): RoutingValue {
    return structuredClone(this.values[key].value);
  }
}
