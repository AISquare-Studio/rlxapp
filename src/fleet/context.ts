/**
 * The fleet shell's context for the screens (FleetProvider.tsx provides it): one FleetSource for
 * the window (./source.ts), where new agents start, and the actions with their outcome.
 */
import { createContext, useContext } from "react";
import { failureText } from "../terminal/types.ts";
import type { FleetSource, FleetState, Presence } from "./source.ts";
import type { ActionOutcome, FleetAction, FleetBackend, FleetProject, HostSetting } from "./types.ts";

/** Where new agents start, and whether that host is running (so a spawn may go). */
export interface SpawnHost {
  value: "tmux" | "rlxd";
  /** rlx said so (spawn_host or config get); else tmux is assumed. */
  known: boolean;
  /** fleet.host can be changed: rlx 0.11.0 or later. null until asked. */
  supported: boolean | null;
  running: boolean;
}

export interface FleetContextValue {
  source: FleetSource;
  state: FleetState;
  backend: FleetBackend;
  host: SpawnHost;
  /** The fleet.host setting as rlx last said it (null until asked). */
  hostSetting: HostSetting | null;
  /** Asks rlx for fleet.host again. */
  readHost(): Promise<HostSetting | null>;
  /**
   * Asks rlx for fleet.host again, unless it was asked (or answered) within the fleet source's
   * focus staleness (REFRESH.focusStaleMs, 10 s): what the window coming back does.
   */
  readHostIfStale(): void;
  setHost(value: string): Promise<HostSetting | null>;
  /** Runs an action through rlx: a toast with what it did (or rlx's hint), then a read. */
  act(action: FleetAction, done: string): Promise<ActionOutcome>;
  spawnOpen: { projectId?: string } | null;
  openSpawn(projectId?: string): void;
  closeSpawn(): void;
  liveCount: number;
  /** The window shows (not hidden or minimised): terminal views stay open only then. */
  visible: boolean;
  /** The sidebar lists every project, not only those with agents (for this window). */
  allProjects: boolean;
  setAllProjects(all: boolean): void;
}

export const FleetContext = createContext<FleetContextValue | null>(null);

export function useFleet(): FleetContextValue {
  const value = useContext(FleetContext);
  if (!value) throw new Error("useFleet outside <FleetProvider>");
  return value;
}

export function findProject(state: FleetState, id: string): FleetProject | undefined {
  return state.projects.find((p) => p.id === id);
}

/** Whether the window shows, and has focus. */
export function currentPresence(): Presence {
  if (typeof document === "undefined" || document.visibilityState === "hidden") return "hidden";
  return document.hasFocus() ? "focused" : "background";
}

/** rlx's answer in words: its hint verbatim when it gave one. */
export function outcomeText(outcome: ActionOutcome): string {
  return outcome.hint ?? outcome.detail ?? outcome.error ?? "rlx didn't say why.";
}

export function failedOutcome(error: unknown): ActionOutcome {
  return { ok: false, error: "failed", ref: null, hint: null, detail: failureText(error), data: null };
}

