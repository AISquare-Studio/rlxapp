import { pairingView, type PairingView } from "../core/pairing.ts";
import type { PairStatus } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";

/**
 * This device's pairing (the 2026-11-30 decision, option C: unsigned builds are pinned the
 * weaker way until rlx.app is signed). It shows what is happening, and the three ways to confirm
 * it from OUTSIDE this app: rlx's own notification, `rlxd gate pair` in a terminal, or a device
 * that's already paired. It never draws a control that confirms this device's own pairing: an app
 * can't vouch for itself. Its one action, where it has one, asks rlx again; asking confirms
 * nothing.
 */
export function Pairing() {
  const { state, core } = useApp();
  const status = state.pairing;
  const view = status ? pairingView(status) : null;
  return (
    <div className="pairing" data-testid="pairing-view">
      <CenterNav title={view?.title ?? "This device"} />
      {status && view ? <PairingBody status={status} view={view} onAsk={() => void core.askToPair()} /> : <p className="muted empty-quiet">Checking this device…</p>}
    </div>
  );
}

function PairingBody({ status, view, onAsk }: { status: PairStatus; view: PairingView; onAsk: () => void }) {
  return (
    <section className="pairing__body" data-testid="pairing-body" data-state={status.state} aria-label="This device's pairing">
      {view.device ? (
        <p className="pairing__device" data-testid="pairing-device">
          {view.device}
        </p>
      ) : null}
      {view.line ? <p className="muted pairing__line">{view.line}</p> : null}
      {view.ways.length ? (
        <div className="pairing__ways">
          <p className="pairing__lead">Confirm it one of these ways:</p>
          {/* Text only: each way is outside this app, so none of them is a control here. The
              code is for the user to type at `rlxd gate pair`; showing it confirms nothing. */}
          <ul data-testid="pairing-ways">
            {view.ways.map((way) => (
              <li key={way.id}>
                {way.text}
                {way.command ? (
                  <>
                    {" "}
                    <code>{way.command}</code>
                  </>
                ) : null}
                {way.code ? (
                  <>
                    {" "}
                    and type <code className="pairing__code" data-testid="pairing-code">{way.code}</code>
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
