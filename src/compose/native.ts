/**
 * The app's services (the native build): rlx's fleet through the Rust core (src/fleet/backend.ts),
 * the kept settings and the Dashboard in this device's storage, and no engine runs yet. No fake
 * engine, no made-up fleet, no demo controls, and no SSH sessions (their transport is the
 * preview's fake): every fleet view comes from rlx (task #53).
 */
import type { DeviceStorage, DeviceStore } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { openFakeHost } from "../core/fake/hostStore.ts";
import type { HostServices } from "../core/sessions.ts";
import { NativeEngine } from "../engine/adapter/nativeEngine.ts";
import { nativeFleetBackend } from "../fleet/backend.ts";

export function nativeServices(storage: DeviceStorage | null, device: DeviceStore): HostServices {
  const engine = new NativeEngine();
  // FakeCore is the kept-settings store and the Dashboard's runner over any Engine: here, one
  // that runs nothing. Its host data is this device's (the local host's key).
  const core = new FakeCore({ engine, device, host: openFakeHost(storage, device) });
  return { core, engine, fleet: nativeFleetBackend };
}
