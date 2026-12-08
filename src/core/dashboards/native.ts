/**
 * The dashboards store in the app: the Rust core's (src-tauri/src/dashboards/), over IPC. Every
 * change, the app's own and (later) an agent's, arrives as one `dashboards:changed` event.
 */
import { nativeDashboardsApply, nativeDashboardsRead, nativeOnDashboardsChanged } from "../../engine/adapter/native.ts";
import type { DashboardBackend, DashboardsView } from "./types.ts";

export function nativeDashboards(): DashboardBackend {
  const listeners = new Set<(view: DashboardsView) => void>();
  let listening: Promise<() => void> | null = null;
  return {
    read: nativeDashboardsRead,
    // The core refuses with a sentence; it arrives as a string.
    apply: (op) =>
      nativeDashboardsApply(op).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      }),
    subscribe(listener) {
      listeners.add(listener);
      listening ??= nativeOnDashboardsChanged((view) => {
        for (const each of listeners) each(view);
      });
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && listening) {
          void listening.then((off) => off());
          listening = null;
        }
      };
    },
  };
}
