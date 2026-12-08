import { createContext, useContext } from "react";
import type { Sessions } from "../core/sessions.ts";
import type { Core, SettingsPatch } from "../core/types.ts";
import type { DemoControls } from "../engine/demo.ts";
import type { Engine } from "../engine/types.ts";
import type { FleetBackend } from "../fleet/types.ts";
import type { Platform } from "../platform/index.ts";
import type { Action } from "./reducer.ts";
import type { AppState, Screen, Toast } from "./model.ts";

export type { DemoControls } from "../engine/demo.ts";

export interface AppContextValue {
  /** The core's snapshot plus this window's navigation, toasts and About box. */
  state: AppState;
  screen: Screen;
  /** The window's own actions (navigation, toasts, About); product changes go through `core`. */
  dispatch: (action: Action) => void;
  core: Core;
  engine: Engine;
  /** rlx's fleet, board and actions (the fleet shell). */
  fleet: FleetBackend;
  platform: Platform;
  navigate: (screen: Screen) => void;
  /** Through the core. */
  updateSettings: (patch: SettingsPatch) => void;
  toast: (text: string, tone?: Toast["tone"]) => void;
  now: () => number;
  /** A fake engine's preview controls; absent with a real engine. */
  demo?: DemoControls;
  /** Which host this window shows (Local or SSH); absent when it shows one host only (tests). */
  sessions?: Sessions;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp outside <AppProvider>");
  return value;
}
