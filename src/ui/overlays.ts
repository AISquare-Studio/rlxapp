/**
 * How many main-window overlays (modals, menus) are open. The general-user Home hid its widget
 * host's tiles while any was open (deprecated/src/screens/Home.tsx); `useModalOpen` makes the
 * title bar's app controls wait while a dialog is open.
 */
import { useSyncExternalStore } from "react";

let open = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Marks one overlay open; call the result when it closes. */
export function openOverlay(): () => void {
  open += 1;
  emit();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    open = Math.max(0, open - 1);
    emit();
  };
}

export function useOverlayCount(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
  );
}

// Dialogs alone (not menus): while one is open, the title bar's own controls are inert, and
// only the window's chrome (its buttons and drag region) stays live above the scrim.
let modals = 0;
const modalListeners = new Set<() => void>();

/** Marks one dialog open; call the result when it closes. */
export function openModal(): () => void {
  modals += 1;
  for (const listener of modalListeners) listener();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    modals = Math.max(0, modals - 1);
    for (const listener of modalListeners) listener();
  };
}

export function useModalOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      modalListeners.add(listener);
      return () => modalListeners.delete(listener);
    },
    () => modals > 0,
  );
}
