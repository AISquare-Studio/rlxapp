import { useState } from "react";
import { isReadOnly } from "../core/pairing.ts";
import { openItems, type PendingItem } from "../core/pending.ts";
import { useApp } from "../state/context.ts";

/**
 * What waits on the owner, in place on Home: one quiet line, shown only when something does.
 * With "Pending on you" on, it points there (one list, never a second inbox). With it off, it's
 * the old fold: runs' questions answered right here, and drafts linked to Approvals.
 */
export function NeedsYou() {
  const { state, navigate } = useApp();
  if (state.pendingMarker.enabled) {
    const open = openItems(state.pending).length;
    if (!open) return null;
    return (
      <p className="needs-you-line" data-testid="needs-you">
        <button type="button" className="button button--sm button--quiet" onClick={() => navigate({ name: "pending" })}>
          {open} waiting on you
        </button>
      </p>
    );
  }
  const needs = state.pending.filter((item) => item.kind === "question" && item.runId && item.status === "open");
  const drafts = state.drafts.length;
  if (!needs.length && !drafts) return null;
  const parts = [
    needs.length ? `${needs.length} question${needs.length === 1 ? "" : "s"}` : null,
    drafts ? `${drafts} draft${drafts === 1 ? "" : "s"} to approve` : null,
  ].filter(Boolean);
  return (
    <details className="fold needs-you-fold" data-testid="needs-you">
      <summary>Needs you · {parts.join(", ")}</summary>
      <div className="needs-you-fold__body">
        {needs.map((item) => (
          <RunQuestion key={item.id} item={item} />
        ))}
        {drafts ? (
          <button type="button" className="button button--sm" onClick={() => navigate({ name: "approvals", tab: "drafts" })}>
            Review {drafts} draft{drafts === 1 ? "" : "s"}
          </button>
        ) : null}
      </div>
    </details>
  );
}

function RunQuestion({ item }: { item: PendingItem }) {
  const { state, core, toast } = useApp();
  // Until this device is paired it answers nothing.
  const readOnly = isReadOnly(state.pairing);
  const [answer, setAnswer] = useState("");
  return (
    <div className="card-msg needs-context" data-testid="run-question">
      <div className="card-msg__head">
        <span className="badge badge--warning">Needs your answer</span>
        <strong>{item.title}</strong>
      </div>
      <p>{item.text}</p>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          const text = answer.trim();
          if (!text) return;
          void core.answerPending(item.id, { kind: "text", text }).then(() => toast("Thanks. Picking it up again.", "success"));
          setAnswer("");
        }}
      >
        <input value={answer} disabled={readOnly} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" aria-label={`Answer: ${item.text}`} />
        <button type="submit" className="button button--sm button--primary" disabled={readOnly || !answer.trim()}>
          Reply
        </button>
      </form>
    </div>
  );
}
