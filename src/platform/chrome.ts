/**
 * The window's chrome (owner brief §2), as the UI draws it:
 * - `overlay` (macOS): the native traffic lights sit over the left of the app's bar;
 * - `custom` (Windows, Linux): the app draws minimize, maximize and close on the right, and
 *   on Linux its own resize edges (undecorated Wayland windows have none);
 * - `none`: the browser preview, which has no window of its own.
 * The Rust core picks the same per OS (src-tauri/src/chrome.rs).
 */
import type { ResizeEdge } from "../engine/adapter/native.ts";

export type { ResizeEdge } from "../engine/adapter/native.ts";

export type ChromeKind = "overlay" | "custom" | "none";

export interface Chrome {
  kind: ChromeKind;
  /** Draw app-side resize edges (Linux: Wayland gives an undecorated window none). */
  resizeEdges: boolean;
  /** Draw a 1 px frame: Linux compositors may give an undecorated window no shadow. */
  frame: boolean;
}

export const NO_CHROME: Chrome = { kind: "none", resizeEdges: false, frame: false };

/** The chrome for an OS, as app_info names it ("macos", "windows", "linux"). */
export function chromeFor(os: string): Chrome {
  if (os === "macos") return { kind: "overlay", resizeEdges: false, frame: false };
  if (os === "windows") return { kind: "custom", resizeEdges: false, frame: false };
  if (os === "linux") return { kind: "custom", resizeEdges: true, frame: true };
  return NO_CHROME;
}

/** What the title bar calls on the window. */
export interface WindowControls {
  chrome(): Promise<Chrome>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  /** Hides the window; the core keeps running for scheduled jobs. */
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  /** Fires when the window is maximized or restored. */
  onMaximizedChange(listener: (maximized: boolean) => void): () => void;
  startResize(edge: ResizeEdge): Promise<void>;
}

/**
 * The browser preview's window: no chrome, unless a check asks to preview an OS's bar
 * (`rlxPreviewChrome = "windows" | "linux" | "macos"`, set before the app loads). Its
 * maximize only flips a flag, so the preview shows the restore icon; the rest do nothing.
 */
export function previewWindow(os = (globalThis as { rlxPreviewChrome?: string }).rlxPreviewChrome ?? ""): WindowControls {
  let maximized = false;
  const listeners = new Set<(maximized: boolean) => void>();
  return {
    chrome: () => Promise.resolve(chromeFor(os)),
    minimize: () => Promise.resolve(),
    toggleMaximize: () => {
      maximized = !maximized;
      for (const listener of listeners) listener(maximized);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    isMaximized: () => Promise.resolve(maximized),
    onMaximizedChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startResize: () => Promise.resolve(),
  };
}
