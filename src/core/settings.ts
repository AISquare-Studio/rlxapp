/**
 * The kept settings' store (the developer pivot, 2026-12-05). The theme (family, mode, accent,
 * density) and the Dashboard's widgets live with the host; the engine home lives on this device.
 * (Developer mode is gone: Developer is always on. A stored `devMode` is left as it was.) The storage is the same as before the pivot: the host's blob (in the
 * preview and, until rlxd ships, the app: `rlx.fake-host.v1`) and this device's `rlx.device.v1`.
 * So a theme chosen before the update is the theme after it.
 *
 * It changes only those keys. The rest of the host's blob (the general-user app's names, send
 * modes, agents, …) is written back as it was found, and so are this device's deprecated keys
 * (./device.ts). A stored widget of a deprecated kind (the Slack digest, a Custom HTML widget, …)
 * stays in the blob, after the shown ones, but the Dashboard doesn't show it.
 */
import type { Unsubscribe } from "../engine/types.ts";
import { WIDGET_TYPES, type Settings, type WidgetInstance } from "../state/model.ts";
import { pickDevice, type DeviceStore } from "./device.ts";
import { DEFAULT_APP_SETTINGS, pickHost, type HostStore } from "./host.ts";
import { OPEN_PRS_SPEC } from "./widgetExamples.ts";

/** A stored widget, whatever its kind (the general-user app's kinds included). */
type StoredWidget = { id: string; type: string; html?: unknown } & Record<string, unknown>;

/** The built-in example rc shipped as agent-made HTML is now the declarative "Open pull requests". */
function migrateWidget(widget: StoredWidget): StoredWidget {
  return widget.type === "agent" && !widget.html ? { id: widget.id, type: "declarative", spec: OPEN_PRS_SPEC } : widget;
}

function isShown(widget: StoredWidget): boolean {
  return (WIDGET_TYPES as readonly string[]).includes(widget.type);
}

function storedWidgets(value: unknown): StoredWidget[] {
  return Array.isArray(value) ? (value as StoredWidget[]).filter((w) => w && typeof w === "object" && typeof w.id === "string" && typeof w.type === "string") : [];
}

/** The widgets the Dashboard shows: the kept kinds, in their stored order. */
export function shownWidgets(value: unknown): WidgetInstance[] {
  return storedWidgets(value).map(migrateWidget).filter(isShown) as unknown as WidgetInstance[];
}

/** The stored widgets of a deprecated kind: kept in the host's data, never shown. */
export function hiddenWidgets(value: unknown): StoredWidget[] {
  return storedWidgets(value).filter((w) => !isShown(migrateWidget(w)));
}

export interface SettingsStoreOptions {
  host: HostStore;
  device: DeviceStore;
  /** Seeds the host's settings over what it stored (tests; the preview's browser checks). */
  seed?: Partial<Settings>;
}

export class SettingsStore {
  private settings: Settings;
  private readonly host: HostStore;
  private readonly device: DeviceStore;
  private readonly listeners = new Set<(settings: Settings) => void>();
  private readonly off: Unsubscribe;

  constructor({ host, device, seed }: SettingsStoreOptions) {
    this.host = host;
    this.device = device;
    const stored = host.load();
    const hostSettings = { ...DEFAULT_APP_SETTINGS, ...pickHost(stored?.settings ?? {}), ...pickHost(seed ?? {}) };
    this.settings = { ...hostSettings, widgets: shownWidgets(hostSettings.widgets), ...device.get() };
    this.save();
    this.off = device.subscribe((next) => this.set({ ...this.settings, ...next }));
  }

  get(): Settings {
    return this.settings;
  }

  /** Each key to its store: the device keys to this device, the theme and the widgets to the host. */
  update(patch: Partial<Settings>): void {
    const host = pickHost(patch);
    const device = pickDevice(patch);
    if (Object.keys(host).length) {
      this.settings = { ...this.settings, ...host };
      this.save();
      this.set(this.settings);
    }
    // The device store's listener brings these back into `settings`.
    if (Object.keys(device).length) this.device.update(device);
  }

  subscribe(listener: (settings: Settings) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.off();
    this.listeners.clear();
  }

  private set(next: Settings): void {
    this.settings = next;
    for (const listener of this.listeners) listener(next);
  }

  /**
   * Writes the kept host keys into the host's blob, leaving every other key as it was. The old
   * Dashboard's widgets are written once, when the blob has none (a first launch), and from then
   * on left exactly as stored: the dashboards store has them now (src/core/dashboards/), and a
   * downgrade finds the old entry as it was.
   */
  private save(): void {
    const stored = this.host.load() ?? { settings: {} };
    const widgets = Array.isArray(stored.settings.widgets) ? stored.settings.widgets : [...this.settings.widgets, ...hiddenWidgets(stored.settings.widgets)];
    this.host.save({ ...stored, settings: { ...stored.settings, ...pickHost(this.settings), widgets: widgets as WidgetInstance[] } });
  }
}
