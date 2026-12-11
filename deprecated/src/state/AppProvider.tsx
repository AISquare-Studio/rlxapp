import { useCallback, useLayoutEffect, useMemo, useReducer, useSyncExternalStore, type ReactNode } from "react";
import type { Sessions } from "../core/sessions.ts";
import type { Core, SettingsPatch, Surface } from "../core/types.ts";
import type { DemoControls } from "../engine/demo.ts";
import type { DeveloperEngine, Engine } from "../engine/types.ts";
import type { Platform } from "../platform/index.ts";
import { AppContext, type AppContextValue } from "./context.ts";
import { signOffText, type Screen, type Toast } from "./model.ts";
import { initialUiState, reducer } from "./reducer.ts";

export interface AppProviderProps {
  core: Core;
  engine: Engine;
  developer: DeveloperEngine;
  platform: Platform;
  now?: () => number;
  demo?: DemoControls;
  /** Which host this window shows; absent when it shows one host only (tests). */
  sessions?: Sessions;
  children: ReactNode;
}

let toastCounter = 0;

/** Whether the window can be seen: closing it only hides it (the app stays in the tray). */
function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

function windowVisible(): boolean {
  return document.visibilityState !== "hidden";
}

/** What a screen shows, for the core's unread counts and the Pending dot's marker. */
function surfaceOf(screen: Screen): Surface | null {
  if (screen.name === "channel") return { kind: "channel", id: screen.id };
  if (screen.name === "pending") return { kind: "pending" };
  return null;
}

export function AppProvider({ core, engine, developer, platform, now = Date.now, demo, sessions, children }: AppProviderProps) {
  const snapshot = useSyncExternalStore(core.subscribe, core.snapshot);
  const [ui, dispatch] = useReducer(reducer, undefined, initialUiState);
  const screen = useMemo<Screen>(() => ui.history[ui.index] ?? { name: "home" }, [ui.history, ui.index]);
  // A hidden window shows nothing: what arrives meanwhile stays unread (and the shared Pending
  // marker stays put, so the dot isn't suppressed on every other surface).
  const visible = useSyncExternalStore(subscribeVisibility, windowVisible);
  const surface = JSON.stringify(visible ? surfaceOf(screen) : null);

  // Before paint, so opening a channel never flashes its unread dot.
  useLayoutEffect(() => {
    core.view(JSON.parse(surface) as Surface | null);
  }, [core, surface]);
  useLayoutEffect(() => () => core.view(null), [core]);

  const navigate = useCallback((next: Screen) => dispatch({ type: "navigate", screen: next }), []);
  const updateSettings = useCallback((patch: SettingsPatch) => void core.updateSettings(patch), [core]);
  const toast = useCallback((text: string, tone: Toast["tone"] = "info") => {
    toastCounter += 1;
    const id = `toast-${toastCounter}`;
    dispatch({ type: "toast", toast: { id, text, tone } });
    setTimeout(() => dispatch({ type: "toast-dismiss", id }), 4500);
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      state: { ...snapshot, ...ui },
      screen,
      dispatch,
      core,
      engine,
      developer,
      platform,
      navigate,
      updateSettings,
      toast,
      signOff: signOffText(snapshot.settings.agentName, snapshot.settings.ownerName),
      now,
      demo,
      sessions,
    }),
    [snapshot, ui, screen, core, engine, developer, platform, navigate, updateSettings, toast, now, demo, sessions],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
