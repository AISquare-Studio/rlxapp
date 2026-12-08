/**
 * The dashboards store in the app: the Rust core's (src-tauri/src/dashboards/), over IPC. Every
 * change, the app's own and an agent's (from its tools, in another process), arrives as one
 * `dashboards:changed` event. While someone listens, the core is told whether this webview shows:
 * it looks for the agents' writes only then.
 */
import { nativeDashboardsApply, nativeDashboardsRead, nativeDashboardsWatch, nativeOnDashboardsChanged } from "../../engine/adapter/native.ts";
import type { DashboardBackend, DashboardsView } from "./types.ts";

/** Tells the core whether the page shows, now and at every change; returns the stop. */
function watchVisibility(): () => void {
  if (typeof document === "undefined") return () => {};
  const tell = (visible: boolean) => void nativeDashboardsWatch(visible).catch((error: unknown) => console.error("dashboards: no watch", error));
  const update = () => tell(!document.hidden);
  update();
  document.addEventListener("visibilitychange", update);
  return () => {
    document.removeEventListener("visibilitychange", update);
    tell(false);
  };
}

export function nativeDashboards(): DashboardBackend {
  const listeners = new Set<(view: DashboardsView) => void>();
  let listening: Promise<() => void> | null = null;
  let unwatch: (() => void) | null = null;
  return {
    read: nativeDashboardsRead,
    // The core refuses with a sentence; it arrives as a string.
    apply: (op) =>
      nativeDashboardsApply(op).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      }),
    subscribe(listener) {
      listeners.add(listener);
      unwatch ??= watchVisibility();
      // A failed subscription is logged, not thrown: the view still updates after the app's own changes.
      listening ??= Promise.resolve()
        .then(() =>
          nativeOnDashboardsChanged((view) => {
            for (const each of listeners) each(view);
          }),
        )
        .catch((error: unknown) => {
          console.error("dashboards: no change events", error);
          return () => {};
        });
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && listening) {
          void listening.then((off) => off());
          listening = null;
        }
        if (listeners.size === 0 && unwatch) {
          unwatch();
          unwatch = null;
        }
      };
    },
  };
}
