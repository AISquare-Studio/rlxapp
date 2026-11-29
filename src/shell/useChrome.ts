/** The window's chrome and maximized state, for the title bar and the frame (./WindowChrome.tsx). */
import { useEffect, useState } from "react";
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

/** Whether the window is maximized, following every maximize and restore. */
export function useMaximized(controls: WindowControls | undefined): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!controls) return undefined;
    let active = true;
    void controls.isMaximized().then((m) => active && setMaximized(m));
    const off = controls.onMaximizedChange((m) => active && setMaximized(m));
    return () => {
      active = false;
      off();
    };
  }, [controls]);
  return maximized;
}
