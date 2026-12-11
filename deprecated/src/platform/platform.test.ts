import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import { browserPlatform, detectPlatform, nativePlatform } from "./index.ts";
import { PREVIEW_POLICIES } from "./previewPolicy.ts";

// The Tauri runtime sets `globalThis.isTauri`; mockIPC only fakes the IPC bridge.
function enterTauri() {
  Object.assign(globalThis, { isTauri: true });
}

afterEach(() => {
  clearMocks();
  Reflect.deleteProperty(globalThis, "isTauri");
});

describe("detectPlatform", () => {
  it("falls back to the browser mock when Tauri is absent", async () => {
    const platform = detectPlatform();

    expect(platform).toBe(browserPlatform);
    await expect(platform.appInfo()).resolves.toEqual({
      name: "rlx",
      version: __APP_VERSION__,
      os: "browser",
      arch: "n/a",
      runtime: "browser",
      measuring: false,
    });
    await expect(platform.reportFirstPaint(1, "fcp")).resolves.toBeUndefined();
  });

  it("uses the native adapter inside Tauri", () => {
    enterTauri();
    expect(detectPlatform()).toBe(nativePlatform);
  });
});

describe("nativePlatform", () => {
  it("reads app info from the `app_info` command", async () => {
    enterTauri();
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === "app_info") {
        return { name: "rlx", version: "0.1.0", os: "linux", arch: "x86_64", measuring: true };
      }
      throw new Error(`unexpected command ${cmd}`);
    });

    await expect(nativePlatform.appInfo()).resolves.toEqual({
      name: "rlx",
      version: "0.1.0",
      os: "linux",
      arch: "x86_64",
      measuring: true,
      runtime: "native",
    });
    expect(calls).toEqual(["app_info"]);
  });

  it("sends the first-paint time with camelCase args", async () => {
    enterTauri();
    let received: unknown;
    mockIPC((cmd, args) => {
      if (cmd === "report_first_paint") {
        received = args;
        return null;
      }
      throw new Error(`unexpected command ${cmd}`);
    });

    await nativePlatform.reportFirstPaint(1_700_000_000_123.5, "fcp");

    expect(received).toEqual({ epochMs: 1_700_000_000_123.5, source: "fcp" });
  });
});

describe("widgetSource", () => {
  const MACOS_REASON = "WebKit resolves dns-prefetch names outside the deny-all proxy (measured on macOS 26.7), so macOS gets declarative widgets only";

  it("reads the core's eligibility and residual, keeps Custom HTML widgets off where it says so, and registers nothing", async () => {
    enterTauri();
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === "widgets_policy") {
        // src-tauri/src/widget_host/mod.rs PolicyInfo on macOS.
        return {
          widgetWebview: true,
          builtins: "widgets",
          agentWidgets: "off: off on macOS until the isolation probe passes there",
          agentWidgetsEligibility: `ineligible: ${MACOS_REASON}`,
          residual: "dns-prefetch-leak",
        };
      }
      throw new Error(`unexpected command ${cmd}`);
    });
    await expect(nativePlatform.widgetPolicy()).resolves.toEqual({
      widgetWebview: true,
      builtins: "widgets",
      agentWidgets: { on: false, reason: "off on macOS until the isolation probe passes there" },
      eligibility: { eligible: false, reason: MACOS_REASON },
      residual: "dns-prefetch-leak",
    });
    await expect(nativePlatform.widgetSource("w", 1, "<p>hi</p>")).resolves.toEqual({ off: `not available here: ${MACOS_REASON}` });
    expect(calls).toEqual(["widgets_policy"]);
  });

  it("previews one OS row of the core's matrix in the browser: inline where it is eligible, off where it isn't", async () => {
    const seed = globalThis as { rlxPreviewOs?: string };
    try {
      seed.rlxPreviewOs = "windows";
      await expect(browserPlatform.widgetPolicy()).resolves.toEqual(PREVIEW_POLICIES.windows);
      await expect(browserPlatform.widgetSource("w", 1, "<p>hi</p>")).resolves.toEqual({ srcdoc: "<p>hi</p>" });
      seed.rlxPreviewOs = "macos";
      await expect(browserPlatform.widgetPolicy()).resolves.toMatchObject({ eligibility: { eligible: false, reason: MACOS_REASON }, residual: "dns-prefetch-leak" });
      await expect(browserPlatform.widgetSource("w", 1, "<p>hi</p>")).resolves.toEqual({ off: `not available here: ${MACOS_REASON}` });
      seed.rlxPreviewOs = "linux";
      await expect(browserPlatform.widgetSource("w", 1, "<p>hi</p>")).resolves.toMatchObject({ off: expect.stringContaining("Linux proxy is unmeasured") });
    } finally {
      delete seed.rlxPreviewOs;
    }
  });
});
