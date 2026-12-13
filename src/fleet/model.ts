/**
 * The fleet shell's pure parts: what the screens derive from rlx's fleet (counts, which agent a
 * screen shows, a view's key), the Spawn form's rules, and words for times and states.
 */
import { useSyncExternalStore } from "react";
import { useApp } from "../state/context.ts";
import type { Screen } from "../state/model.ts";
import type { TerminalHost } from "../terminal/types.ts";
import type { IconName } from "../ui/Icon.tsx";
import { useTick } from "../widgets/ticker.ts";
import { LABEL_MAX, LABEL_RULE, isLive, type FleetAction, type FleetAgent, type FleetProject } from "./types.ts";

/** What starts a fleet, from a terminal in the project's folder (the app never runs it). */
export const START_COMMAND = "rlx fleet spawn manager";

/** Terminal views kept open at once (scripts/mac-terminal-check.sh measures the app with 10). */
export const MAX_VIEWS = 10;

/** Where an agent's terminal runs, said small by its name (rlx 0.11.0's fleet `host`). */
export const HOST_TITLE: Record<TerminalHost, string> = {
  tmux: "Runs in tmux",
  rlxd: "Runs in rlxd",
};

const ROLE_ICON: Record<string, IconName> = {
  manager: "compass",
  planner: "compass",
  coder: "code",
  tester: "flask",
  runner: "flask",
  reviewer: "eye",
  "ui-tester": "globe",
  validator: "shield",
};

export function roleIcon(role: string | null): IconName {
  return (role && ROLE_ICON[role]) || "bot";
}

export const STATE_LABEL: Record<string, string> = {
  working: "Working",
  waiting: "Waiting",
  attention: "Needs you",
  limited: "Limited",
  paused: "Paused",
  exited: "Exited",
  lost: "Lost",
  unknown: "Unknown",
};

/** What each state means (the TUI's AGENT_STATE_WORDS, shortened). */
export const STATE_HELP: Record<string, string> = {
  working: "Working on its turn",
  waiting: "Waiting for its next message",
  attention: "Asks you something",
  limited: "Its account hit a usage limit",
  paused: "Paused: its task, worktree and session are kept",
  exited: "Its program ended",
  lost: "Its pane is gone",
  unknown: "rlx can't tell",
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}

export function projectCounts(project: FleetProject) {
  let live = 0;
  let attention = 0;
  let limited = 0;
  for (const agent of project.agents) {
    if (isLive(agent)) live += 1;
    if (agent.state === "attention") attention += 1;
    if (agent.state === "limited") limited += 1;
  }
  return { live, attention, limited };
}

export function managerOf(project: FleetProject): FleetAgent | undefined {
  return project.agents.find((a) => a.role === "manager" || a.label === "manager");
}

/** The project a screen is about, if any. */
export function screenProject(screen: Screen): string | null {
  return screen.name === "project" || screen.name === "agent" ? screen.projectId : null;
}

/** Whether a screen shows a terminal below its header (an agent, or a project's Manager tab). */
export function showsTerminal(screen: Screen): boolean {
  return screen.name === "agent" || (screen.name === "project" && (screen.tab ?? "manager") === "manager");
}

/** The agent a screen shows the terminal of: the agent's, or a project's manager on its Manager tab. */
export function screenAgent(screen: Screen, projects: FleetProject[]): { project: FleetProject; agent: FleetAgent } | null {
  if (!showsTerminal(screen) || (screen.name !== "agent" && screen.name !== "project")) return null;
  const project = projects.find((p) => p.id === screen.projectId);
  if (!project) return null;
  const agent = screen.name === "agent" ? project.agents.find((a) => a.label === screen.label) : managerOf(project);
  return agent ? { project, agent } : null;
}

/** A view per pane or PTY: a restarted agent's new pane (or PTY) is a new view. */
export function viewKey(project: string, agent: FleetAgent): string | null {
  const target = agent.target;
  if (!target) return null;
  const where = target.host === "rlxd" ? `rlxd/${target.ptyId}` : `tmux/${target.socket}/${target.paneId}`;
  return `${project}/${agent.label}/${where}`;
}

/** Why a new label won't do, or null (rlx's rule, and "manager" is the manager's). */
export function labelProblem(label: string): string | null {
  const value = label.trim();
  if (!value) return null;
  if (value === "manager") return "manager is the manager's label.";
  if (!LABEL_RULE.test(value)) return `2 to ${LABEL_MAX} characters: a lowercase letter, then lowercase letters, digits or -.`;
  return null;
}

/** The Spawn form's fields as rlx's spawn takes them: only what was filled in. */
export function spawnAction(fields: { project: string; role: string; label: string; task: string; account: string; prompt: string }): FleetAction {
  const action: Extract<FleetAction, { kind: "spawn" }> = { kind: "spawn", project: fields.project, role: fields.role };
  if (fields.label.trim()) action.label = fields.label.trim();
  if (fields.task) action.task = fields.task;
  if (fields.account.trim()) action.account = fields.account.trim();
  if (fields.prompt.trim()) action.prompt = fields.prompt;
  return action;
}

/**
 * rlx's countdown in a limited agent's detail (`limit resets in 2h 10m (12:30)`, rlx
 * fdd9fbcee's COUNTDOWN): the one part of a snapshot that changes with the clock alone, so the
 * follow stream prints no line for it. The screens count it down here, from `limitResetsAt`.
 */
const COUNTDOWN = /limit resets (?:in [0-9dhm ]*[0-9dhm]|now)( \([^)]*\))?/;

/** How far off `until` is, in rlx's words (core.claude_accounts.format_reset, rlx fdd9fbcee). */
export function resetDistance(until: number, now: number): string {
  const remaining = until - now;
  if (remaining <= 0) return "now";
  const totalMinutes = Math.floor(remaining / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (remaining < 60 * 60_000) return `in ${Math.max(minutes, 1)}m`;
  if (days === 0) return minutes === 0 ? `in ${hours}h` : `in ${hours}h ${String(minutes).padStart(2, "0")}m`;
  return hours === 0 ? `in ${days}d` : `in ${days}d ${hours}h`;
}

/** Whether an agent's detail counts down (so it repaints every minute). */
export function countsDown(agent: Pick<FleetAgent, "detail" | "limitResetsAt">): boolean {
  return Boolean(agent.detail && agent.limitResetsAt && COUNTDOWN.test(agent.detail));
}

/** An agent's detail as of `now`: its limit countdown counted from `limitResetsAt`, the rest as rlx wrote it. */
export function liveDetail(agent: Pick<FleetAgent, "detail" | "limitResetsAt">, now: number): string | null {
  const { detail, limitResetsAt } = agent;
  if (!detail || !limitResetsAt) return detail;
  const until = Date.parse(limitResetsAt);
  if (Number.isNaN(until)) return detail;
  return detail.replace(COUNTDOWN, (_match, clock: string | undefined) => {
    const distance = resetDistance(until, now);
    return distance === "now" ? "limit resets now" : `limit resets ${distance}${clock ?? ""}`;
  });
}

/** An agent's detail as the screens show it: a limit countdown repaints every minute on the shared ticker (none while hidden). */
export function useDetail(agent: FleetAgent): string | null {
  const now = useTick(countsDown(agent) ? "minute" : null);
  return liveDetail(agent, now);
}

/** A time as the screens show it; rlx's text when it isn't one. */
export function when(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The window's one-side width: the sidebar folds away and the Fleet screen shows the tree. */
export const NARROW_QUERY = "(max-width: 719.98px)";

function subscribeNarrow(listener: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) return () => undefined;
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.(NARROW_QUERY).matches),
    () => false,
  );
}

/** In a narrow window (one side at a time), the crumb back to the fleet's tree; none otherwise. */
export function useFleetCrumb(): { label: string; onSelect: () => void }[] {
  const narrow = useNarrow();
  const { navigate } = useApp();
  return narrow ? [{ label: "Fleet", onSelect: () => navigate({ name: "fleet" }) }] : [];
}
