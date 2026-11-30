import { changeLines, changedBy, externalChangeFor, routingWho } from "../core/routing.ts";
import { connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { useNow } from "../engine/hooks.ts";
import type { RoutingChange } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { Modal } from "../ui/Modal.tsx";
import { ago } from "../widgets/time.ts";

/** How many changes the history shows. */
const HISTORY_SHOWN = 10;

/** Puts a change back and says how it went: a conflict says so, and the latest is shown. */
function useRevert() {
  const { core, toast } = useApp();
  return (change: RoutingChange) =>
    void core.revertRoutingChange(change.version).then((result) => {
      if (result === "reverted") toast("Put back. Nothing was sent.", "success");
      else toast("It changed again, so nothing was put back. This shows the latest.", "info");
    });
}

/**
 * A routing preference changed from another surface (the manager agent, the terminal, the command
 * line, another device): one quiet line under the picker's saved choice, "Changed by your manager
 * agent · 2 min ago · Undo". Undo puts back what it changed, over the version this device read.
 * Once this app changes it again (Undo included), the line goes.
 */
export function RoutingChangedLine({ connector }: { connector: ConnectorId }) {
  const { state } = useApp();
  const now = useNow(30_000);
  const revert = useRevert();
  const change = externalChangeFor(state.routing.changes, connector, state.routing.self);
  if (!change) return null;
  return (
    <p className="muted account-picker__changed" data-testid="routing-changed">
      {changedBy(change.by, state.routing.self)} · {ago(now, change.at)} ·{" "}
      <button type="button" className="button button--sm button--quiet" aria-label={`Undo the change to ${connectorLabel(connector)}`} onClick={() => revert(change)}>
        Undo
      </button>
    </p>
  );
}

/** "Routing history": the latest changes to the routing preferences, who and when, from → to, each revertible. */
export function RoutingHistory({ onClose }: { onClose: () => void }) {
  const { state } = useApp();
  const now = useNow(30_000);
  const revert = useRevert();
  const changes = state.routing.changes.slice(0, HISTORY_SHOWN);
  const [first] = changes;
  return (
    <Modal title="Routing history" onClose={onClose}>
      {changes.length ? (
        <ul className="routing-history" data-testid="routing-history">
          {changes.map((change) => {
            const lines = changeLines(change, state.accounts.list);
            return (
              <li key={change.version} className="routing-history__entry" data-testid="routing-history-entry">
                <div className="routing-history__head">
                  <span>
                    {routingWho(change.by, state.routing.self) === "you" ? "You" : capitalise(routingWho(change.by, state.routing.self))} · <span className="muted">{ago(now, change.at)}</span>
                  </span>
                  {lines.length ? (
                    <button type="button" className="button button--sm button--quiet" aria-label={`Revert: ${lines.join("; ")}`} onClick={() => revert(change)}>
                      {change === first ? "Undo" : "Revert"}
                    </button>
                  ) : null}
                </div>
                {lines.map((line) => (
                  <p key={line} className="muted routing-history__line">
                    {line}
                  </p>
                ))}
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
