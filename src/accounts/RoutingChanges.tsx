import { useState } from "react";
import { changeLines, changedBy, changedSince, externalChangeFor, externalSpacesChange, historyWho, spacesChangedBy, touched } from "../core/routing.ts";
import { connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { useNow } from "../engine/hooks.ts";
import type { RoutingChange } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { Modal } from "../ui/Modal.tsx";
import { ago } from "../widgets/time.ts";

/** How many changes the history shows. */
const HISTORY_SHOWN = 10;

/** Puts a change back and says how it went: a conflict says so and shows the latest; a failed call says nothing changed. */
function useRevert() {
  const { core, toast } = useApp();
  return (change: RoutingChange) =>
    void core.revertRoutingChange(change.version).then((result) => {
      if (result === "reverted") toast("Put back. Nothing was sent.", "success");
      else if (result === "changed_again") toast("It changed again, so nothing was put back. This shows the latest.", "info");
      else if (result === "unreachable") toast("Couldn't reach rlx, so nothing was put back.", "info");
      else if (result === "refused") toast("rlx didn't take it, so nothing was put back.", "info");
      else toast("That change is no longer in the history, so nothing was put back.", "info");
    });
}

/**
 * A routing preference changed from another surface (the manager agent, the terminal, the command
 * line, another device): one quiet line under the picker's saved choice, vouched-first — "Changed in
 * the terminal · “manager agent” · 2 min ago · Undo", "Changed on Desk PC · 2 min ago · Undo". Undo
 * puts back what it changed, over the version this device read. Once this app changes it again (Undo
 * included), the line goes.
 */
export function RoutingChangedLine({ connector }: { connector: ConnectorId }) {
  const { state } = useApp();
  const now = useNow(30_000);
  const revert = useRevert();
  const change = externalChangeFor(state.routing.changes, connector, state.routing.self);
  if (!change) return null;
  return (
    <p className="muted account-picker__changed" data-testid="routing-changed">
      {changedBy(change.by)} · {ago(now, change.at)} ·{" "}
      <button type="button" className="button button--sm button--quiet" aria-label={`Undo the change to ${connectorLabel(connector)}`} onClick={() => revert(change)}>
        Undo
      </button>
    </p>
  );
}

/**
 * A space's account (`routing.spaces`) changed from another surface: the same one quiet line,
 * "Space acme changed in the terminal · “manager agent” · just now · Undo". Spaces have no editor in the app
 * yet, so the picker is where the person sees it. Once this app changes the spaces (Undo
 * included), the line goes.
 */
export function SpacesChangedLine() {
  const { state } = useApp();
  const now = useNow(30_000);
  const revert = useRevert();
  const change = externalSpacesChange(state.routing.changes, state.routing.self);
  if (!change) return null;
  return (
    <p className="muted account-picker__changed" data-testid="routing-spaces-changed">
      {spacesChangedBy(change)} · {ago(now, change.at)} ·{" "}
      <button type="button" className="button button--sm button--quiet" aria-label={`Undo the change to space ${touched(change).join(", ")}`} onClick={() => revert(change)}>
        Undo
      </button>
    </p>
  );
}

/**
 * "Routing history": the latest changes to the routing preferences, who and when, from → to, each
 * revertible. An entry changed again since (the terminal moved Slack after the manager agent did)
 * asks first: its revert would put its entries back over that later change.
 */
export function RoutingHistory({ onClose }: { onClose: () => void }) {
  const { state } = useApp();
  const now = useNow(30_000);
  const revert = useRevert();
  const [asking, setAsking] = useState<number | null>(null);
  const changes = state.routing.changes.slice(0, HISTORY_SHOWN);
  const [first] = changes;
  const who = (change: RoutingChange) => historyWho(change.by, state.routing.self);
  return (
    <Modal title="Routing history" onClose={onClose}>
      {changes.length ? (
        <ul className="routing-history" data-testid="routing-history">
          {changes.map((change) => {
            const lines = changeLines(change, state.accounts.list);
            const [newer] = changedSince(state.routing.changes, change);
            const label = `Revert: ${lines.join("; ")}`;
            return (
              <li key={change.version} className="routing-history__entry" data-testid="routing-history-entry">
                <div className="routing-history__head">
                  <span>
                    {capitalise(who(change))} · <span className="muted">{ago(now, change.at)}</span>
                  </span>
                  {lines.length && asking !== change.version ? (
                    <button
                      type="button"
                      className="button button--sm button--quiet"
                      aria-label={label}
                      onClick={() => (newer ? setAsking(change.version) : revert(change))}
                    >
                      {change === first ? "Undo" : "Revert"}
                    </button>
                  ) : null}
                </div>
                {lines.map((line) => (
                  <p key={line} className="muted routing-history__line">
                    {line}
                  </p>
                ))}
                {newer && asking === change.version ? (
                  <div className="routing-history__ask" data-testid="routing-history-ask">
                    <p className="muted routing-history__line">
                      Changed since {who(newer)}, {ago(now, newer.at)}. Reverting puts this back over that.
                    </p>
                    <div className="button-row">
                      <button
                        type="button"
                        className="button button--sm"
                        onClick={() => {
                          setAsking(null);
                          revert(change);
                        }}
                      >
                        Revert anyway
                      </button>
                      <button type="button" className="button button--sm button--quiet" onClick={() => setAsking(null)}>
                        Keep the newer one
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted">No changes yet.</p>
      )}
    </Modal>
  );
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
