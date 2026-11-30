import { pairingView, type Pairing as PairingState, type PairingView } from "../core/pairing.ts";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";

/**
 * This device's pairing (the 2026-11-30 decision, option C: an unsigned build in a user-writable
 * install is pinned the weaker way until rlx.app is signed). It shows what is happening, and the
 * ways to confirm it from OUTSIDE this app: a device that's already paired, or
 * `rlxd gate approve <id>` in a terminal, where the user enters the code shown here. It never draws
 * a control that confirms this device's own pairing: an app can't vouch for itself. Its buttons
 * only copy the command (never the code: the user types that) or, after a request ended without
 * pairing, ask again, which confirms nothing.
 */
export function Pairing() {
  const { state, core } = useApp();
  const pairing = state.pairing;
  const view = pairing ? pairingView(pairing) : null;
  return (
    <div className="pairing" data-testid="pairing-view">
      {/* The state must be read whole ("rlx was updated · confirm it's still you"): it wraps, never cut. */}
      <CenterNav title={view?.title ?? "This device"} wrap />
      {pairing && view ? <PairingBody pairing={pairing} view={view} onAsk={() => void core.askToPair()} /> : <p className="muted empty-quiet">Checking this device…</p>}
    </div>
  );
}

function PairingBody({ pairing, view, onAsk }: { pairing: PairingState; view: PairingView; onAsk: () => void }) {
  const { toast } = useApp();
  const copy = (command: string) => {
    void (navigator.clipboard?.writeText(command) ?? Promise.reject(new Error("no clipboard")))
      .then(() => toast("Command copied. Enter the code when it asks.", "info"))
      .catch(() => toast("Couldn't copy. Type the command instead.", "info"));
  };
  return (
    <section className="pairing__body" data-testid="pairing-body" data-state={pairing.state} aria-label="This device's pairing">
      {view.device ? (
        <p className="pairing__device" data-testid="pairing-device">
          {view.device}
        </p>
      ) : null}
      {view.line ? <p className="muted pairing__line">{view.line}</p> : null}
      {view.ways.length ? (
        <div className="pairing__ways">
          <p className="pairing__lead">Confirm it one of these ways:</p>
          {/* Text only: each way is outside this app. The code is for the user to enter at the
              command; showing it confirms nothing. */}
          <ul data-testid="pairing-ways">
            {view.ways.map((way) => (
              <li key={way.id}>
                {way.text}
                {way.command ? (
                  <>
                    {" "}
                    <code>{way.command}</code>{" "}
                    <button type="button" className="pairing__copy" aria-label="Copy the command" onClick={() => copy(way.command ?? "")}>
                      Copy
                    </button>{" "}
                    and enter{" "}
                    <code className="pairing__code" data-testid="pairing-code">
                      {way.code}
                    </code>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {view.ask ? (
        <div className="button-row">
          <button type="button" className="button button--primary" onClick={onAsk}>
            Ask to pair again
          </button>
        </div>
      ) : null}
      <details className="fold pairing__why" data-testid="pairing-why">
        <summary>Why</summary>
        <p className="muted">{view.why}</p>
      </details>
    </section>
  );
}
