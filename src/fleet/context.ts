/**
 * The fleet shell's context for the screens (FleetProvider.tsx provides it): one FleetSource for
 * the window (./source.ts), where new agents start, and the actions with their outcome.
 */
import { createContext, useContext } from "react";
import { failureText } from "../terminal/types.ts";
import type { FleetSource, FleetState, Presence } from "./source.ts";
import { PAUSE_NEEDS, PAUSE_UNSUPPORTED, type ActionOutcome, type FleetAction, type FleetBackend, type FleetProject, type HostSetting } from "./types.ts";

/** An action that starts an agent again on its own host. */
export type StartAgain = Extract<FleetAction, { kind: "restart" | "resume" }>;

/** What a held Restart or Resume says while the last one is on its way. */
export const STARTING_AGAIN = "rlx hasn't answered this agent's last start yet.";

/** One agent of one project, as a key. */
export function agentKey(project: string, label: string): string {
  return JSON.stringify([project, label]);
}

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
  /**
   * An agent's Restart or Resume, one at a time per agent: from the call until rlx answers (or the
   * call fails), a second one for that agent sends nothing and gives null. Other agents, and this
   * agent's Stop, Pause and Tell, are not held.
   */
  startAgain(action: StartAgain, done: string): Promise<ActionOutcome | null>;
  /** That agent's Restart or Resume is on its way to rlx (startAgain). */
  startingAgain(project: string, label: string): boolean;
  /**
   * This rlx pauses ONE agent (`fleet pause <label>`): null until asked, false after a pause rlx
   * couldn't read as one agent's (exit 2). Pause shows only while it is true.
   */
  canPause: boolean | null;
  /** Asks, once for the window, whether rlx pauses one agent (the core asks rlx once per run). */
  askPause(): void;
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

/** A capacity refusal's hint: only `retry_at <ISO time>` (rlx caee40c4b's `capacity_busy`), its sentence in the detail. */
const RETRY_AT = /^retry_at (\S+)$/;

/**
 * rlx's answer in words: its hint verbatim when it gave one. A hint that is only `retry_at <time>`
 * (a held Spawn or Restart, `capacity_busy`) is no sentence: the detail is said instead, with the
 * retry time in local time when it parses.
 */
export function outcomeText(outcome: ActionOutcome): string {
  const retry = outcome.hint ? RETRY_AT.exec(outcome.hint) : null;
  if (retry) {
    const at = Date.parse(retry[1]!);
    const said = outcome.detail ?? (outcome.error === "capacity_busy" ? "rlx is holding new agents while the machine is busy." : "rlx is holding it for now.");
    return Number.isNaN(at) ? said : `${said} Try again after ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
  }
  return outcome.hint ?? outcome.detail ?? outcome.error ?? "rlx didn't say why.";
}

/**
 * A refused pause as rlx wrote it: its code, its words, then its hint. The app's own "this rlx
 * can't pause one agent" in its words alone.
 */
export function pauseFailureText(outcome: ActionOutcome): string {
  if (outcome.error === PAUSE_UNSUPPORTED) return outcome.detail ?? PAUSE_NEEDS;
  const said = [outcome.error, outcome.detail].filter(Boolean).join(": ") || "rlx didn't say why.";
  return outcome.hint ? `${said} — ${outcome.hint}` : said;
}

export function failedOutcome(error: unknown): ActionOutcome {
  return { ok: false, error: "failed", ref: null, hint: null, detail: failureText(error), data: null };
}

