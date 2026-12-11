/** The window's chrome and maximized state, for the title bar and the frame (./WindowChrome.tsx). */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { NO_CHROME, type Chrome, type WindowControls } from "../platform/chrome.ts";
import { useApp } from "../state/context.ts";

const chromes = new WeakMap<WindowControls, Promise<Chrome>>();

/** This window's chrome, read once per window. */
export function useChrome(): Chrome {
  const { platform } = useApp();
  const controls = platform.window;
  const [chrome, setChrome] = useState<Chrome>(NO_CHROME);
  useEffect(() => {
    if (!controls) return undefined;
    let read = chromes.get(controls);
    if (!read) {
      read = controls.chrome().catch(() => NO_CHROME);
      chromes.set(controls, read);
    }
    let active = true;
    void read.then((next) => active && setChrome(next));
    return () => {
      active = false;
    };
  }, [controls]);
  return chrome;
}

/** One maximized-state follower per window, however many components read it. */
interface MaximizedStore {
  value: boolean;
  listeners: Set<() => void>;
  stop: (() => void) | null;
}

const stores = new WeakMap<WindowControls, MaximizedStore>();

function storeFor(controls: WindowControls): MaximizedStore {
  let store = stores.get(controls);
  if (!store) {
    store = { value: false, listeners: new Set(), stop: null };
    stores.set(controls, store);
  }
  return store;
}

function subscribe(controls: WindowControls, listener: () => void): () => void {
  const store = storeFor(controls);
  const set = (value: boolean) => {
    if (store.value === value) return;
    store.value = value;
    for (const l of store.listeners) l();
  };
  store.listeners.add(listener);
  if (!store.stop) {
    void controls.isMaximized().then(set);
    store.stop = controls.onMaximizedChange(set);
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0) {
      store.stop?.();
      store.stop = null;
    }
  };
}

/** Whether the window is maximized, following every maximize and restore. */
export function useMaximized(controls: WindowControls | undefined): boolean {
  // Stable per window, so React never re-subscribes (and restarts the native listener) on a render.
  const follow = useCallback((listener: () => void) => (controls ? subscribe(controls, listener) : () => undefined), [controls]);
  const read = useCallback(() => (controls ? storeFor(controls).value : false), [controls]);
  return useSyncExternalStore(follow, read);
}
