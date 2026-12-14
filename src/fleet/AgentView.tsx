/**
 * An agent: its header (role, label, state, account slot, task, branch, model), its details on
 * request, its actions through `rlx fleet …` (useAgentActions), and its real terminal below,
 * which the window's TerminalDeck draws.
 */
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { useAgentActions } from "./agentActions.tsx";
import { findProject, useFleet } from "./context.ts";
import { RoleIcon, StateChip } from "./look.tsx";
import { HOST_TITLE, useDetail, useFleetCrumb, when } from "./model.ts";
import { isLive, type FleetAgent, type FleetProject } from "./types.ts";

/** A screen for an agent or project the fleet doesn't list (any more). */
export function Missing({ what, onBack }: { what: string; onBack: () => void }) {
  const { state } = useFleet();
  return (
    <div className="fleet-screen">
      <CenterNav title={what} />
      <p className="empty">
        {state.status === null ? "Reading the fleet…" : `rlx doesn't list ${what} now.`}{" "}
        <button type="button" className="button button--sm" onClick={onBack}>
          Back to the fleet
        </button>
      </p>
    </div>
  );
}

export function AgentView({ projectId, label }: { projectId: string; label: string }) {
  const { state } = useFleet();
  const { navigate } = useApp();
  const project = findProject(state, projectId);
  const agent = project?.agents.find((a) => a.label === label);
  if (!project || !agent) return <Missing what={label} onBack={() => navigate({ name: "fleet" })} />;
  return <AgentHeader project={project} agent={agent} />;
}

function AgentHeader({ project, agent }: { project: FleetProject; agent: FleetAgent }) {
  const { navigate } = useApp();
  const { primary, more, gate, dialog } = useAgentActions(project, agent);
  const detail = useDetail(agent);
  const crumbs = [...useFleetCrumb(), { label: project.name, onSelect: () => navigate({ name: "project", projectId: project.id }) }];
  return (
    <div className="agent-head">
      <CenterNav
        crumbs={crumbs}
        lead={<RoleIcon role={agent.role} size={18} />}
        title={agent.label}
        actions={
          <>
            {primary ? (
              <button type="button" className="button button--sm button--primary" disabled={primary.disabled} title={primary.title} onClick={primary.onSelect}>
                {primary.label}
              </button>
            ) : null}
            {more.length ? <MoreMenu label={`${agent.label} actions`} items={more} /> : null}
          </>
        }
      />
      <div className="agent-facts" data-testid="agent-facts">
        <StateChip state={agent.state} />
        {agent.role ? <span>{agent.role}</span> : null}
        {agent.accountSlot !== null ? <span title="Account slot">#{agent.accountSlot}</span> : null}
        <span className="agent-facts__mono" title={HOST_TITLE[agent.host]}>
          {agent.host}
        </span>
        {agent.model ? <span title="Model">{agent.model}</span> : null}
        <details className="agent-details">
          <summary>Details</summary>
          <dl className="fleet-facts">
            {detail ? <Fact name="Now" value={detail} /> : null}
            {agent.taskId ? <Fact name="Task" value={agent.taskId} mono /> : null}
            {agent.branch ? <Fact name="Branch" value={agent.branch} mono /> : null}
            {agent.cwd ? <Fact name="Folder" value={agent.cwd} mono /> : null}
            <Fact name="Worktree" value={agent.worktree ? "Its own" : "The project's folder"} />
            {agent.persona ? <Fact name="Persona" value={agent.persona} /> : null}
            {agent.effort ? <Fact name="Effort" value={agent.effort} /> : null}
            {agent.limitResetsAt ? <Fact name="Limit resets" value={when(agent.limitResetsAt) ?? ""} /> : null}
            {agent.createdAt ? <Fact name="Started" value={when(agent.createdAt) ?? ""} /> : null}
            {agent.pausedAt ? <Fact name="Paused" value={when(agent.pausedAt) ?? ""} /> : null}
            {agent.endedAt ? <Fact name="Ended" value={`${when(agent.endedAt) ?? ""}${agent.exitStatus !== null ? ` (exit ${agent.exitStatus})` : ""}`} /> : null}
            <Fact name="Runs in" value={agent.host === "rlxd" ? "rlxd (its PTY host)" : "tmux"} />
            <Fact name="Id" value={agent.id} mono />
          </dl>
        </details>
      </div>
      {gate && !isLive(agent) ? (
        <p className="fleet-note muted" data-testid="start-gate">
          {gate}
        </p>
      ) : null}
      {dialog}
    </div>
  );
}

export function Fact({ name, value, mono = false }: { name: string; value: string; mono?: boolean }) {
  return (
    <>
      <dt>{name}</dt>
      <dd className={mono ? "agent-facts__mono" : undefined}>{value}</dd>
    </>
  );
}
