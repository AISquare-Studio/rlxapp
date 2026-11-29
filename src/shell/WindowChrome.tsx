/**
 * The window's own chrome (owner brief §2), drawn the same on every desktop:
 * - Windows and Linux: minimize, maximize and close on the RIGHT of the app's bar;
 * - Linux: app-side resize edges (an undecorated Wayland window has none) and a 1 px frame
 *   (a compositor may draw it no shadow);
 * - macOS: the native traffic lights over the bar's left; the bar keeps their space clear.
 * The bar itself is a drag region (`data-tauri-drag-region`): dragging moves the window, a
 * double-click maximizes it, and dragging to a screen edge snaps it where the OS does.
 */
import type { ReactNode } from "react";
import type { ResizeEdge, WindowControls } from "../platform/chrome.ts";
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

const EDGES: ResizeEdge[] = ["North", "South", "East", "West", "NorthEast", "NorthWest", "SouthEast", "SouthWest"];

/** App-side resize edges: thin handles on every edge and corner that start a native resize. */
function ResizeEdges({ controls }: { controls: WindowControls }) {
  return (
    <div className="resize-edges" aria-hidden="true">
      {EDGES.map((edge) => (
        <div
          key={edge}
          className={`resize-edge resize-edge--${edge.toLowerCase()}`}
          data-testid={`resize-${edge.toLowerCase()}`}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            void controls.startResize(edge);
          }}
        />
      ))}
    </div>
  );
}

/**
 * The window's frame around any content: Linux's frame and resize edges (not while maximized),
 * and the chrome kind as a class, so the bar keeps the traffic lights' space on macOS.
 */
export function WindowFrame({ children }: { children: ReactNode }) {
  const { platform } = useApp();
  const chrome = useChrome();
  const maximized = useMaximized(platform.window);
  const framed = chrome.frame && !maximized;
  return (
    <div className={`window window--${chrome.kind}${framed ? " window--framed" : ""}`} data-chrome={chrome.kind}>
      {children}
      {chrome.resizeEdges && !maximized && platform.window ? <ResizeEdges controls={platform.window} /> : null}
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
