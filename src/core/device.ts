/**
 * Device-local state: the only app state kept in this device's storage (localStorage). That is
 * this device's settings (the engine home), and its SSH profiles and recent sessions (owner
 * brief §4). Everything else lives with the host and comes through the core.
 *
 * `DeviceStore` is the single writer of those storage keys. The composition root makes one per
 * window and hands it to the sessions and to every host's core, so the device's settings exist
 * before any core does and outlive a host switch.
 */
import type { Unsubscribe } from "../engine/types.ts";
import { connectorId } from "./connectors.ts";
import type { HostData, HostStore } from "./host.ts";
import { DEFAULT_SSH_PORT, RECENT_LIMIT, type DeviceSessions, type RecentSession, type SshProfile } from "./sessions.ts";
import { DEVICE_SETTING_KEYS, TERMINAL_FONT_MAX, TERMINAL_FONT_SIZES, type DeviceSettings } from "../state/model.ts";

export const DEVICE_STORAGE_KEY = "rlx.device.v1";

/** SSH profiles and recent sessions. Never a password: only the fields `cleanSessions` keeps. */
export const DEVICE_SESSIONS_KEY = "rlx.device.sessions.v1";

/** Before the core seam, the app kept every setting here, agents included. Migrated once, then removed. */
export const LEGACY_SETTINGS_KEY = "rlx.settings.v1";

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = { engineHome: "", terminalFont: "", terminalFontSize: TERMINAL_FONT_SIZES.default };

/**
 * The device keys rc and the general-user app kept. Onboarding, notifications and Developer mode
 * are gone, but a migration from rc's old key still moves them, and the store writes them back
 * as it found them.
 */
const LEGACY_DEVICE_KEYS = ["onboarded", "devMode", "engineHome", "notifications"] as const;

export type DeviceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** This device's localStorage, or null where there is none (or reading it throws). */
export function deviceStorage(): DeviceStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Only the device keys, whatever else is in `value`, and only values of their shape. */
export function pickDevice(value: Partial<Record<string, unknown>>): Partial<DeviceSettings> {
  const out: Partial<Record<string, unknown>> = {};
  for (const key of DEVICE_SETTING_KEYS) if (key in value && deviceValueOk(key, value[key])) out[key] = value[key];
  return out as Partial<DeviceSettings>;
}

function deviceValueOk(key: (typeof DEVICE_SETTING_KEYS)[number], value: unknown): boolean {
  switch (key) {
    case "engineHome":
      return typeof value === "string";
    case "terminalFont":
      return typeof value === "string" && value.length <= TERMINAL_FONT_MAX;
    case "terminalFontSize":
      return Number.isInteger(value) && (value as number) >= TERMINAL_FONT_SIZES.min && (value as number) <= TERMINAL_FONT_SIZES.max;
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const port = (value: unknown): number => (Number.isInteger(value) && (value as number) > 0 && (value as number) < 65536 ? (value as number) : DEFAULT_SSH_PORT);

/**
 * Profiles and recent sessions, field by field: only host, port, username, a name or label, an
 * id and a time get through. Whatever else a caller hands in (a password) is dropped here, the
 * one place that writes them.
 */
export function cleanSessions(value: unknown): DeviceSessions {
  const v = (value ?? {}) as Partial<Record<keyof DeviceSessions, unknown>>;
  const list = (x: unknown) => (Array.isArray(x) ? (x as Record<string, unknown>[]).filter((e) => e && typeof e === "object") : []);
  const profiles: SshProfile[] = list(v.profiles)
    .map((p) => ({ id: text(p.id), name: text(p.name), host: text(p.host), port: port(p.port), username: text(p.username) }))
    .filter((p) => p.id && p.host && p.username);
  const recent: RecentSession[] = list(v.recent)
    .map((r) => ({ label: text(r.label), host: text(r.host), port: port(r.port), username: text(r.username), at: typeof r.at === "number" ? r.at : 0 }))
    .filter((r) => r.host && r.username)
    .slice(0, RECENT_LIMIT);
  return { profiles, recent };
}

function read(storage: DeviceStorage | null, key: string): Record<string, unknown> | null {
  try {
    const raw = storage?.getItem(key);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class DeviceStore {
  private settings: DeviceSettings;
  /** What was stored, kept keys or not: the general-user app's device keys go back as they were. */
  private raw: Record<string, unknown>;
  private stored: boolean;
  private readonly storage: DeviceStorage | null;
  private readonly listeners = new Set<(settings: DeviceSettings) => void>();
  /** What `saveSessions` last wrote, so a failed write still lasts for the session. */
  private sessionData: DeviceSessions | null = null;

  /** `seed` overrides what's stored for this window only (tests); it isn't written. */
  constructor(storage: DeviceStorage | null, seed: Partial<DeviceSettings> = {}) {
    this.storage = storage;
    const saved = read(storage, DEVICE_STORAGE_KEY);
    this.stored = saved !== null;
    this.raw = saved ?? {};
    this.settings = { ...DEFAULT_DEVICE_SETTINGS, ...pickDevice(saved ?? {}), ...pickDevice(seed) };
  }

  get(): DeviceSettings {
    return this.settings;
  }

  /** Whether this device has saved its settings yet. */
  hasStored(): boolean {
    return this.stored;
  }

  /**
   * Changes some settings; returns whether they reached this device's storage. `legacy` carries
   * rc's deprecated device keys on its migration (onboarding, notifications): written as given.
   */
  update(patch: Partial<DeviceSettings>, legacy: Record<string, unknown> = {}): boolean {
    this.settings = { ...this.settings, ...pickDevice(patch) };
    this.raw = { ...this.raw, ...legacy, ...this.settings };
    let saved = false;
    try {
      this.storage?.setItem(DEVICE_STORAGE_KEY, JSON.stringify(this.raw));
      saved = this.storage !== null;
      this.stored ||= saved;
    } catch {
      // Storage can be unavailable (private mode); device settings then last for the session.
    }
    for (const listener of this.listeners) listener(this.settings);
    return saved;
  }

  subscribe(listener: (settings: DeviceSettings) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** This device's SSH profiles and recent sessions. */
  sessions(): DeviceSessions {
    return this.sessionData ?? cleanSessions(read(this.storage, DEVICE_SESSIONS_KEY));
  }

  /** Replaces them; returns whether they reached this device's storage. */
  saveSessions(next: DeviceSessions): boolean {
    this.sessionData = cleanSessions(next);
    try {
      this.storage?.setItem(DEVICE_SESSIONS_KEY, JSON.stringify(this.sessionData));
      return this.storage !== null;
    } catch {
      // No storage: they last for the session.
      return false;
    }
  }
}

/** A pre-seam agent: no job id yet, and its connectors named as people say them ("Slack"). Kept as data. */
function migrateAgent(agent: Record<string, unknown>): Record<string, unknown> {
  const id = typeof agent.id === "string" ? agent.id : "";
  const connectors = Array.isArray(agent.connectors) ? (agent.connectors as unknown[]).filter((c): c is string => typeof c === "string").map(connectorId) : [];
  return { ...agent, jobId: agent.jobId || `job-${id}`, connectors };
}

/**
 * Pre-seam host settings, with every connector spelled as an id: every key of rc's blob but its
 * device keys and agents. The kept ones are the theme and the widgets; the rest is the
 * general-user app's (names, send modes, …), moved as it was.
 */
function migrateHostSettings(legacy: Record<string, unknown>): HostData["settings"] {
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(legacy)) {
    if (key !== "agents" && !(LEGACY_DEVICE_KEYS as readonly string[]).includes(key)) settings[key] = value;
  }
  const sendModes = settings.sendModes;
  if (sendModes && typeof sendModes === "object") settings.sendModes = Object.fromEntries(Object.entries(sendModes).map(([connector, mode]) => [connectorId(connector), mode]));
  if (Array.isArray(settings.widgets)) {
    settings.widgets = (settings.widgets as Record<string, unknown>[]).map((w) => (typeof w?.connector === "string" ? { ...w, connector: connectorId(w.connector) } : w));
  }
  return settings as HostData["settings"];
}

/** rc's host data, as the host keeps it: connectors spelled as ids, marked as migrated. Null without the old key. */
export function legacyHostData(storage: DeviceStorage | null): HostData | null {
  const legacy = read(storage, LEGACY_SETTINGS_KEY);
  if (!legacy) return null;
  const agents = Array.isArray(legacy.agents) ? (legacy.agents as Record<string, unknown>[]).filter((a) => a && typeof a === "object").map(migrateAgent) : [];
  return { settings: migrateHostSettings(legacy), agents, migratedFrom: LEGACY_SETTINGS_KEY };
}

/** Whether rc's old key is still waiting to be migrated. */
export function legacyPending(storage: DeviceStorage | null): boolean {
  return read(storage, LEGACY_SETTINGS_KEY) !== null;
}

/**
 * Moves the pre-seam settings (rc's `rlx.settings.v1`) once: the host keys (the theme and the
 * widgets, with the general-user app's names, send modes and agents) into the host's store, with
 * connectors spelled as ids and the `migratedFrom` marker, then the device keys into this
 * device's store.
 *
 * - Host first: until the host's write reads back with its marker, nothing else changes, so a
 *   failed attempt leaves everything for the next launch to retry.
 * - A host blob without the marker is not the owner's data (a core wrote defaults before rc's
 *   data arrived), so rc's data replaces it. A device that already stored its settings keeps them.
 * - The old key goes only once both stores hold their part.
 *
 * Returns whether the old key was moved and removed.
 */
export function migrateLegacySettings(storage: DeviceStorage | null, device: DeviceStore, host: HostStore): boolean {
  const data = legacyHostData(storage);
  if (!storage || !data) return false;
  if (host.load()?.migratedFrom !== LEGACY_SETTINGS_KEY) {
    host.save(data);
    if (host.load()?.migratedFrom !== LEGACY_SETTINGS_KEY) return false;
  }
  const legacy = read(storage, LEGACY_SETTINGS_KEY) ?? {};
  const legacyDevice = Object.fromEntries(LEGACY_DEVICE_KEYS.filter((key) => key in legacy).map((key) => [key, legacy[key]]));
  if (!device.hasStored() && !(device.update(pickDevice(legacy), legacyDevice) && read(storage, DEVICE_STORAGE_KEY) !== null)) return false;
  try {
    storage.removeItem(LEGACY_SETTINGS_KEY);
  } catch {
    return false;
  }
  return true;
}
