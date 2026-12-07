/**
 * The engine adapter's native side: the only module that calls into the Rust core over Tauri IPC.
 * `grep -rn "invoke(" src` matches only here (acceptance 9).
 */
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** Shape returned by the Rust `app_info` command (src-tauri/src/lib.rs). */
export interface NativeAppInfo {
  name: string;
  version: string;
  os: string;
  arch: string;
  /** Launched under the startup probe, to measure the budgets. */
  measuring: boolean;
}

export function nativeAppInfo(): Promise<NativeAppInfo> {
  return invoke<NativeAppInfo>("app_info");
}

export async function nativeReportFirstPaint(epochMs: number, source: string): Promise<void> {
  await invoke("report_first_paint", { epochMs, source });
}

// ---- the main window's own title bar (src-tauri/src/chrome.rs; main webview only) ---------

export function nativeMinimize(): Promise<void> {
  return getCurrentWindow().minimize();
}

export function nativeToggleMaximize(): Promise<void> {
  return getCurrentWindow().toggleMaximize();
}

/** Closing hides the window (the core keeps running for scheduled jobs; src-tauri/src/lib.rs). */
export function nativeClose(): Promise<void> {
  return getCurrentWindow().close();
}

export function nativeIsMaximized(): Promise<boolean> {
  return getCurrentWindow().isMaximized();
}

/** Fires with the maximized state after every resize (maximize, restore, snapping). */
export async function nativeOnMaximizedChange(listener: (maximized: boolean) => void): Promise<() => void> {
  const window = getCurrentWindow();
  return window.onResized(() => {
    void window.isMaximized().then(listener);
  });
}
