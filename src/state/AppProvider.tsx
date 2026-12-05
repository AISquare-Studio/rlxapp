import { useCallback, useMemo, useReducer, useSyncExternalStore, type ReactNode } from "react";
import type { Sessions } from "../core/sessions.ts";
import type { Core, SettingsPatch } from "../core/types.ts";
import type { DemoControls } from "../engine/demo.ts";
import type { DeveloperEngine, Engine } from "../engine/types.ts";
import type { Platform } from "../platform/index.ts";
import { AppContext, type AppContextValue } from "./context.ts";
import type { Screen, Toast } from "./model.ts";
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

export function AppProvider({ core, engine, developer, platform, now = Date.now, demo, sessions, children }: AppProviderProps) {
  const snapshot = useSyncExternalStore(core.subscribe, core.snapshot);
  const [ui, dispatch] = useReducer(reducer, undefined, initialUiState);
  const screen = useMemo<Screen>(() => ui.history[ui.index] ?? { name: "runs" }, [ui.history, ui.index]);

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
      now,
      demo,
      sessions,
    }),
    [snapshot, ui, screen, core, engine, developer, platform, navigate, updateSettings, toast, now, demo, sessions],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
