import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme/tokens.css";
import { App } from "./App.tsx";
import { DeviceStore, deviceStorage } from "./core/device.ts";
import { FakeSsh } from "./core/fake/FakeSsh.ts";
import { fakeHosts } from "./core/fake/hosts.ts";
import { SessionController } from "./core/sessions.ts";
import { whenFirstPaint } from "./platform/firstPaint.ts";
import { detectPlatform } from "./platform/index.ts";
import type { PairingDecider, PairingScenario, PreviewOutside } from "./engine/demo.ts";
import type { HostSettings } from "./engine/types.ts";
import type { Settings } from "./state/model.ts";

// The composition root: the one place that chooses implementations. Until rlxd ships, each
// host's engine is a FakeEngine (also the Developer engine and the preview's demo controls),
// under a FakeCore whose host keeps its settings and agents in the browser's storage under its
// own key, and SSH runs on the fake transport (no network).
const platform = detectPlatform();
const storage = deviceStorage();
// The device's settings, SSH profiles and recent sessions outlive any one host's core.
const device = new DeviceStore(storage);
// The browser checks seed the local fake host's settings through this (e2e/web/helpers.ts).
const seed = (globalThis as { rlxFakeHost?: Partial<Settings> }).rlxFakeHost;
// The browser checks seed the rlx service's settings (Custom HTML widgets) through this.
const service = (globalThis as { rlxFakeService?: Partial<HostSettings> }).rlxFakeService;
// The browser checks start this device in a pairing scenario through this (new, updated, signed).
const pairing = (globalThis as { rlxFakePairing?: PairingScenario }).rlxFakePairing;
const ssh = new FakeSsh();
// The local host migrates rc's old settings key first; a migration that can't finish keeps that
// launch's host in memory. The widget policy is this device's, whichever host the window shows:
// the core's (the Rust `widgets_policy`, or the preview's mirror of it).
const hosts = fakeHosts({ storage, device, ssh, seed, engine: { hostSettings: service, pairing }, widgetPolicy: () => platform.widgetPolicy() });
const sessions = new SessionController({ device, transport: ssh, open: hosts });
// The browser checks play the outside world on this device's own pairing request (another paired
// device, the user at `rlxd gate approve`) through this hook, only when they ask for it. The
// window itself never has a way to confirm this device.
const outsideHook = globalThis as { rlxPreviewOutside?: unknown };
if (outsideHook.rlxPreviewOutside === true) {
  outsideHook.rlxPreviewOutside = {
    decideOwnPairing: (from: PairingDecider, decision: "approve" | "deny") => hosts.outside()?.decideOwnPairing(from, decision) ?? Promise.resolve(null),
    enterOwnPairingCode: (code: string) => hosts.outside()?.enterOwnPairingCode(code) ?? null,
    expireOwnPairing: () => hosts.outside()?.expireOwnPairing() ?? false,
  } satisfies PreviewOutside;
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root element missing from index.html");
}

createRoot(root).render(
  <StrictMode>
    <App platform={platform} sessions={sessions} />
  </StrictMode>,
);

// Startup measurement hook; a no-op unless the core was launched with
// RLXAPP_STARTUP_PROBE set (see scripts/measure-budgets.sh).
whenFirstPaint()
  .then(({ epochMs, source }) => platform.reportFirstPaint(epochMs, source))
  .catch((error: unknown) => {
    console.error("first-paint report failed", error);
  });
