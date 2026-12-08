/**
 * The preview's hosts: one FakeEngine (the host's rlxd) and one store per host, so each host
 * keeps its own app settings (the theme and the Dashboard), as each real host's rlx home does. A
 * session switch builds a new FakeCore over the host's store and this window's DeviceStore; the
 * engine stays, so switching back finds its runs. Only the composition root (and tests) use it.
 *
 * Each host's services include `demo`, the preview's DemoControls. They are preview-only: a build
 * on a real engine never passes `demo` (and so draws no demo affordance).
 */
import { FakeEngine, type FakeEngineOptions } from "../../engine/fake/FakeEngine.ts";
import { previewFleetBackend, type PreviewFleetOptions } from "../../fleet/preview.ts";
import type { FleetBackend } from "../../fleet/types.ts";
import type { Settings } from "../../state/model.ts";
import type { DeviceStorage, DeviceStore } from "../device.ts";
import type { HostStore } from "../host.ts";
import { targetKey, type HostServices, type SessionTarget } from "../sessions.ts";
import { FakeCore } from "./FakeCore.ts";
import type { FakeSsh } from "./FakeSsh.ts";
import { FAKE_HOST_STORAGE_KEY, LocalHostStore, openFakeHost } from "./hostStore.ts";

export interface FakeHostsOptions {
  storage: DeviceStorage | null;
  device: DeviceStore;
  ssh: FakeSsh;
  /** Seeds the local host's settings (the preview's browser checks). */
  seed?: Partial<Settings>;
  engine?: FakeEngineOptions;
  /** A host's store; the preview's browser storage by default. */
  store?: (target: SessionTarget) => HostStore;
  /** The local host's made-up fleet (the browser checks pick its situation). */
  fleet?: PreviewFleetOptions;
}

/** Each SSH host's store key: the local host's, plus the host. */
export function fakeHostKey(target: SessionTarget): string {
  return target.kind === "local" ? FAKE_HOST_STORAGE_KEY : `${FAKE_HOST_STORAGE_KEY}:${targetKey(target)}`;
}

/** Opens a host's services. */
export type FakeHosts = (target: SessionTarget) => HostServices;

export function fakeHosts({ storage, device, ssh, seed, engine: engineOptions, store, fleet: fleetOptions }: FakeHostsOptions): FakeHosts {
  const engines = new Map<string, FakeEngine>();
  const fleets = new Map<string, FleetBackend>();
  const stores = new Map<string, HostStore>();
  const storeFor =
    store ?? ((target: SessionTarget) => (target.kind === "local" ? openFakeHost(storage, device) : new LocalHostStore(storage, fakeHostKey(target))));

  const open = (target: SessionTarget): HostServices => {
    const key = targetKey(target);
    let engine = engines.get(key);
    if (!engine) {
      engine = new FakeEngine(engineOptions);
      engines.set(key, engine);
    }
    let host = stores.get(key);
    const first = !host;
    if (!host) {
      host = storeFor(target);
      stores.set(key, host);
    }
    // A host's own settings apply when its store is new (first connect from this browser).
    const settings = target.kind === "local" ? seed : first && !host.load() ? ssh.host(target.host).settings : undefined;
    const core = new FakeCore({ engine, device, host, settings });
    let fleet = fleets.get(key);
    if (!fleet) {
      fleet = previewFleetBackend(target.kind === "local" ? fleetOptions : {});
      fleets.set(key, fleet);
    }
    return { core, engine, fleet, demo: engine };
  };
  return open;
}
