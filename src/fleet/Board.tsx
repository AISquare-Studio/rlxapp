/**
 * A project's board (`rlx --json board --project=<id>`): its tasks grouped by status, Done
 * folded, and its recent updates folded. Read when the tab opens and when asked; never polled.
 */
import { useCallback, useEffect, useState } from "react";
import { failureText } from "../terminal/types.ts";
import { Icon } from "../ui/Icon.tsx";
import { when } from "./model.ts";
import { useFleet } from "./context.ts";
import type { Board, BoardTask } from "./types.ts";

const GROUPS: { status: string; label: string }[] = [
  { status: "doing", label: "Doing" },
  { status: "review", label: "Review" },
  { status: "blocked", label: "Blocked" },
  { status: "todo", label: "To do" },
];

function TaskRow({ task }: { task: BoardTask }) {
  return (
    <li className="board-task">
      <details>
        <summary>
          {task.number !== null ? <span className="board-task__number muted">#{task.number}</span> : null}
          <span className="board-task__title">{task.title}</span>
          {task.claimedBy ? <span className="board-task__who muted">{task.claimedBy}</span> : task.role ? <span className="board-task__who muted">{task.role}</span> : null}
        </summary>
        <div className="board-task__body">
          <p className="muted">
            {task.id}
            {task.updatedAt ? ` · updated ${when(task.updatedAt)}` : ""}
          </p>
          {task.detail ? <pre className="board-task__detail">{task.detail}</pre> : <p className="muted">No contract.</p>}
        </div>
      </details>
    </li>
  );
}

export function BoardTab({ projectId }: { projectId: string }) {
  const { backend } = useFleet();
  const [board, setBoard] = useState<Board | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(true);

  const load = useCallback(
    () =>
      backend
        .board(projectId)
        .then((next) => {
          setBoard(next);
          setProblem(null);
        })
        .catch((error: unknown) => setProblem(failureText(error)))
        .finally(() => setReading(false)),
    [backend, projectId],
  );
  const read = () => {
    setReading(true);
    void load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  const tasks = board?.tasks ?? [];
  const known = new Set(GROUPS.map((g) => g.status).concat("done"));
  const other = tasks.filter((t) => !known.has(t.status));
  const done = tasks.filter((t) => t.status === "done");

  return (
    <div className="board" data-testid="board">
      <div className="board__bar">
        <span className="muted">{board ? `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}` : reading ? "Reading the board…" : ""}</span>
        <button type="button" className="icon-button icon-button--sm" aria-label="Refresh the board" title="Refresh" disabled={reading} onClick={read}>
          <Icon name="reset" size={14} />
        </button>
      </div>
      {problem ? <p className="error-text">{problem}</p> : null}
      {board && tasks.length === 0 ? <p className="empty">No tasks on this board.</p> : null}
      {GROUPS.map((group) => {
        const rows = tasks.filter((t) => t.status === group.status);
        if (!rows.length) return null;
        return (
          <section key={group.status} className="board__group" aria-label={group.label}>
            <h2 className="board__title">
              {group.label} <span className="muted">{rows.length}</span>
            </h2>
            <ul className="board__tasks">
              {rows.map((task) => (
                <TaskRow key={task.id} task={task} />
              ))}
            </ul>
          </section>
        );
      })}
      {other.length ? (
        <section className="board__group" aria-label="Other">
          <h2 className="board__title">
            Other <span className="muted">{other.length}</span>
          </h2>
          <ul className="board__tasks">
            {other.map((task) => (
              <TaskRow key={task.id} task={task} />
            ))}
          </ul>
        </section>
      ) : null}
      {done.length ? (
        <details className="board__group board__fold">
          <summary className="board__title">
            Done <span className="muted">{done.length}</span>
          </summary>
          <ul className="board__tasks">
            {done.map((task) => (
              <TaskRow key={task.id} task={task} />
            ))}
          </ul>
        </details>
      ) : null}
      {board?.events.length ? (
        <details className="board__group board__fold">
          <summary className="board__title">
            Recent updates <span className="muted">{board.events.length}</span>
          </summary>
          <ol className="board__events">
            {[...board.events].reverse().map((event, i) => (
              <li key={`${event.ts ?? ""}-${i}`}>
                <span className="muted">{event.kind}</span> {event.text}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </div>
  );
}
