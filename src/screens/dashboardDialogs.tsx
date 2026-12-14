import { useState, type ReactNode } from "react";
import type { ApplyResult } from "../core/dashboards/types.ts";
import { Modal } from "../ui/Modal.tsx";

/** Runs a store op from a dialog: closes on success, says the store's sentence in the dialog otherwise (once: no toast too). */
function useRun() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = (work: () => Promise<ApplyResult>, done: (result: ApplyResult) => void) => {
    setBusy(true);
    setProblem(null);
    work()
      .then(done)
      .catch((error: unknown) => {
        setProblem(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setBusy(false));
  };
  return { busy, problem, run };
}

/** New dashboard and Rename: one name, at most 60 characters, unique. */
export function NameDialog({ title, action, initial, onSave, onClose }: { title: string; action: string; initial: string; onSave: (name: string) => Promise<ApplyResult>; onClose: (result?: ApplyResult) => void }) {
  const [name, setName] = useState(initial);
  const { busy, problem, run } = useRun();
  const ready = name.trim().length > 0 && !busy;
  const save = () => ready && run(() => onSave(name), (result) => onClose(result));
  return (
    <Modal
      title={title}
      onClose={() => onClose()}
      footer={
        <>
          <button type="button" className="button" onClick={() => onClose()}>
            Cancel
          </button>
          <button type="button" className="button button--primary" disabled={!ready} onClick={save}>
            {action}
          </button>
        </>
      }
    >
      <label className="field">
        <span>Name</span>
        <input
          type="text"
          value={name}
          maxLength={60}
          aria-invalid={problem ? true : undefined}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
          }}
        />
      </label>
      {problem ? (
        <p className="muted dash-dialog__problem" role="status">
          {problem}
        </p>
      ) : null}
    </Modal>
  );
}

/** Clone: a new name, and whether the copy shares this dashboard's widgets or gets its own. */
export function CloneDialog({ from, initial, onClone, onClose }: { from: string; initial: string; onClone: (name: string, duplicate: boolean) => Promise<ApplyResult>; onClose: (result?: ApplyResult) => void }) {
  const [name, setName] = useState(initial);
  const [duplicate, setDuplicate] = useState(false);
  const { busy, problem, run } = useRun();
  const ready = name.trim().length > 0 && !busy;
  return (
    <Modal
      title={`Clone ${from}`}
      onClose={() => onClose()}
      footer={
        <>
          <button type="button" className="button" onClick={() => onClose()}>
            Cancel
          </button>
          <button type="button" className="button button--primary" disabled={!ready} onClick={() => ready && run(() => onClone(name, duplicate), (result) => onClose(result))}>
            Clone
          </button>
        </>
      }
    >
      <label className="field">
        <span>Name</span>
        <input type="text" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="field-group">
        <legend>Its widgets</legend>
        <label className="check dash-dialog__choice">
          <input type="radio" name="clone-widgets" checked={!duplicate} onChange={() => setDuplicate(false)} />
          <span>Share them: a change shows on both</span>
        </label>
        <label className="check dash-dialog__choice">
          <input type="radio" name="clone-widgets" checked={duplicate} onChange={() => setDuplicate(true)} />
          <span>Duplicate widgets: the copy gets its own</span>
        </label>
      </fieldset>
      {problem ? (
        <p className="muted dash-dialog__problem" role="status">
          {problem}
        </p>
      ) : null}
    </Modal>
  );
}

/** A confirm for something that can't be undone: deleting a dashboard, discarding a widget. */
export function ConfirmDialog({ title, confirm, onConfirm, onClose, children }: { title: string; confirm: string; onConfirm: () => Promise<ApplyResult>; onClose: (done: boolean) => void; children: ReactNode }) {
  const { busy, problem, run } = useRun();
  return (
    <Modal
      title={title}
      tone="danger"
      onClose={() => onClose(false)}
      footer={
        <>
          <button type="button" className="button" onClick={() => onClose(false)}>
            Cancel
          </button>
          <button type="button" className="button button--danger" disabled={busy} onClick={() => run(onConfirm, () => onClose(true))}>
            {confirm}
          </button>
        </>
      }
    >
      {children}
      {problem ? (
        <p className="muted dash-dialog__problem" role="status">
          {problem}
        </p>
      ) : null}
    </Modal>
  );
}
