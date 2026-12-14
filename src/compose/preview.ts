/**
 * The browser preview's services: made-up hosts (a FakeEngine each, with its demo controls, and
 * a made-up fleet), SSH on the fake transport (no network). Only the preview builds these; the
 * native build never loads this module's code path (main.tsx imports it on demand).
 */
import type { StoreFile } from "../core/fake/dashboards.ts";
import type { DeviceStorage, DeviceStore } from "../core/device.ts";
import { FakeSsh } from "../core/fake/FakeSsh.ts";
import { fakeHosts } from "../core/fake/hosts.ts";
import { SessionController } from "../core/sessions.ts";
import type { PreviewFleetOptions } from "../fleet/preview.ts";
import type { Settings } from "../state/model.ts";

export function previewSessions(storage: DeviceStorage | null, device: DeviceStore, seed?: Partial<Settings>, fleet?: PreviewFleetOptions, dashboards?: Partial<StoreFile>): SessionController {
  const ssh = new FakeSsh();
  // The local host migrates rc's old settings key first; a migration that can't finish keeps that
  // launch's host in memory.
  const hosts = fakeHosts({ storage, device, ssh, seed, fleet, dashboards });
  return new SessionController({ device, transport: ssh, open: hosts });
}
