/**
 * The tests' composition root: a FakeEngine (and its demo controls) under a FakeCore, and the
 * preview's made-up fleet, as the browser preview builds them, with the host's data in memory.
 */
import { MemoryDashboards } from "../core/fake/dashboards.ts";
import { DeviceStore, pickDevice } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { MemoryHostStore, type HostStore } from "../core/host.ts";
import { FakeEngine, type FakeEngineOptions } from "../engine/fake/FakeEngine.ts";
import { previewFleetBackend, type PreviewFleetOptions } from "../fleet/preview.ts";
import type { Settings } from "../state/model.ts";

export interface FakeServicesOptions extends FakeEngineOptions {
  /** Seeds the fake host's settings, and this window's device settings (not stored). */
  settings?: Partial<Settings>;
  /** Share these to relaunch onto the same host and device. */
  host?: HostStore;
  device?: DeviceStore;
  /** The made-up fleet's situation. */
  fleet?: PreviewFleetOptions;
  /** The dashboards store; share it to relaunch onto the same one. */
  dashboards?: MemoryDashboards;
  now?: () => number;
  /** The alarm's sound. */
  chime?: () => void;
}

const live = new Set<FakeCore>();

export function fakeServices({ settings, host = new MemoryHostStore(), device, fleet, dashboards, now, chime, ...engineOptions }: FakeServicesOptions = {}) {
  const engine = new FakeEngine({ stepMs: 50, ...engineOptions });
  const deviceStore = device ?? new DeviceStore(globalThis.localStorage, pickDevice(settings ?? {}));
  const store = dashboards ?? new MemoryDashboards(now ? { now } : {});
  const core = new FakeCore({ engine, device: deviceStore, host, settings, dashboards: store, ...(now ? { now } : {}), ...(chime ? { chime } : {}) });
  live.add(core);
  return { engine, fleet: previewFleetBackend(fleet), demo: engine, core, host, device: deviceStore, dashboards: store };
}

/** Stops every core the last test made, so none keeps following its engine. */
export function disposeFakeServices(): void {
  for (const core of live) core.dispose();
  live.clear();
}
