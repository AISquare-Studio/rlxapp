/**
 * The fleet's small dialogs: a confirm for the actions that end an agent's process (Stop, Pause,
 * Restart), and Tell. Resume and Tell never confirm (the contract's lifecycle rules).
 */
import { useState, type ReactNode } from "react";
import { Modal } from "../ui/Modal.tsx";

export function ConfirmDialog({
  title,
  children,
  confirm,
  tone = "warning",
  onConfirm,
  onClose,
  extra,
}: {
  title: string;
  children: ReactNode;
  /** The confirm button's words ("Stop coder-login"). */
  confirm: string;
  tone?: "warning" | "danger";
  onConfirm: () => void;
  onClose: () => void;
  extra?: ReactNode;
}) {
  return (
    <Modal
      title={title}
      tone={tone}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`button button--${tone}`}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirm}
          </button>
        </>
      }
    >
      <div className="fleet-dialog">
        {children}
        {extra}
      </div>
    </Modal>
  );
}

/** Stop's confirm, with Force: end it now, without the agent wrapping up. An ended agent's Stop clears it. */
export function StopDialog({ label, project, onStop, onClose, remove = false }: { label: string; project: string; onStop: (force: boolean) => void; onClose: () => void; remove?: boolean }) {
  const [force, setForce] = useState(false);
  return (
    <ConfirmDialog
      title={`Stop ${label}?`}
      confirm={`Stop ${label}`}
      tone="danger"
      onConfirm={() => onStop(force)}
      onClose={onClose}
      extra={
        remove ? null : (
          <label className="switch">
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
            Force: end it now, without waiting for it to wrap up
          </label>
        )
      }
    >
      <p>
        {remove ? (
          <>rlx clears {label}'s record in {project}. Its worktree and branch stay as rlx keeps them.</>
        ) : (
          <>
            rlx ends {label}'s process in {project}. Its task goes back on the board; its worktree and branch stay.
          </>
        )}
      </p>
      <p className="muted">
        Runs <code>rlx fleet stop{force ? " --force" : ""} {label}</code>.
      </p>
    </ConfirmDialog>
  );
}

/**
 * Pause's confirm, as Stop's: ONE agent's process exits and everything else of it is kept, so
 * Resume (`fleet restart`) starts it again. Never the fleet's pause.
 */
export function PauseDialog({ label, onPause, onClose }: { label: string; onPause: () => void; onClose: () => void }) {
  return (
    <ConfirmDialog title={`Pause ${label}?`} confirm={`Pause ${label}`} onConfirm={onPause} onClose={onClose}>
      <p>Its process exits; its label, task, worktree and session are kept. Resume starts it again.</p>
      <p className="muted">
        Runs <code>rlx fleet pause {label}</code>.
      </p>
    </ConfirmDialog>
  );
}

/** A message to one agent, typed into its session (`rlx fleet tell`). */
export function TellDialog({ label, onSend, onClose }: { label: string; onSend: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const ready = text.trim().length > 0;
  const send = () => {
    if (!ready) return;
    onSend(text);
    onClose();
  };
  return (
    <Modal
      title={`Tell ${label}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="button button--primary" disabled={!ready} onClick={send}>
            Send
          </button>
        </>
      }
    >
      <form
        className="fleet-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label className="field">
          <span>Message</span>
          <textarea
            className="fleet-textarea"
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              }
            }}
          />
        </label>
        <p className="muted">It reaches {label} as its next message. ⌘↵ sends.</p>
      </form>
    </Modal>
  );
}
