/**
 * An agent's lifecycle actions, as the TUI's agent menu offers them (cli/ui/agent_menu.py), each
 * one `rlx fleet …`: Tell while it has a process; Pause on a live one, only where rlx pauses ONE
 * agent (`fleet pause <label>`, rlx cdf875981: the core asks its help once per run); Resume on a
 * paused one (rlx resumes an agent with `fleet restart`); Stop on a live, paused or exited one;
 * Restart on every one but a paused one. Stop, Pause and Restart confirm; the rest don't. Restart
 * and Resume start the agent again on its OWN host, whatever fleet.host says (rlx 0.11.0's rule):
 * a tmux agent waits for the fleet's tmux server to run, so rlx never starts it from inside the
 * app, unless the core says the relaxed tmux rule applies to its project (`startsTmux`: macOS, an
 * rlx that starts the server disclaimed, tmux 3.2 or newer, the run not strict). An rlxd agent
 * doesn't wait: rlx starts rlxd detached from its caller. Stop and Pause start nothing, so they
 * wait for no host; rlx's own refusal is shown as it wrote it. The core checks the same
 * (src-tauri/src/rlx). From the click until rlx answers, an agent's Restart and Resume are held
 * (startAgain): a second click sends nothing, wherever it is offered; Stop, Pause and Tell aren't.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { MenuItem } from "../ui/MoreMenu.tsx";
import { ConfirmDialog, PauseDialog, StopDialog, TellDialog } from "./dialogs.tsx";
import { STARTING_AGAIN, useFleet } from "./context.ts";
import { START_FLEET, isLive, type FleetAgent, type FleetProject } from "./types.ts";

type Dialog = "tell" | "stop" | "pause" | "restart" | null;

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
  const { act, startAgain, startingAgain, state, canPause, askPause } = useFleet();
  const [dialog, setDialog] = useState<Dialog>(null);
  const live = isLive(agent);
  const paused = agent.state === "paused";
  // The core's word on the relaxed tmux rule: where it applies, rlx may start the server.
  const gate = agent.host === "tmux" && !state.server && !project.startsTmux ? START_FLEET : null;
  const at = { project: project.id, label: agent.label };
  // This agent's last Restart or Resume is on its way to rlx: no second one until it answers.
  const starting = startingAgain(project.id, agent.label);
  const held = Boolean(gate) || starting;
  const why = gate ?? (starting ? STARTING_AGAIN : undefined);
  // Pause: a live agent's, and only while rlx said it pauses one agent.
  const pausable = live && canPause === true;

  // The first live agent's actions ask whether rlx pauses one agent (once for the window).
  useEffect(() => {
    if (live) askPause();
  }, [live, askPause]);

  const resume = () => void startAgain({ kind: "resume", ...at }, `Resuming ${agent.label}`);
  const more: MenuItem[] = [];
  if (pausable) more.push({ label: "Pause…", onSelect: () => setDialog("pause") });
  if (STOPPABLE.has(agent.state)) more.push({ label: "Stop…", onSelect: () => setDialog("stop") });
  if (!paused && live) more.push({ label: "Restart…", onSelect: () => setDialog("restart"), disabled: held });

  let primary: AgentActions["primary"] = null;
  if (live) primary = { label: "Tell…", onSelect: () => setDialog("tell"), disabled: false };
  else if (paused) primary = { label: "Resume", onSelect: resume, disabled: held, title: why };
  else primary = { label: "Restart…", onSelect: () => setDialog("restart"), disabled: held, title: why };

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
    ) : dialog === "pause" && pausable ? (
      <PauseDialog label={agent.label} onClose={close} onPause={() => void act({ kind: "pause", ...at }, `Paused ${agent.label}`)} />
    ) : dialog === "restart" ? (
      <ConfirmDialog title={`Restart ${agent.label}?`} confirm={`Restart ${agent.label}`} onClose={close} onConfirm={() => void startAgain({ kind: "restart", ...at }, `Restarting ${agent.label}`)}>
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
