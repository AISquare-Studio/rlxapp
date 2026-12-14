/**
 * The window's own chrome (owner brief §2), drawn the same on every desktop:
 * - Windows and Linux: minimize, maximize and close on the RIGHT of the app's bar. The edges
 *   resize through Tauri's own undecorated-window resizing (tauri-runtime-wry);
 * - Linux: a 1 px frame (a compositor may draw an undecorated window no shadow);
 * - macOS: the native traffic lights over the bar's left; the bar keeps their space clear.
 * The bar itself is a drag region (`data-tauri-drag-region`): dragging moves the window, a
 * double-click maximizes it, and dragging to a screen edge snaps it where the OS does.
 */
import type { ReactNode } from "react";
import { useApp } from "../state/context.ts";
import { Icon } from "../ui/Icon.tsx";
import { useChrome, useMaximized } from "./useChrome.ts";

/** Minimize, maximize (or restore) and close, at the bar's right end. */
export function WindowButtons() {
  const { platform } = useApp();
  const controls = platform.window;
  const maximized = useMaximized(controls);
  if (!controls) return null;
  return (
    <div className="window-buttons" role="group" aria-label="Window">
      <button type="button" className="window-button" aria-label="Minimize" onClick={() => void controls.minimize()}>
        <Icon name="minimize" size={16} />
      </button>
      <button type="button" className="window-button" aria-label={maximized ? "Restore" : "Maximize"} onClick={() => void controls.toggleMaximize()}>
        <Icon name={maximized ? "restore" : "maximize"} size={14} />
      </button>
      <button type="button" className="window-button window-button--close" aria-label="Close" onClick={() => void controls.close()}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

/**
 * The window's frame around any content: Linux's frame (not while maximized), and the chrome
 * kind as a class, so the bar keeps the traffic lights' space on macOS.
 */
export function WindowFrame({ children }: { children: ReactNode }) {
  const { platform } = useApp();
  const chrome = useChrome();
  const maximized = useMaximized(platform.window);
  const framed = chrome.frame && !maximized;
  return (
    <div className={`window window--${chrome.kind}${framed ? " window--framed" : ""}`} data-chrome={chrome.kind}>
      {children}
    </div>
  );
}

/** A bar with only the window's chrome, for screens without the shell's bar (setup). */
export function BareBar() {
  const chrome = useChrome();
  if (chrome.kind === "none") return null;
  return (
    <div className="titlebar titlebar--bare" data-tauri-drag-region>
      <div className="titlebar__spacer" data-tauri-drag-region />
      {chrome.kind === "custom" ? <WindowButtons /> : null}
    </div>
  );
}
