import { useCallback, useMemo, useReducer, useSyncExternalStore, type ReactNode } from "react";
import type { Sessions } from "../core/sessions.ts";
import type { Core, SettingsPatch } from "../core/types.ts";
import type { DemoControls } from "../engine/demo.ts";
import type { Engine } from "../engine/types.ts";
import type { FleetBackend } from "../fleet/types.ts";
import type { Platform } from "../platform/index.ts";
import { AppContext, type AppContextValue } from "./context.ts";
import type { Screen, Toast } from "./model.ts";
import { initialUiState, reducer } from "./reducer.ts";

export interface AppProviderProps {
  core: Core;
  engine: Engine;
  /** rlx's fleet, board and actions (the fleet shell). */
  fleet: FleetBackend;
  platform: Platform;
  now?: () => number;
  demo?: DemoControls;
  /** Which host this window shows; absent when it shows one host only (tests). */
  sessions?: Sessions;
  children: ReactNode;
}

let toastCounter = 0;

export function AppProvider({ core, engine, fleet, platform, now = Date.now, demo, sessions, children }: AppProviderProps) {
  const snapshot = useSyncExternalStore(core.subscribe, core.snapshot);
  const [ui, dispatch] = useReducer(reducer, undefined, initialUiState);
  const screen = useMemo<Screen>(() => ui.history[ui.index] ?? { name: "fleet" }, [ui.history, ui.index]);

  const navigate = useCallback((next: Screen) => dispatch({ type: "navigate", screen: next }), []);
  const updateSettings = useCallback((patch: SettingsPatch) => void core.updateSettings(patch), [core]);
  const toast = useCallback((text: string, tone: Toast["tone"] = "info") => {
    toastCounter += 1;
    const id = `toast-${toastCounter}`;
    dispatch({ type: "toast", toast: { id, text, tone } });
    // An error stays until it is dismissed: it often says what to do (rlx's hint), too much to read in 4.5 s.
    if (tone !== "error") setTimeout(() => dispatch({ type: "toast-dismiss", id }), 4500);
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      state: { ...snapshot, ...ui },
      screen,
      dispatch,
      core,
      engine,
      fleet,
      platform,
      navigate,
      updateSettings,
      toast,
      now,
      demo,
      sessions,
    }),
    [snapshot, ui, screen, core, engine, fleet, platform, navigate, updateSettings, toast, now, demo, sessions],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
