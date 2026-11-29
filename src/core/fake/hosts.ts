/**
 * The preview's hosts: one FakeEngine (the host's rlxd) and one store per host, so each host
 * keeps its own app settings and agents, as each real host's rlx home does. A session switch
 * builds a new FakeCore over the host's store and this window's DeviceStore; the engine stays,
 * so switching back finds its runs. Only the composition root (and tests) use it.
 */
import { FakeEngine, type FakeEngineOptions } from "../../engine/fake/FakeEngine.ts";
import type { WidgetPolicy } from "../../platform/widgetHost.ts";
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
  /** This device's widget policy (the platform reads the core's): one device, whichever host. */
  widgetPolicy?: () => Promise<WidgetPolicy>;
  /** A host's store; the preview's browser storage by default. */
  store?: (target: SessionTarget) => HostStore;
}

/** Each SSH host's store key: the local host's, plus the host. */
export function fakeHostKey(target: SessionTarget): string {
  return target.kind === "local" ? FAKE_HOST_STORAGE_KEY : `${FAKE_HOST_STORAGE_KEY}:${targetKey(target)}`;
}

export function fakeHosts({ storage, device, ssh, seed, engine: engineOptions, widgetPolicy, store }: FakeHostsOptions): (target: SessionTarget) => HostServices {
  const engines = new Map<string, FakeEngine>();
  const stores = new Map<string, HostStore>();
  const storeFor =
    store ?? ((target: SessionTarget) => (target.kind === "local" ? openFakeHost(storage, device) : new LocalHostStore(storage, fakeHostKey(target))));

  return (target) => {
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
    const core = new FakeCore({ engine, device, host, settings, widgetPolicy });
    return { core, engine, developer: engine, demo: engine };
  };
}
