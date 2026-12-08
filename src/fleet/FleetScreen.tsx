/**
 * The Fleet screen, where the window opens: how the fleet is (rlx's projects with their agents
 * needing you), or why there is none and the command that starts one. The app starts nothing.
 * In a narrow window it is the sidebar's tree itself (one side at a time).
 */
import { Fragment, useEffect, useState } from "react";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { Icon } from "../ui/Icon.tsx";
import { useFleet } from "./context.ts";
import { RoleIcon, StateChip } from "./look.tsx";
import { START_COMMAND, projectCounts, useNarrow } from "./model.ts";
import { FleetSidebar } from "./Sidebar.tsx";
import { NO_FLEET } from "../terminal/types.ts";

/** How long the copy button says the command was copied. */
export const COPIED_MS = 2000;

/**
 * A word's pieces, each ending at a '/': a path may break after one, and nowhere else. No regex
 * lookbehind: WebKit before Safari 16.4 can't parse one, and the app runs on older Macs.
 */
function wordPieces(word: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (let slash = word.indexOf("/"); slash !== -1; slash = word.indexOf("/", slash + 1)) {
    pieces.push(word.slice(start, slash + 1));
    start = slash + 1;
  }
  if (start < word.length || pieces.length === 0) pieces.push(word.slice(start));
  return pieces;
}

/**
 * A command to copy: the text, and one button that copies it. A narrow window wraps it between
 * its words, or in a path after a '/' (`<wbr>`, which adds no text), never elsewhere in a word;
 * what is copied is the command exactly. Once copied, the button shows a check for a moment (and
 * says so to a screen reader): nothing is added beside it, so the command's box keeps its width.
 */
export function CopyCommand({ command, testId = "start-command" }: { command: string; testId?: string }) {
  // Each copy counts, so copying again shows the check for its own full moment.
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="copy-command">
      <code data-testid={testId}>
        {command.split(" ").map((word, i) => (
          <Fragment key={i}>
            {i > 0 ? " " : null}
            {wordPieces(word).map((piece, j) => (
              <Fragment key={j}>
                {j > 0 ? <wbr /> : null}
                <span className="copy-command__piece">{piece}</span>
              </Fragment>
            ))}
          </Fragment>
        ))}
      </code>
      <button
        type="button"
        className="icon-button icon-button--sm"
        aria-label="Copy the command"
        title={copied ? "Copied" : "Copy"}
        onClick={() => {
          void navigator.clipboard
            ?.writeText(command)
            .then(() => setCopied((n) => n + 1))
            .catch(() => setCopied(0));
        }}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
      </button>
      <span className="visually-hidden" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

export function NoFleet() {
  return (
    <div className="no-fleet" data-testid="no-fleet">
      <h2>{NO_FLEET}</h2>
      <p className="muted">rlx.app shows your fleet; it never starts one. In a terminal, in your project's folder:</p>
      <CopyCommand command={START_COMMAND} />
      <p className="muted">
        Or run <code>rlx</code> and press Start fleet. The app sees the fleet as soon as its tmux server is up.
      </p>
    </div>
  );
}

/** The no-fleet words under the tree, in a narrow window. */
function NoFleetHere() {
  const { state } = useFleet();
  return state.status?.state === "no-fleet" ? <NoFleet /> : null;
}

export function FleetScreen() {
  const narrow = useNarrow();
  if (narrow) {
    return (
      <nav className="fleet-screen fleet-screen--narrow" aria-label="Navigation">
        <FleetSidebar />
        <NoFleetHere />
      </nav>
    );
  }
  return <FleetOverview />;
}

function FleetOverview() {
  const { state, liveCount, openSpawn } = useFleet();
  const { navigate } = useApp();
  const status = state.status;
  const projects = state.projects.filter((p) => p.agents.length > 0);
  const needs = state.projects.flatMap((project) => project.agents.filter((a) => a.state === "attention" || a.state === "limited").map((agent) => ({ project, agent })));
  return (
    <div className="fleet-screen">
      <CenterNav
        title="Fleet"
        lead={<Icon name="fleet" size={18} />}
        actions={
          <button type="button" className="button button--sm button--primary" onClick={() => openSpawn()}>
            Spawn agent
          </button>
        }
      />
      {status === null ? (
        <p className="empty">{state.problem ?? "Reading the fleet…"}</p>
      ) : status.state === "unavailable" ? (
        <p className="empty">{status.reason}</p>
      ) : status.state === "no-fleet" ? (
        <NoFleet />
      ) : (
        <>
          <p className="muted fleet-summary" data-testid="fleet-summary">
            {liveCount} live {liveCount === 1 ? "agent" : "agents"} in {projects.length} {projects.length === 1 ? "project" : "projects"}
            {state.problem ? ` · ${state.problem}` : ""}
          </p>
          {needs.length ? (
            <section className="fleet-section" aria-labelledby="needs-title">
              <h2 id="needs-title" className="section-title">
                Needs you
              </h2>
              <ul className="fleet-cards">
                {needs.map(({ project, agent }) => (
                  <li key={`${project.id}/${agent.id}`}>
                    <button type="button" className="fleet-card" onClick={() => navigate({ name: "agent", projectId: project.id, label: agent.label })}>
                      <RoleIcon role={agent.role} />
                      <span className="fleet-card__name">{agent.label}</span>
                      <span className="muted fleet-card__where">{project.name}</span>
                      <StateChip state={agent.state} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section className="fleet-section" aria-labelledby="projects-title">
            <h2 id="projects-title" className="section-title">
              Projects
            </h2>
            {projects.length === 0 ? <p className="muted">No project has agents now.</p> : null}
            <ul className="fleet-cards">
              {projects.map((project) => {
                const { live, attention } = projectCounts(project);
                return (
                  <li key={project.id}>
                    <button type="button" className="fleet-card" onClick={() => navigate({ name: "project", projectId: project.id })}>
                      <Icon name="folder" size={16} />
                      <span className="fleet-card__name">{project.name}</span>
                      <span className="muted fleet-card__where">
                        {live} live{attention ? ` · ${attention} ${attention === 1 ? "needs" : "need"} you` : ""}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
