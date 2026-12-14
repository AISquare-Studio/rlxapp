import type { RunState, RunSummary } from "./types.ts";

export const STATE_LABEL: Record<RunState, string> = {
  queued: "Queued",
  running: "Running",
  "needs-you": "Needs you",
  done: "Done",
  failed: "Failed",
};

/**
 * The output schema of a WidgetAuthor run (architecture §5.4): `{ spec }`, a declarative widget
 * spec (src/core/widgetSpec.ts). No place for HTML: Custom HTML widgets are deprecated.
 */
export function widgetAuthorSchema(): { $id: string } {
  return { $id: "rlx.widget-author.v1" };
}

/** A chat turn in an agent's channel: a Task for that agent that no job fired. */
export function isChatTurn(run: Pick<RunSummary, "kind" | "agentId" | "jobId">): boolean {
  return run.kind === "task" && run.agentId !== undefined && run.jobId === undefined;
}

/** A run an agent's job fired (its schedule, or Wake now). */
export function isAgentRun(run: Pick<RunSummary, "agentId" | "jobId">): run is { agentId: string; jobId: string } {
  return run.agentId !== undefined && run.jobId !== undefined;
}

/** The runs the preview's Runs screen lists: the owner's tasks and agents' runs, not chat, widget refreshes or checks. */
export function taskRuns(runs: RunSummary[]): RunSummary[] {
  return runs.filter((r) => r.kind === "task" && !isChatTurn(r));
}
