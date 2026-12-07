import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DevNav } from "../screens/Developer.tsx";
import { useApp } from "../state/context.ts";
import { resolveTheme } from "../theme/themes.ts";
import { useOsDark } from "../theme/useOsDark.ts";
import { Icon } from "../ui/Icon.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { terminalBackend } from "./backend.ts";
import { TerminalView, type TerminalHandle } from "./TerminalView.tsx";
import { NO_FLEET, failureText, unavailableReason, type TerminalAgent, type TerminalBackend, type TerminalHost, type TerminalStatus } from "./types.ts";
import "./terminal.css";

const STATE_LABEL: Record<string, string> = {
  live: "Live",
  waiting: "Waiting",
  paused: "Paused",
  exited: "Exited",
  lost: "Lost",
  unknown: "Pane",
};

/** Where an agent's terminal runs, said small by its name. */
const HOST_TITLE: Record<TerminalHost, string> = {
  tmux: "Runs in tmux",
  rlxd: "Runs in rlxd",
};

/** Agents by project, in the order they came. */
function byProject(agents: TerminalAgent[]): [string, TerminalAgent[]][] {
  const groups = new Map<string, TerminalAgent[]>();
  for (const agent of agents) groups.set(agent.project, [...(groups.get(agent.project) ?? []), agent]);
  return [...groups];
}

interface Found {
  status: TerminalStatus | null;
  agents: TerminalAgent[];
  problem: string | null;
}

/**
 * Whether the backend can show anything, and the agents if so. Listing them can still find that
 * nothing can be shown (no tmux, and no agent on rlxd): that is said as the status is.
 */
async function find(backend: TerminalBackend): Promise<Found> {
  try {
    const status = await backend.status();
    return { status, agents: status.state === "ready" ? await backend.agents() : [], problem: null };
  } catch (error) {
    const reason = unavailableReason(error);
    if (reason !== null) return { status: { state: "unavailable", reason }, agents: [], problem: null };
    return { status: null, agents: [], problem: failureText(error) };
  }
}

/**
 * Developer › Terminals: the fleet's agents (rlx's `fleet ls`), and a real terminal on the one
 * picked. Views stay open (and streaming) while another is shown; closing one detaches it, and
 * the agent goes on.
 */
export default function TerminalsScreen({ backend: given }: { backend?: TerminalBackend }) {
  const backend = useMemo(() => given ?? terminalBackend(), [given]);
  const { state } = useApp();
  const osDark = useOsDark();
  const theme = resolveTheme(state.settings.family, state.settings.mode, osDark);
  const [status, setStatus] = useState<TerminalStatus | null>(null);
  const [agents, setAgents] = useState<TerminalAgent[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const handles = useRef(new Map<string, TerminalHandle>());

  const apply = useCallback((found: Found) => {
    if (found.status) setStatus(found.status);
    setAgents(found.agents);
    setProblem(found.problem);
  }, []);
  const load = useCallback(() => void find(backend).then(apply), [backend, apply]);

  useEffect(() => {
    let current = true;
    void find(backend).then((found) => current && apply(found));
    return () => {
      current = false;
    };
  }, [backend, apply]);

  const show = (agent: TerminalAgent) => {
    if (!agent.target) return;
    setOpen((ids) => (ids.includes(agent.id) ? ids : [...ids, agent.id]));
    setActive(agent.id);
    requestAnimationFrame(() => handles.current.get(agent.id)?.focus());
  };
  const close = (id: string) => {
    setOpen((ids) => ids.filter((x) => x !== id));
    setActive((current) => (current === id ? null : current));
  };

  const shown = agents.find((a) => a.id === active) ?? null;
  const noFleet = status?.state === "no-fleet" || problem === NO_FLEET;

  return (
    <div className="terms-screen">
      <DevNav current="terminals" />
      {status?.state === "unavailable" ? (
        <p className="empty">{status.reason}</p>
      ) : noFleet ? (
        <p className="empty">{NO_FLEET}</p>
      ) : (
        <div className="terms">
          <section className="terms__list" aria-label="Agents">
            <div className="terms__list-head">
              <h2 className="terms__title">Agents</h2>
              <button type="button" className="icon-button icon-button--sm" aria-label="Refresh agents" title="Refresh" onClick={load}>
                <Icon name="reset" size={14} />
              </button>
            </div>
            {problem ? <p className="muted terms__problem">{problem}</p> : null}
            {status && agents.length === 0 && !problem ? <p className="muted terms__problem">No agents.</p> : null}
            {byProject(agents).map(([project, rows]) => (
              <div key={project} className="terms__group">
                <h3 className="terms__project muted">{project}</h3>
                <ul className="terms__agents">
                  {rows.map((agent) => (
                    <li key={agent.id}>
                      <button
                        type="button"
                        className={`terms__agent${active === agent.id ? " is-active" : ""}`}
                        aria-current={active === agent.id ? "true" : undefined}
                        disabled={!agent.target}
                        title={agent.target ? undefined : "No pane to show"}
                        onClick={() => show(agent)}
                      >
                        <span className="terms__label">{agent.label}</span>
                        <span className="terms__host" title={HOST_TITLE[agent.host]}>
                          {agent.host}
                        </span>
                        {open.includes(agent.id) && active !== agent.id ? <span className="terms__open" aria-label="open" /> : null}
                        <span className={`agent-state agent-state--${agent.state}`}>{STATE_LABEL[agent.state] ?? agent.state}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
          <section className="terms__main" aria-label="Terminal">
            {shown ? (
              <div className="terms__head">
                <h2 className="terms__title">{shown.label}</h2>
                <span className="muted terms__hint">F12 leaves the terminal</span>
                <MoreMenu
                  label={`${shown.label} terminal actions`}
                  items={[
                    { label: "Fit the agent's window to this view", onSelect: () => handles.current.get(shown.id)?.fitAgentWindow() },
                    { label: "Close this view", onSelect: () => close(shown.id) },
                  ]}
                />
              </div>
            ) : null}
            <div className="terms__views">
              {open.map((id) => {
                const agent = agents.find((a) => a.id === id);
                if (!agent?.target) return null;
                return (
                  <TerminalView
                    key={id}
                    label={agent.label}
                    target={agent.target}
                    backend={backend}
                    theme={theme}
                    active={id === active}
                    handle={(h) => {
                      if (h) handles.current.set(id, h);
                      else handles.current.delete(id);
                    }}
                  />
                );
              })}
              {!shown ? <p className="empty">Pick an agent to see its terminal.</p> : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
