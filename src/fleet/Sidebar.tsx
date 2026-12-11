/**
 * The fleet sidebar, after the TUI's (cli/ui/sidebar.py): projects and their agents with state
 * chips, the live count, and Spawn. A project row opens its Manager · Board · Settings; an agent
 * row opens its terminal. Below 720 px the window shows one side at a time, as the TUI does
 * below 70 columns: the tree is then the Fleet screen itself.
 */
import { useState } from "react";
import { newName, newlyCreated, pendingFor } from "../core/dashboards/select.ts";
import { NameDialog } from "../screens/dashboardDialogs.tsx";
import { useApp } from "../state/context.ts";
import type { Screen } from "../state/model.ts";
import { Icon } from "../ui/Icon.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { useFleet } from "./context.ts";
import { RoleIcon, StateChip } from "./look.tsx";
import { HOST_TITLE, projectCounts, screenProject, stateLabel, useNarrow } from "./model.ts";
import type { FleetProject } from "./types.ts";

/** The fleet's status in a line, when there is something to say. */
function FleetStatusLine() {
  const { state } = useFleet();
  const narrow = useNarrow();
  if (state.status === null) return <p className="fleet-tree__note muted">{state.reading ? "Reading the fleet…" : (state.problem ?? "Reading the fleet…")}</p>;
  if (state.status.state === "unavailable") return <p className="fleet-tree__note muted">{state.status.reason}</p>;
  // A narrow window's Fleet screen says it in full under the tree.
  if (state.status.state === "no-fleet") return narrow ? null : <p className="fleet-tree__note muted">No rlx fleet is running.</p>;
  if (state.problem) return <p className="fleet-tree__note muted">{state.problem}</p>;
  return null;
}

/** The projects and their agents. */
export function FleetTree() {
  const { state, source, liveCount, openSpawn, allProjects: all, setAllProjects: setAll } = useFleet();
  const { screen, navigate } = useApp();
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const selected = screenProject(screen);
  const shown = state.projects.filter((p) => all || p.agents.length > 0 || !p.listed || p.id === selected);
  const hidden = state.projects.length - shown.length;

  const fold = (id: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="fleet-tree" data-testid="fleet-tree">
      <div className="fleet-tree__head">
        <span className="fleet-tree__title">Fleet</span>
        <span className="fleet-tree__live muted" data-testid="live-count" aria-label={`${liveCount} live agents`}>
          {liveCount} live
        </span>
        <button
          type="button"
          className={`icon-button icon-button--sm${state.reading ? " is-reading" : ""}`}
          aria-label="Refresh the fleet"
          title="Refresh"
          onClick={() => source.refresh()}
        >
          <Icon name="reset" size={14} />
        </button>
        <MoreMenu
          label="Fleet actions"
          icon="plus"
          items={[
            { label: "Spawn agent…", onSelect: () => openSpawn() },
            { label: "Refresh now", onSelect: () => source.refresh() },
            { label: all ? "Only projects with agents" : "Show every project", onSelect: () => setAll(!all) },
          ]}
        />
      </div>
      <button type="button" className="side-link fleet-tree__spawn" onClick={() => openSpawn(selected ?? undefined)}>
        <Icon name="plus" size={16} /> Spawn agent
      </button>
      <FleetStatusLine />
      <ul className="fleet-tree__projects" aria-label="Projects">
        {shown.map((project) => (
          <ProjectRow key={project.id} project={project} folded={folded.has(project.id)} onFold={() => fold(project.id)} onNavigate={navigate} screen={screen} />
        ))}
      </ul>
      {hidden > 0 ? (
        <button type="button" className="fleet-tree__more muted" onClick={() => setAll(true)}>
          {hidden} more {hidden === 1 ? "project" : "projects"} without agents
        </button>
      ) : null}
    </div>
  );
}

function ProjectRow({ project, folded, onFold, onNavigate, screen }: { project: FleetProject; folded: boolean; onFold: () => void; onNavigate: (s: Screen) => void; screen: Screen }) {
  const { live, attention, limited } = projectCounts(project);
  const active = screen.name === "project" && screen.projectId === project.id;
  return (
    <li className="fleet-project">
      <div className={`fleet-row fleet-row--project${active ? " is-active" : ""}`}>
        <button type="button" className="fleet-row__fold" aria-expanded={!folded} aria-label={`${folded ? "Show" : "Hide"} ${project.name}'s agents`} onClick={onFold}>
          <Icon name={folded ? "right" : "chevron-down"} size={14} />
        </button>
        <button
          type="button"
          className="fleet-row__main"
          aria-current={active ? "page" : undefined}
          aria-label={`${project.name}: ${project.listed ? `${live} live` : "not read"}${attention ? `, ${attention} ${attention === 1 ? "needs" : "need"} you` : ""}${limited ? `, ${limited} limited` : ""}`}
          onClick={() => onNavigate({ name: "project", projectId: project.id })}
        >
          <span className="fleet-row__name">{project.name}</span>
          {attention ? (
            <span className="fleet-count fleet-count--attention" title={`${attention} ${attention === 1 ? "needs" : "need"} you`}>
              {attention}
            </span>
          ) : null}
          {limited ? (
            <span className="fleet-count fleet-count--limited" title={`${limited} limited`}>
              {limited}
            </span>
          ) : null}
          <span className="fleet-count" title={`${live} live`}>
            {project.listed ? live : "?"}
          </span>
        </button>
        <MoreMenu
          label={`${project.name} actions`}
          className="fleet-row__menu"
          items={[
            { label: "Manager", onSelect: () => onNavigate({ name: "project", projectId: project.id, tab: "manager" }) },
            { label: "Board", onSelect: () => onNavigate({ name: "project", projectId: project.id, tab: "board" }) },
            { label: "Settings", onSelect: () => onNavigate({ name: "project", projectId: project.id, tab: "settings" }) },
          ]}
        />
      </div>
      {!folded && project.agents.length ? (
        <ul className="fleet-agents" aria-label={`${project.name}'s agents`}>
          {project.agents.map((agent) => {
            const current = screen.name === "agent" && screen.projectId === project.id && screen.label === agent.label;
            return (
              <li key={agent.id}>
                <button
                  type="button"
                  className={`fleet-row fleet-row--agent${current ? " is-active" : ""}`}
                  aria-current={current ? "page" : undefined}
                  aria-label={`${agent.label}: ${stateLabel(agent.state)}${agent.role ? `, ${agent.role}` : ""}${agent.accountSlot !== null ? `, account #${agent.accountSlot}` : ""}${agent.host === "rlxd" ? ", on rlxd" : ""}`}
                  data-testid="fleet-agent"
                  onClick={() => onNavigate({ name: "agent", projectId: project.id, label: agent.label })}
                >
                  <RoleIcon role={agent.role} />
                  <span className="fleet-row__name">{agent.label}</span>
                  {/* tmux is the default host: only an rlxd agent is marked. */}
                  {agent.host === "rlxd" ? (
                    <span className="fleet-row__host muted" title={HOST_TITLE.rlxd}>
                      rlxd
                    </span>
                  ) : null}
                  <StateChip state={agent.state} compact />
                  {agent.accountSlot !== null ? <span className="fleet-row__slot muted">#{agent.accountSlot}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * The sidebar's foot: the dashboards (each one, "+ New dashboard", and "Newly created" with a
 * count when agents made widgets no dashboard shows yet), then Settings; Runs in the browser
 * preview only.
 */
export function SidebarFoot() {
  const { screen, navigate, demo, state, core, now } = useApp();
  const [naming, setNaming] = useState(false);
  const view = state.dashboards;
  const current = screen.name === "home" ? (view?.dashboards.find((d) => d.id === screen.dashboardId) ?? view?.dashboards[0])?.id : undefined;
  const fresh = view ? newlyCreated(view, now()).length : 0;
  const items: { label: string; icon: "settings" | "tasks"; screen: Screen; active: boolean }[] = [
    { label: "Settings", icon: "settings", screen: { name: "settings" }, active: screen.name === "settings" },
  ];
  if (demo) items.unshift({ label: "Runs (preview)", icon: "tasks", screen: { name: "runs" }, active: screen.name === "runs" });
  return (
    <div className="fleet-foot">
      <p className="dash-nav__head" id="dashboards-head">
        Dashboards
      </p>
      <ul className="side-list dash-nav" aria-labelledby="dashboards-head">
        {(view?.dashboards ?? []).map((d) => {
          const active = d.id === current;
          // An agent's request to delete it (or a widget on it) waits there: a quiet dot here.
          const waiting = view ? pendingFor(view, d).length : 0;
          return (
            <li key={d.id}>
              <button
                type="button"
                className={`side-link${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                aria-label={waiting ? `${d.name}, ${waiting === 1 ? "a request waits" : `${waiting} requests wait`} for you` : undefined}
                onClick={() => navigate({ name: "home", dashboardId: d.id })}
              >
                <Icon name="grid" size={16} /> <span className="side-link__name">{d.name}</span>
                {waiting ? <span className="dot dash-nav__waiting" aria-hidden="true" data-testid="dashboard-waiting" /> : null}
              </button>
            </li>
          );
        })}
        {view ? (
          <li>
            <button type="button" className="side-link side-link--quiet" onClick={() => setNaming(true)}>
              <Icon name="plus" size={16} /> New dashboard
            </button>
          </li>
        ) : null}
        {view ? (
          <li>
            <button
              type="button"
              className={`side-link${screen.name === "newly" ? " is-active" : ""}`}
              aria-current={screen.name === "newly" ? "page" : undefined}
              aria-label={fresh ? `Newly created, ${fresh} new` : "Newly created"}
              onClick={() => navigate({ name: "newly" })}
            >
              <Icon name="sparkle" size={16} /> <span className="side-link__name">Newly created</span>
              {fresh ? <span className="fleet-count">{fresh}</span> : null}
            </button>
          </li>
        ) : null}
      </ul>
      <ul className="side-list">
        {items.map((item) => (
          <li key={item.label}>
            <button type="button" className={`side-link${item.active ? " is-active" : ""}`} aria-current={item.active ? "page" : undefined} onClick={() => navigate(item.screen)}>
              <Icon name={item.icon} size={16} /> {item.label}
            </button>
          </li>
        ))}
      </ul>
      {naming && view ? (
        <NameDialog
          title="New dashboard"
          action="Create"
          initial={newName(view)}
          onSave={(name) => core.applyDashboards({ op: "create_dashboard", name })}
          onClose={(result) => {
            setNaming(false);
            if (result?.id) navigate({ name: "home", dashboardId: result.id });
          }}
        />
      ) : null}
    </div>
  );
}

export function FleetSidebar() {
  return (
    <div className="fleet-sidebar">
      <FleetTree />
      <SidebarFoot />
    </div>
  );
}
