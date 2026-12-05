/**
 * The engine adapter's native side: the only module that calls into the Rust core over Tauri IPC.
 * `grep -rn "invoke(" src` matches only here (acceptance 9).
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { PaneTarget, TerminalAgent, TerminalInput, TerminalStatus, ViewEvent } from "../../terminal/types.ts";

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

/** The macOS Dock badge: one dot, or none. Never a count (`setBadgeCount` stays unused). */
export async function nativeSetDockDot(on: boolean): Promise<void> {
  await getCurrentWindow().setBadgeLabel(on ? DOCK_DOT : undefined);
}

/** The Dock badge's only label: a dot. */
export const DOCK_DOT = "•";

// ---- the widget host (src-tauri/src/widget_host; main webview only) ----------------------

/** `widgets_policy`: where widgets render on this OS, and the agent-widget switch. */
export interface NativeWidgetPolicy {
  widgetWebview: boolean;
  builtins: "widgets" | "main";
  /** `"on"`, or `"off: <reason>"`. */
  agentWidgets: string;
  /** `"eligible"`, or `"ineligible: <reason>"` (src-tauri/src/widget_host/mod.rs `PolicyInfo`). */
  agentWidgetsEligibility: string;
  /** The measured residual on this OS (`"dns-prefetch-leak"` on macOS), or null. */
  residual: string | null;
}

/** Logical px relative to the window: where the widgets webview goes. */
export interface WidgetBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WidgetMountEntry {
  id: string;
  version: number;
  title: string;
}

/** An accepted widget action (`widget-action` event): `{ widgetId, message }`. */
export interface WidgetAction {
  widgetId: string;
  message: unknown;
}

export function nativeWidgetsPolicy(): Promise<NativeWidgetPolicy> {
  return invoke<NativeWidgetPolicy>("widgets_policy");
}

export async function nativeWidgetsShow(bounds: WidgetBounds): Promise<void> {
  await invoke("widgets_show", { bounds });
}

export async function nativeWidgetsHide(): Promise<void> {
  await invoke("widgets_hide");
}

export function nativeWidgetsMount(widgets: WidgetMountEntry[]): Promise<string[]> {
  return invoke<string[]>("widgets_mount", { widgets });
}

export async function nativeWidgetsPush(id: string, data: unknown): Promise<void> {
  await invoke("widgets_push", { id, data });
}

/** Agent-made HTML; the core refuses it while the switch is off. Returns the widget's URL. */
export function nativeWidgetsRegister(id: string, version: number, html: string): Promise<string> {
  return invoke<string>("widgets_register", { id, version, html });
}

/** Follows accepted widget actions. Returns a function that stops following. */
export function nativeOnWidgetAction(onAction: (action: WidgetAction) => void): () => void {
  let stop: (() => void) | null = null;
  let stopped = false;
  void listen<WidgetAction>("widget-action", (event) => onAction(event.payload)).then((unlisten) => {
    if (stopped) unlisten();
    else stop = unlisten;
  });
  return () => {
    stopped = true;
    stop?.();
  };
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

// ---- terminals (src-tauri/src/terminal; main webview only) -------------------------------

export function nativeTerminalStatus(): Promise<TerminalStatus> {
  return invoke<TerminalStatus>("terminal_status");
}

export function nativeTerminalAgents(): Promise<TerminalAgent[]> {
  return invoke<TerminalAgent[]>("terminal_agents");
}

/** Opens a view of `target`; its screen and output arrive on `onEvent`, in order. */
export function nativeTerminalOpen(target: PaneTarget, onEvent: (event: ViewEvent) => void): Promise<number> {
  const events = new Channel<ViewEvent>();
  events.onmessage = onEvent;
  return invoke<number>("terminal_open", { target, events });
}

export async function nativeTerminalWrite(view: number, input: TerminalInput): Promise<void> {
  await invoke("terminal_write", { view, input });
}

export async function nativeTerminalResize(view: number, cols: number, rows: number): Promise<void> {
  await invoke("terminal_resize", { view, cols, rows });
}

export async function nativeTerminalAck(view: number, bytes: number): Promise<void> {
  await invoke("terminal_ack", { view, bytes });
}

export async function nativeTerminalClose(view: number): Promise<void> {
  await invoke("terminal_close", { view });
}
