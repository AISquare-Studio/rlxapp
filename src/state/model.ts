/**
 * The app's data model. Product state (settings and the Dashboard) lives in the core
 * (src/core/); the React tree keeps only navigation, toasts and the About box. The general-user
 * app's model (agents, conversations, drafts, approvals, its settings) is in
 * deprecated/src/state/model.ts.
 */
import type { CoreSnapshot } from "../core/types.ts";
import { OPEN_PRS_SPEC } from "../core/widgetExamples.ts";
import type { WidgetSpec } from "../core/widgetSpec.ts";
import type { AccountChoice } from "../engine/types.ts";
import type { ThemeFamily } from "../theme/themes.ts";

/**
 * Screens. rlx.app is a developer app (owner, 2026-12-05): the fleet shell, where it opens (a
 * project's Manager, Board and Settings, or an agent and its terminal); the Dashboard ("home" in
 * code); and Settings. Projects are keyed on rlx's project.id, agents on their label within it
 * (a restarted agent keeps its label, not its id). Runs is the browser preview's only.
 */
export type ProjectTab = "manager" | "board" | "settings";

export type Screen =
  | { name: "home" }
  | { name: "settings"; section?: "appearance" | "developer" | "about" }
  /** The fleet: the first project, or how to start a fleet. */
  | { name: "fleet" }
  | { name: "project"; projectId: string; tab?: ProjectTab }
  | { name: "agent"; projectId: string; label: string }
  /** The preview's FakeEngine runs: not real yet, so never shown in the app. */
  | { name: "runs"; runId?: string };

export type ScreenName = Screen["name"];

export type Density = "compact" | "default" | "spacious";
export type ThemeMode = "dark" | "light" | "system";
export type Accent = { kind: "theme" } | { kind: "preset"; id: string } | { kind: "custom"; hex: string };

/**
 * The Dashboard's widget kinds: the time widgets, an agent-made widget rlx draws from a spec
 * ("declarative"), and "Ask an agent". The general-user kinds (the Slack and Gmail digests, the
 * generic connector widget, Custom HTML) are deprecated: stored ones stay in the host's data,
 * but aren't shown (src/core/settings.ts).
 */
export const WIDGET_TYPES = ["clock", "timer", "pomodoro", "declarative", "ask"] as const;
export type WidgetType = (typeof WIDGET_TYPES)[number];

export interface WidgetInstance {
  id: string;
  type: WidgetType;
  /** For "declarative": the spec rlx draws it from. The core validates it before it is added. */
  spec?: WidgetSpec;
  /** Which Claude account its refreshes use; Auto when absent. */
  account?: AccountChoice;
}

/**
 * The host's app settings: they live with the host's rlx and every device connected to it sees
 * the same values (owner brief, remote and multi-device §4: theme and layout).
 */
export interface AppSettings {
  family: ThemeFamily;
  mode: ThemeMode;
  accent: Accent;
  density: Density;
  /** The Dashboard's widgets, in order. */
  widgets: WidgetInstance[];
}

/**
 * This device's own settings: they stay on this device (localStorage) and never reach the host.
 * Developer mode is gone (Developer is always on); a stored `devMode` stays as it was, unread.
 */
export interface DeviceSettings {
  /** The rlx home the local engine adapter uses; empty means the sandbox (~/.rlx-sandbox). */
  engineHome: string;
  /** The terminals' font family; empty means the theme's monospace. */
  terminalFont: string;
  /** The terminals' font size in px, before a view fits it to the agent's pane. */
  terminalFontSize: number;
}

export const DEVICE_SETTING_KEYS = ["engineHome", "terminalFont", "terminalFontSize"] as const satisfies readonly (keyof DeviceSettings)[];

/** The terminal font size's range and default. */
export const TERMINAL_FONT_SIZES = { min: 9, max: 20, default: 13 } as const;
/** A terminal font family's longest value (a family list). */
export const TERMINAL_FONT_MAX = 200;

/** Both, as one view for the screens; the core routes each key to its store. */
export type Settings = AppSettings & DeviceSettings;

/** A mock system notification, as a loud widget or a timer fires it. Open goes to the Dashboard. */
export interface Notice {
  id: string;
  title: string;
  body: string;
  widgetId?: string;
}

export interface Toast {
  id: string;
  text: string;
  tone: "info" | "success" | "warning" | "error";
}

/** What only this window knows: where it is, its toasts, and whether About is open. */
export interface UiState {
  history: Screen[];
  index: number;
  toasts: Toast[];
  aboutOpen: boolean;
}

/** What the screens read: the core's snapshot plus the window's own state. */
export type AppState = CoreSnapshot & UiState;

export const DEFAULT_WIDGETS: WidgetInstance[] = [
  { id: "w-clock", type: "clock" },
  { id: "w-pomodoro", type: "pomodoro" },
  { id: "w-timer", type: "timer" },
  { id: "w-prs", type: "declarative", spec: OPEN_PRS_SPEC },
  { id: "w-ask", type: "ask" },
];

export const DEFAULT_SETTINGS: Settings = {
  family: "rlx",
  mode: "dark",
  accent: { kind: "theme" },
  density: "default",
  engineHome: "",
  terminalFont: "",
  terminalFontSize: TERMINAL_FONT_SIZES.default,
  widgets: DEFAULT_WIDGETS,
};

export function screenTitle(screen: Screen): string {
  switch (screen.name) {
    case "home":
      return "Dashboard";
    case "runs":
      return "Runs";
    case "settings":
      return "Settings";
    case "fleet":
    case "project":
      return "Fleet";
    case "agent":
      return screen.label;
  }
}
