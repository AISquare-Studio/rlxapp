/**
 * The agents' terminals: one deck for the window, under the agent view's header (or a project's
 * Manager tab). The last few views stay open, and streaming, while another is shown, so going
 * back to an agent is instant; the oldest closes past MAX_VIEWS. While the window is hidden or
 * minimised every view closes (no stream costs CPU then); the one on screen opens again, its
 * whole screen first, when the window shows. Closing a view detaches it: the agent goes on.
 */
import { useMemo, useRef, useState } from "react";
import { useApp } from "../state/context.ts";
import { TerminalView, type TerminalHandle } from "../terminal/TerminalView.tsx";
import type { PaneTarget } from "../terminal/types.ts";
import { resolveTheme } from "../theme/themes.ts";
import { useOsDark } from "../theme/useOsDark.ts";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { useFleet } from "./context.ts";
import { MAX_VIEWS, screenAgent, viewKey } from "./model.ts";
import "../terminal/terminal.css";

interface Entry {
  key: string;
  label: string;
  target: PaneTarget;
}

/** The open views after `entry` is shown: it last (the newest), at most MAX_VIEWS, none while hidden. */
function visit(entries: Entry[], visible: boolean, entry: Entry | null, live: Set<string>): Entry[] {
  if (!visible) return entries.length ? [] : entries;
  const kept = entries.filter((e) => live.has(e.key) && e.key !== entry?.key);
  return entry ? [...kept, entry].slice(-MAX_VIEWS) : kept.length === entries.length ? entries : kept;
}

export function TerminalDeck() {
  const { screen, state: app } = useApp();
  const { state, backend, visible } = useFleet();
  const osDark = useOsDark();
  const theme = resolveTheme(app.settings.family, app.settings.mode, osDark);
  const font = useMemo(() => ({ family: app.settings.terminalFont, size: app.settings.terminalFontSize }), [app.settings.terminalFont, app.settings.terminalFontSize]);
  const shown = screenAgent(screen, state.projects);
  const key = shown ? viewKey(shown.project.id, shown.agent) : null;
  const [open, setOpen] = useState<Entry[]>([]);
  const [closed, setClosed] = useState<string | null>(null);
  const [seen, setSeen] = useState<{ key: string | null; visible: boolean }>({ key: null, visible });
  const handles = useRef(new Map<string, TerminalHandle>());

  // The panes rlx lists now: a view of any other closes.
  const live = useMemo(() => {
    const keys = new Set<string>();
    for (const project of state.projects) for (const agent of project.agents) {
      const k = viewKey(project.id, agent);
      if (k) keys.add(k);
    }
    return keys;
  }, [state.projects]);

  const current: Entry | null = key && shown?.agent.target ? { key, label: shown.agent.label, target: shown.agent.target } : null;
  // Another agent on screen, or the window shown or hidden: its view opens (the newest), the
  // oldest past MAX_VIEWS closes; hidden, they all close. Going elsewhere forgets "closed".
  if (seen.key !== key || seen.visible !== visible) {
    setSeen({ key, visible });
    const reopen = seen.key !== key || closed !== key;
    if (seen.key !== key) setClosed(null);
    setOpen((entries) => visit(entries, visible, reopen ? current : null, live));
  }

  const active = key && open.some((e) => e.key === key) ? key : null;
  if (!shown) return null;
  return (
    <section className="deck" aria-label={`${shown.agent.label}'s terminal`} data-testid="terminal-deck">
      {active ? (
        <div className="deck__head">
          <span className="muted deck__hint">F12 leaves the terminal</span>
          <MoreMenu
            label={`${shown.agent.label} terminal actions`}
            items={[
              { label: "Fit the agent's window to this view", onSelect: () => handles.current.get(active)?.fitAgentWindow() },
              {
                label: "Close this view",
                onSelect: () => {
                  setClosed(active);
                  setOpen((entries) => entries.filter((e) => e.key !== active));
                },
              },
            ]}
          />
        </div>
      ) : null}
      <div className="deck__views">
        {open.filter((entry) => live.has(entry.key)).map((entry) => (
          <TerminalView
            key={entry.key}
            label={entry.label}
            target={entry.target}
            backend={backend.terminals}
            theme={theme}
            font={font}
            active={entry.key === active}
            handle={(h) => {
              if (h) handles.current.set(entry.key, h);
              else handles.current.delete(entry.key);
            }}
          />
        ))}
        {!key ? (
          <p className="empty deck__empty">{shown.agent.state === "paused" ? `${shown.agent.label} is paused: no pane until it resumes.` : `${shown.agent.label} has no pane to show.`}</p>
        ) : !active && closed === key ? (
          <div className="empty deck__empty">
            <p>The view is closed; {shown.agent.label} goes on.</p>
            <button
              type="button"
              className="button button--sm"
              onClick={() => {
                setClosed(null);
                setOpen((entries) => visit(entries, visible, current, live));
              }}
            >
              Open the terminal
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
