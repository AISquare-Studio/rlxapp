import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./theme/tokens.css";
import { App } from "./App.tsx";
import { nativeServices } from "./compose/native.ts";
import { DeviceStore, deviceStorage } from "./core/device.ts";
import type { StoreFile } from "./core/fake/dashboards.ts";
import type { PreviewFleetOptions } from "./fleet/preview.ts";
import { whenFirstPaint } from "./platform/firstPaint.ts";
import { detectPlatform } from "./platform/index.ts";
import type { Settings } from "./state/model.ts";

// The composition root: the one place that chooses implementations. The app (native) shows
// rlx's own fleet through the Rust core, and builds no fake: no fake engine, no made-up fleet,
// no demo controls (src/compose/native.ts). The browser preview builds made-up hosts, each
// with a fake engine and a made-up fleet, and SSH on the fake transport (src/compose/preview.ts),
// loaded on demand so the app never runs it.
const platform = detectPlatform();
const storage = deviceStorage();
// The device's settings, SSH profiles and recent sessions outlive any one host's core.
const device = new DeviceStore(storage);

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root element missing from index.html");
}
const mount = root;

function render(app: ReactNode) {
  createRoot(mount).render(<StrictMode>{app}</StrictMode>);
}

if (platform.runtime === "native") {
  render(<App platform={platform} {...nativeServices(storage, device)} />);
} else {
  // The browser checks seed the local fake host's settings and dashboards and pick its fleet
  // (e2e/web/helpers.ts).
  const seeds = globalThis as { rlxFakeHost?: Partial<Settings>; rlxPreviewFleet?: PreviewFleetOptions; rlxDashboards?: Partial<StoreFile> };
  void import("./compose/preview.ts").then(({ previewSessions }) => {
    render(<App platform={platform} sessions={previewSessions(storage, device, seeds.rlxFakeHost, seeds.rlxPreviewFleet, seeds.rlxDashboards)} />);
  });
}

// Startup measurement hook; a no-op unless the core was launched with
// RLXAPP_STARTUP_PROBE set (see scripts/measure-budgets.sh).
whenFirstPaint()
  .then(({ epochMs, source }) => platform.reportFirstPaint(epochMs, source))
  .catch((error: unknown) => {
    console.error("first-paint report failed", error);
  });
