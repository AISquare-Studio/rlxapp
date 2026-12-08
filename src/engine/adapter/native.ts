/**
 * The engine adapter's native side: the only module that calls into the Rust core over Tauri IPC.
 * `grep -rn "invoke(" src` matches only here (acceptance 9).
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ActionOutcome, Board, FleetAction, FleetRead, HostSetting, ReadRequest, WatchNotice } from "../../fleet/types.ts";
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

// ---- the fleet shell (src-tauri/src/rlx; main webview only) ---------------------------------

export function nativeFleetRead(request: ReadRequest): Promise<FleetRead> {
  return invoke<FleetRead>("fleet_read", { request });
}

/** Starts the fleet server's watcher; each notice arrives on `onNotice`. */
export async function nativeFleetWatch(onNotice: (notice: WatchNotice) => void): Promise<void> {
  const events = new Channel<WatchNotice>();
  events.onmessage = onNotice;
  await invoke("fleet_watch", { events });
}

export async function nativeFleetUnwatch(): Promise<void> {
  await invoke("fleet_unwatch");
}

export function nativeFleetAct(action: FleetAction): Promise<ActionOutcome> {
  return invoke<ActionOutcome>("fleet_act", { action });
}

export function nativeFleetBoard(project: string): Promise<Board> {
  return invoke<Board>("fleet_board", { project });
}

export function nativeFleetHost(): Promise<HostSetting> {
  return invoke<HostSetting>("fleet_host");
}

export function nativeFleetSetHost(value: string): Promise<HostSetting> {
  return invoke<HostSetting>("fleet_set_host", { value });
}
