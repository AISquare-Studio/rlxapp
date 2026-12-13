/**
 * Spawn: a new agent through `rlx fleet spawn` (the TUI's spawn form, cli/ui/spawn.py). It is
 * offered only while its host runs (the fleet's tmux server, or rlxd as the setting), or where the
 * core says the relaxed tmux rule applies to the chosen project (`startsTmux`: rlx starts the
 * server disclaimed); otherwise it says how to start the fleet, and starts nothing. rlx's refusal
 * shows with its hint as rlx wrote it.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useApp } from "../state/context.ts";
import { Modal } from "../ui/Modal.tsx";
import { outcomeText, useFleet } from "./context.ts";
import { labelProblem, spawnAction } from "./model.ts";
import { LABEL_MAX, ROLES, START_FLEET, type BoardTask } from "./types.ts";

const OPEN_TASKS = new Set(["todo", "doing", "blocked", "review"]);

export function SpawnDialog({ projectId, onClose }: { projectId?: string; onClose: () => void }) {
  const { state, host, act, backend } = useFleet();
  const { navigate, toast } = useApp();
  const projects = state.projects;
  const [project, setProject] = useState(projectId ?? projects[0]?.id ?? "");
  const [role, setRole] = useState<string>("coder");
  const [label, setLabel] = useState("");
  const [task, setTask] = useState("");
  const [account, setAccount] = useState("");
  const [prompt, setPrompt] = useState("");
  const [loaded, setLoaded] = useState<{ project: string; tasks: BoardTask[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const refused = useRef<HTMLParagraphElement>(null);
  const id = useId();

  // rlx's refusal sits at the top of the body; when it comes, the body scrolls to it, so a
  // person who scrolled down to the first message still sees why nothing started.
  useEffect(() => {
    if (refusal) refused.current?.scrollIntoView?.({ block: "nearest" });
  }, [refusal]);

  // The project's open tasks, once per project chosen (one `rlx board`).
  useEffect(() => {
    if (!project) return;
    let current = true;
    backend
      .board(project)
      .then((board) => current && setLoaded({ project, tasks: board.tasks.filter((t) => OPEN_TASKS.has(t.status)) }))
      .catch(() => current && setLoaded({ project, tasks: [] }));
    return () => {
      current = false;
    };
  }, [backend, project]);
  const tasks = loaded?.project === project ? loaded.tasks : null;

  const problem = labelProblem(label);
  // A spawn on tmux with the server down goes only where the core says the relaxed rule applies.
  const relaxed = projects.find((p) => p.id === project)?.startsTmux === true;
  const gate = host.running || relaxed ? null : START_FLEET;
  const ready = Boolean(project) && !gate && !problem && !busy;
  const spawn = async () => {
    if (!ready) return;
    setBusy(true);
    setRefusal(null);
    const action = spawnAction({ project, role, label, task, account, prompt });
    const outcome = await act(action, `Spawning ${label.trim() || role}`);
    setBusy(false);
    if (!outcome.ok) {
      setRefusal(outcomeText(outcome));
      return;
    }
    onClose();
    const data = outcome.data as { label?: unknown; agent?: { label?: unknown } } | null;
    const made = data?.agent?.label ?? data?.label;
    const shown = typeof made === "string" ? made : label.trim();
    if (shown) navigate({ name: "agent", projectId: project, label: shown });
    else toast("rlx started the agent; it shows in the sidebar once it is up.", "info");
  };

  return (
    <Modal
      title="Spawn an agent"
      onClose={onClose}
      dismissOnBackdrop={!busy}
      footer={
        <>
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={id} className="button button--primary" disabled={!ready} title={gate ?? undefined}>
            {busy ? "Spawning…" : "Spawn"}
          </button>
        </>
      }
    >
      <form
        id={id}
        className="fleet-dialog fleet-form"
        data-testid="spawn-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          void spawn();
        }}
      >
        {gate ? (
          <p className="fleet-note" role="status" data-testid="spawn-gate">
            {gate}
          </p>
        ) : null}
        {refusal ? (
          <p ref={refused} className="error-text fleet-refusal" role="alert" data-testid="spawn-refusal">
            {refusal}
          </p>
        ) : null}
        <label className="field">
          <span>Project</span>
          <select
            value={project}
            onChange={(e) => {
              setProject(e.target.value);
              setTask("");
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <div className="fleet-form__row">
          <label className="field">
            <span>Role</span>
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Label (optional)</span>
            <input
              value={label}
              maxLength={LABEL_MAX}
              placeholder={`${role}-…`}
              spellCheck={false}
              autoCapitalize="off"
              aria-invalid={problem ? true : undefined}
              aria-describedby={`${id}-label`}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        {problem ? (
          <p id={`${id}-label`} className="error-text fleet-form__help">
            {problem}
          </p>
        ) : null}
        <label className="field">
          <span>Task (optional)</span>
          <select value={task} onChange={(e) => setTask(e.target.value)} disabled={tasks === null}>
            <option value="">{tasks === null ? "Reading the board…" : "None: it starts without one"}</option>
            {(tasks ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.number !== null ? `#${t.number} ` : ""}
                {t.title}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Account (optional)</span>
          <input value={account} placeholder="Its slot or label; rlx picks one when empty" spellCheck={false} autoCapitalize="off" onChange={(e) => setAccount(e.target.value)} />
        </label>
        <label className="field">
          <span>First message (optional)</span>
          <textarea className="fleet-textarea" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <p className="muted fleet-form__help" data-testid="spawn-host">
          Starts in {host.value === "rlxd" ? "rlxd" : "the fleet's tmux"}
          {host.known ? "" : " (rlx's default)"}. Change it in Settings › Developer.
        </p>
      </form>
    </Modal>
  );
}
