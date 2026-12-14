/**
 * A project, as the TUI's project view (cli/ui/views/project.py): Manager (its team, and the
 * manager's terminal, which the TerminalDeck draws below), Board, and Settings (its facts, and
 * pausing or resuming its agents). Everything is rlx's word; nothing here starts a fleet.
 */
import { useApp } from "../state/context.ts";
import type { ProjectTab } from "../state/model.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { Icon } from "../ui/Icon.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { useAgentActions } from "./agentActions.tsx";
import { Fact, Missing } from "./AgentView.tsx";
import { BoardTab } from "./Board.tsx";
import { findProject, useFleet } from "./context.ts";
import { RoleIcon, StateChip } from "./look.tsx";
import { managerOf, projectCounts, useDetail, useFleetCrumb } from "./model.ts";
import { START_FLEET, isLive, type FleetAgent, type FleetProject } from "./types.ts";

const TABS: { id: ProjectTab; label: string }[] = [
  { id: "manager", label: "Manager" },
  { id: "board", label: "Board" },
  { id: "settings", label: "Settings" },
];

export function ProjectView({ projectId, tab = "manager" }: { projectId: string; tab?: ProjectTab }) {
  const { state } = useFleet();
  const { navigate } = useApp();
  const project = findProject(state, projectId);
  if (!project) return <Missing what="this project" onBack={() => navigate({ name: "fleet" })} />;
  return <Project project={project} tab={tab} />;
}

function Project({ project, tab }: { project: FleetProject; tab: ProjectTab }) {
  const { navigate } = useApp();
  const { openSpawn, source } = useFleet();
  const crumbs = useFleetCrumb();
  return (
    <div className={`project-view project-view--${tab}`}>
      <CenterNav
        crumbs={crumbs}
        lead={<Icon name="folder" size={18} />}
        title={project.name}
        tabsLabel={`${project.name} tabs`}
        tabs={TABS.map((t) => ({ id: t.id, label: t.label, active: t.id === tab, onSelect: () => navigate({ name: "project", projectId: project.id, tab: t.id }) }))}
        actions={
          <>
            <button type="button" className="button button--sm button--primary" onClick={() => openSpawn(project.id)}>
              Spawn agent
            </button>
            <MoreMenu
              label={`${project.name} actions`}
              items={[
                { label: "Refresh", onSelect: () => source.changed(project.id) },
              ]}
            />
          </>
        }
      />
      {tab === "manager" ? <ManagerTab project={project} /> : null}
      {tab === "board" ? <BoardTab projectId={project.id} /> : null}
      {tab === "settings" ? <SettingsTab project={project} /> : null}
    </div>
  );
}

function TeamStrip({ project }: { project: FleetProject }) {
  const { navigate } = useApp();
  if (!project.agents.length) return null;
  return (
    <ul className="team-strip" aria-label={`${project.name}'s team`}>
      {project.agents.map((agent) => (
        <li key={agent.id}>
          <button type="button" className="team-strip__agent" onClick={() => navigate({ name: "agent", projectId: project.id, label: agent.label })}>
            <RoleIcon role={agent.role} />
            <span className="team-strip__label">{agent.label}</span>
            <StateChip state={agent.state} compact />
          </button>
        </li>
      ))}
    </ul>
  );
}

function ManagerTab({ project }: { project: FleetProject }) {
  const manager = managerOf(project);
  return (
    <div className="manager-tab">
      <TeamStrip project={project} />
      {manager ? <ManagerLine project={project} manager={manager} /> : <NoManager project={project} />}
    </div>
  );
}

/** The manager's state and its one action, above its terminal. */
function ManagerLine({ project, manager }: { project: FleetProject; manager: FleetAgent }) {
  const { navigate } = useApp();
  const { primary, gate, dialog } = useAgentActions(project, manager);
  const detail = useDetail(manager);
  const live = isLive(manager);
  return (
    <div className="manager-line">
      <span className="manager-line__who">
        <RoleIcon role="manager" /> {manager.label} <StateChip state={manager.state} />
      </span>
      {detail ? <span className="muted manager-line__detail">{detail}</span> : null}
      <span className="manager-line__actions">
        {!live && primary ? (
          <button type="button" className="button button--sm button--primary" disabled={primary.disabled} title={primary.title} onClick={primary.onSelect}>
            {primary.label}
          </button>
        ) : null}
        <button type="button" className="button button--sm" onClick={() => navigate({ name: "agent", projectId: project.id, label: manager.label })}>
          Open
        </button>
      </span>
      {gate && !live ? <p className="fleet-note muted">{gate}</p> : null}
      {dialog}
    </div>
  );
}

function NoManager({ project }: { project: FleetProject }) {
  const { act, host } = useFleet();
  return (
    <div className="empty manager-empty">
      <p>{project.listed ? `${project.name} has no manager running.` : "rlx didn't answer for this project."}</p>
      {project.listed ? (
        <>
          <button
            type="button"
            className="button button--primary"
            disabled={!host.running}
            title={host.running ? undefined : START_FLEET}
            onClick={() => void act({ kind: "spawn", project: project.id, role: "manager" }, `Starting ${project.name}'s manager`)}
          >
            Start the manager
          </button>
          {!host.running ? <p className="muted">{START_FLEET}</p> : null}
        </>
      ) : null}
    </div>
  );
}

function SettingsTab({ project }: { project: FleetProject }) {
  const { host } = useFleet();
  const { navigate } = useApp();
  const { live } = projectCounts(project);
  return (
    <div className="project-settings">
      <dl className="fleet-facts">
        <Fact name="Name" value={project.name} />
        <Fact name="Id" value={project.id} mono />
        {project.codename ? <Fact name="Codename" value={project.codename} mono /> : null}
        {project.root ? <Fact name="Folder" value={project.root} mono /> : null}
        {project.group ? <Fact name="Group" value={project.group} /> : null}
        {project.tmuxSession ? <Fact name="tmux session" value={project.tmuxSession} mono /> : null}
        <Fact name="New agents start in" value={host.value} />
        <Fact name="Agents" value={`${project.agents.length} shown, ${live} live${project.ended ? `, ${project.ended} ended` : ""}`} />
      </dl>
      <section className="settings__section" aria-labelledby="project-agents-title">
        <h2 id="project-agents-title">New agents</h2>
        <p className="muted">
          Where new agents start is a fleet-wide setting:{" "}
          <button type="button" className="link-button" onClick={() => navigate({ name: "settings", section: "developer" })}>
            Settings › Developer
          </button>
          .
        </p>
      </section>
    </div>
  );
}
