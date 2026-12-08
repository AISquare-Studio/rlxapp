/**
 * The app's services (the native build): rlx's fleet through the Rust core (src/fleet/backend.ts),
 * the kept settings in this device's storage, the dashboards in the Rust core's store, and no
 * engine runs yet. No fake
 * engine, no made-up fleet, no demo controls, and no SSH sessions (their transport is the
 * preview's fake): every fleet view comes from rlx (task #53).
 */
import { nativeDashboards } from "../core/dashboards/native.ts";
import type { DeviceStorage, DeviceStore } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { openFakeHost } from "../core/fake/hostStore.ts";
import type { HostServices } from "../core/sessions.ts";
import { NativeEngine } from "../engine/adapter/nativeEngine.ts";
import { nativeFleetBackend } from "../fleet/backend.ts";
import { webAudioChime } from "../widgets/chime.ts";

export function nativeServices(storage: DeviceStorage | null, device: DeviceStore): HostServices {
  const engine = new NativeEngine();
  // FakeCore is the kept-settings store and the dashboards' runner over any Engine: here, one
  // that runs nothing. Its host data is this device's (the local host's key); the dashboards are
  // the Rust core's store (src-tauri/src/dashboards/).
  const core = new FakeCore({ engine, device, host: openFakeHost(storage, device), dashboards: nativeDashboards(), chime: webAudioChime });
  return { core, engine, fleet: nativeFleetBackend };
}
