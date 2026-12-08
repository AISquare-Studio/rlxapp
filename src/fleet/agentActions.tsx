/**
 * An agent's lifecycle actions, as the TUI's agent menu offers them (cli/ui/agent_menu.py), each
 * one `rlx fleet …`: Tell while it has a process; Resume on a paused one (rlx 0.10.2.1 resumes
 * an agent with `fleet restart`); Stop on a live, paused or exited one; Restart on every one but
 * a paused one. Stop and Restart confirm; the rest don't. Restart and Resume start the agent again
 * on its OWN host, whatever fleet.host says (rlx 0.11.0's rule): a tmux agent waits for the
 * fleet's tmux server to run, so rlx never starts it from inside the app. An rlxd agent doesn't
 * wait: rlx starts rlxd detached from its caller. The core checks the same (src-tauri/src/rlx).
 */
import { useState, type ReactNode } from "react";
import type { MenuItem } from "../ui/MoreMenu.tsx";
import { ConfirmDialog, StopDialog, TellDialog } from "./dialogs.tsx";
import { useFleet } from "./context.ts";
import { START_FLEET, isLive, type FleetAgent, type FleetProject } from "./types.ts";

type Dialog = "tell" | "stop" | "restart" | null;

export interface AgentActions {
  /** The one primary action for its state. */
  primary: { label: string; onSelect: () => void; disabled: boolean; title?: string } | null;
  /** The rest, for its ⋯ menu. */
  more: MenuItem[];
  /** Why a start is refused, when it is. */
  gate: string | null;
  /** The open dialog, if any. */
  dialog: ReactNode;
}

const STOPPABLE = new Set(["working", "waiting", "attention", "limited", "unknown", "exited", "paused"]);

export function useAgentActions(project: FleetProject, agent: FleetAgent): AgentActions {
  const { act, state } = useFleet();
  const [dialog, setDialog] = useState<Dialog>(null);
  const live = isLive(agent);
  const paused = agent.state === "paused";
  const gate = agent.host === "tmux" && !state.server ? START_FLEET : null;
  const at = { project: project.id, label: agent.label };

  const resume = () => void act({ kind: "resume", ...at }, `Resuming ${agent.label}`);
  const more: MenuItem[] = [];
  if (STOPPABLE.has(agent.state)) more.push({ label: "Stop…", onSelect: () => setDialog("stop") });
  if (!paused && live) more.push({ label: "Restart…", onSelect: () => setDialog("restart"), disabled: Boolean(gate) });

  let primary: AgentActions["primary"] = null;
  if (live) primary = { label: "Tell…", onSelect: () => setDialog("tell"), disabled: false };
  else if (paused) primary = { label: "Resume", onSelect: resume, disabled: Boolean(gate), title: gate ?? undefined };
  else primary = { label: "Restart…", onSelect: () => setDialog("restart"), disabled: Boolean(gate), title: gate ?? undefined };

  const close = () => setDialog(null);
  const node =
    dialog === "tell" ? (
      <TellDialog label={agent.label} onClose={close} onSend={(text) => void act({ kind: "tell", ...at, text }, `Told ${agent.label}`)} />
    ) : dialog === "stop" ? (
      <StopDialog
        label={agent.label}
        project={project.name}
        remove={!live && !paused}
        onClose={close}
        onStop={(force) => void act({ kind: "stop", ...at, force }, `Stopped ${agent.label}`)}
      />
    ) : dialog === "restart" ? (
      <ConfirmDialog title={`Restart ${agent.label}?`} confirm={`Restart ${agent.label}`} onClose={close} onConfirm={() => void act({ kind: "restart", ...at }, `Restarting ${agent.label}`)}>
        <p>
          {live ? `rlx ends ${agent.label}'s process and starts it again in its pane, ` : `rlx starts ${agent.label} again, `}
          with its task, worktree and session.
        </p>
        <p className="muted">
          Runs <code>rlx fleet restart {agent.label}</code>.
        </p>
      </ConfirmDialog>
    ) : null;

  return { primary, more, gate, dialog: node };
}
