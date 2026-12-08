/**
 * Platform adapter: what the UI needs from the host.
 *
 * Inside the Tauri webview, calls go to the Rust core through the engine adapter
 * (../engine/adapter/native.ts). In a plain browser (`npm run dev`, UI tests) Tauri's internals
 * are absent, so the adapter falls back to in-memory mocks and the UI still runs.
 */
import { isTauri } from "@tauri-apps/api/core";
import {
  nativeAppInfo,
  nativeClose,
  nativeIsMaximized,
  nativeMinimize,
  nativeOnMaximizedChange,
  nativeToggleMaximize,
  nativeReportFirstPaint,
} from "../engine/adapter/native.ts";
import { chromeFor, previewWindow, type WindowControls } from "./chrome.ts";

export type Runtime = "native" | "browser";

export interface AppInfo {
  name: string;
  version: string;
  os: string;
  arch: string;
  runtime: Runtime;
  /** Launched to measure the budgets (scripts/measure-budgets.sh). */
  measuring: boolean;
  /** The app's executable: `<exe> mcp` serves the agents' dashboard tools. Null when unknown. */
  exe: string | null;
  /** `exe` goes when the app quits (a disk image, a copy macOS set aside, an AppImage's mount): no command names it. */
  exeTemporary: boolean;
}

/** How the first-paint timestamp was obtained (see ./firstPaint.ts). */
export type PaintSource = "fcp" | "raf";

export interface Platform {
  readonly runtime: Runtime;
  appInfo(): Promise<AppInfo>;
  /** Reports the first-paint wall-clock time (Unix epoch, ms) to the core for startup measurement. */
  reportFirstPaint(epochMs: number, source: PaintSource): Promise<void>;
  /** The window the app draws its own title bar for; absent where there's none to control. */
  readonly window?: WindowControls;
}

export const nativePlatform: Platform = {
  runtime: "native",
  async appInfo() {
    const info = await nativeAppInfo();
    return { ...info, runtime: "native" };
  },
  async reportFirstPaint(epochMs, source) {
    await nativeReportFirstPaint(epochMs, source);
  },
  window: {
    chrome: () => nativeAppInfo().then((info) => chromeFor(info.os)),
    minimize: nativeMinimize,
    toggleMaximize: nativeToggleMaximize,
    close: nativeClose,
    isMaximized: nativeIsMaximized,
    onMaximizedChange(listener) {
      const off = nativeOnMaximizedChange(listener);
      return () => void off.then((stop) => stop());
    },
  },
};

/** The browser preview (`npm run dev`, the UI tests): mocks, and the previewed OS's window chrome. */
export const browserPlatform: Platform = {
  runtime: "browser",
  appInfo() {
    return Promise.resolve({
      name: "rlx",
      version: __APP_VERSION__,
      os: "browser",
      arch: "n/a",
      runtime: "browser",
      measuring: false,
      // Where the macOS app's executable is once installed: the preview shows the command as it reads there.
      exe: "/Applications/rlx.app/Contents/MacOS/rlxapp",
      exeTemporary: false,
    });
  },
  reportFirstPaint() {
    return Promise.resolve();
  },
  window: previewWindow(),
};

/** Picks the native adapter inside Tauri, the mock adapter everywhere else. */
export function detectPlatform(): Platform {
  return isTauri() ? nativePlatform : browserPlatform;
}
