import { useId, useState } from "react";
import { deviceLine, pairingDevice, trustWhy, type Pairing } from "../core/pairing.ts";
import type { PairedDevice } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { Modal } from "../ui/Modal.tsx";
import { MoreMenu, type MenuItem } from "../ui/MoreMenu.tsx";

/**
 * Settings › Devices: the host's paired app devices (`gate.devices`), one line each
 * ("<name> · signed", "<name> · unsigned (weaker)", "<name> · unsigned (protected install)",
 * "<name> · dev mode"), this one first. Why each is trusted the way it is, its pin included, sits
 * behind a reveal; Unpair (`rlxd gate unpair <device>`) is in the line's ⋯, and only a paired
 * device may use it. Pairing is confirmed outside the app, so nothing here pairs.
 */
export function DevicesSection() {
  const { state, core, demo, toast } = useApp();
  const pairing = state.pairing;
  const me = pairingDevice(pairing);
  const paired = pairing?.state === "paired";
  const others = state.devices.filter((d) => d.device !== me);
  const [unpairing, setUnpairing] = useState<string | null>(null);
  // The preview's scenarios for this device. A fresh install asks to pair at launch, as the core
  // does on its first connect. None of them confirms a pairing: outsiders do that (Pending's
  // demo menu plays them).
  const demoItems: MenuItem[] = demo
    ? [
        {
          label: "Start as a new device (demo)",
          onSelect: () => {
            demo.setPairingScenario("new");
            void core.askToPair();
          },
        },
        { label: "Update rlx on this device (demo)", onSelect: () => demo.setPairingScenario("updated") },
        {
          label: "Use a signed build of rlx (demo)",
          onSelect: () => {
            demo.setPairingScenario("signed");
            void core.askToPair();
          },
        },
        {
          label: demo.installKind() === "user" ? "Reinstall as a protected install (demo)" : "Reinstall as a user install (demo)",
          onSelect: () => {
            demo.reinstall(demo.installKind() === "user" ? "protected" : "user");
            void core.askToPair();
          },
        },
      ]
    : [];
  const unpair = (name: string) => {
    setUnpairing(null);
    void core.unpairDevice(name).then((ok) => toast(ok ? `${name} was unpaired.` : `${name} wasn't unpaired.`, ok ? "success" : "info"));
  };
  return (
    <section className="settings__section" id="devices" aria-labelledby="devices-title">
      <div className="settings__heading-row">
        <h2 id="devices-title">Devices</h2>
        {demoItems.length ? <MoreMenu label="More for Devices" items={demoItems} /> : null}
      </div>
      <p className="muted">The devices that can approve sends from this rlx.</p>
      <ul className="device-list" aria-label="Paired devices" data-testid="device-list">
        {pairing ? <ThisDevice pairing={pairing} device={state.devices.find((d) => d.device === me)} onUnpair={() => me && setUnpairing(me)} /> : null}
        {others.map((device) => (
          <DeviceRow key={device.device} device={device} onUnpair={paired ? () => setUnpairing(device.device) : undefined} />
        ))}
      </ul>
      {unpairing ? (
        <Modal
          title={`Unpair ${unpairing}?`}
          onClose={() => setUnpairing(null)}
          footer={
            <>
              <button type="button" className="button" onClick={() => setUnpairing(null)}>
                Keep it
              </button>
              <button type="button" className="button button--warning" onClick={() => unpair(unpairing)}>
                Unpair
              </button>
            </>
          }
        >
          <p>
            {unpairing === me
              ? "This device stops approving sends, and this window is read-only until it's paired again."
              : `${unpairing} stops approving sends. The other devices keep theirs.`}{" "}
            Pairing again needs a confirm outside the app.
          </p>
        </Modal>
      ) : null}
    </section>
  );
}

/** This device's line: its trust once paired, and while it isn't, where to see what's happening. */
function ThisDevice({ pairing, device, onUnpair }: { pairing: Pairing; device?: PairedDevice; onUnpair: () => void }) {
  const { navigate } = useApp();
  if (pairing.state === "paired") {
    return <DeviceRow device={device ?? { device: pairing.device, trust: pairing.trust, route: "local", ...(pairing.pin ? { pin: pairing.pin } : {}) }} self onUnpair={onUnpair} />;
  }
  const line =
    pairing.state === "pending"
      ? deviceLine(pairing.request.device, pairing.request.trust, pairing.request.pin)
      : pairing.state === "signature_required"
        ? "This device · pairs by its signature"
        : pairing.state === "app_changed"
          ? `${deviceLine(pairing.device, "unsigned_user", pairing.pinned ?? pairing.now)} · updated`
          : "This device · not paired";
  const status = pairing.state === "pending" ? (pairing.request.rePair ? "Updated: waiting for your confirm" : "Waiting for your confirm") : null;
  return (
    <li className="device-row" data-testid="device-row">
      <div className="device-row__line">
        <span className="device-row__name" data-testid="device-line">
          {line}
        </span>
        <span className="muted device-row__tag">{status ?? "This device"}</span>
        <span className="device-row__end">
          <button type="button" className="device-row__toggle" onClick={() => navigate({ name: "pairing" })}>
            Details
          </button>
        </span>
      </div>
    </li>
  );
}

function DeviceRow({ device, self = false, onUnpair }: { device: PairedDevice; self?: boolean; onUnpair?: () => void }) {
  const [why, setWhy] = useState(false);
  const whyId = useId();
  return (
    <li className="device-row" data-testid="device-row">
      <div className="device-row__line">
        <span className="device-row__name" data-testid="device-line">
          {deviceLine(device.device, device.trust, device.pin)}
        </span>
        {self ? <span className="muted device-row__tag">This device</span> : null}
        <span className="device-row__end">
          <button type="button" className="device-row__toggle" aria-expanded={why} aria-controls={whyId} onClick={() => setWhy(!why)}>
            Why
          </button>
          {onUnpair ? <MoreMenu label={`More for ${device.device}`} items={[{ label: "Unpair", onSelect: onUnpair }]} /> : null}
        </span>
      </div>
      <p className="muted device-row__why" id={whyId} hidden={!why}>
        {trustWhy(device.trust, device.pin)}
      </p>
    </li>
  );
}
