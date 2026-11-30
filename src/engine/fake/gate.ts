/**
 * FakeGate: the FakeEngine's stand-in for rlxd's per-device gate (`gate.*`), with the unsigned
 * pin rlx #57 adds. It plays rlxd's parts:
 * - at the first confirm it pins this app device (to its binary, its credential and its uid);
 * - when that binary changes (an update), the old credential no longer counts: it asks for the
 *   same confirm again, and the device isn't in the gate role until it comes;
 * - a signed build (Team ID / Windows publisher constants set) refuses the hash pin;
 * - every request goes out as rlxd's own notification and as a Pending item on the paired
 *   devices: '<device> wants to pair · unsigned (weaker)', Approve / Deny.
 *
 * The confirm always comes from outside the app being paired. The demo and the tests play those
 * outsiders: rlxd's notification, `rlxd gate pair` in a terminal, another paired app device, and
 * rlx's TUI (whose Approve gets not_gate). Every device name is a placeholder.
 */
import { PAIR_APPROVE, PAIR_DENY, type PendingCall, type PendingDevice, type PendingItem } from "../../core/pending.ts";
import { pairingRequestText } from "../../core/pairing.ts";
import type { PairingDecider, PairingScenario } from "../demo.ts";
import type { GateApi, GateRefusal, PairResult, PairStatus, PairTrust, PairedDevice, Unsubscribe } from "../types.ts";
import type { FakePending } from "./pending.ts";

/** The device that asks to pair with this host in the demo. A placeholder name. */
export const NEW_DEVICE = "New laptop";

/** How rlxd trusts this preview's app build: unsigned, so the weaker pin. */
export const THIS_BUILD_TRUST: PairTrust = "unsigned (weaker)";

export interface FakeGateOptions {
  now: () => number;
  pending: FakePending;
  /** This app's connection: its device name. */
  device: string;
  /** Another paired app device the demo plays (it answers pairing requests in Pending). */
  other: PendingDevice;
  /** The host's paired devices to start with. */
  devices: PairedDevice[];
  scenario?: PairingScenario;
}

const DECIDED_BY: Record<"notification" | "gate-pair", { approve: string; deny: string }> = {
  notification: { approve: "Confirmed in rlx's notification", deny: "Denied in rlx's notification: nothing was paired" },
  "gate-pair": { approve: "Confirmed with rlxd gate pair", deny: "Denied with rlxd gate pair: nothing was paired" },
};

export class FakeGate implements GateApi {
  private list: PairedDevice[];
  private state: PairStatus;
  /** rlxd's build constants are set: it refuses unsigned-pin pairing. */
  private signedBuild = false;
  private current: PairingScenario = "paired";
  private requests = 0;
  private readonly listeners = new Set<() => void>();
  private readonly options: FakeGateOptions;

  constructor(options: FakeGateOptions) {
    this.options = options;
    this.list = structuredClone(options.devices);
    const mine = this.list.find((d) => d.name === options.device);
    this.state = mine ? { state: "paired", device: options.device, trust: mine.trust } : { state: "unpaired", device: options.device };
    if (options.scenario && options.scenario !== "paired") this.setScenario(options.scenario);
  }

  // ---- gate.* ----------------------------------------------------------------------------------

  status(): Promise<PairStatus> {
    return Promise.resolve(structuredClone(this.state));
  }

  pair(): Promise<PairResult> {
    const s = this.state;
    if (s.state === "paired") return Promise.resolve({ ok: true, state: "paired", trust: s.trust });
    if (s.state === "confirm_pending") return Promise.resolve({ ok: true, state: "confirm_pending", trust: s.trust });
    // The old credential alone never moves the pin: the confirm rlxd asked for is still the way.
    if (s.state === "pin_changed") return Promise.resolve({ ok: false, error: "pin_changed" });
    if (this.signedBuild || s.state === "pin_refused_signed") {
      this.set({ state: "pin_refused_signed", device: this.options.device });
      return Promise.resolve({ ok: false, error: "pin_refused_signed" });
    }
    this.raise(this.options.device, THIS_BUILD_TRUST, "new");
    this.set({ state: "confirm_pending", device: this.options.device, trust: THIS_BUILD_TRUST });
    return Promise.resolve({ ok: true, state: "confirm_pending", trust: THIS_BUILD_TRUST });
  }

  devices(): Promise<PairedDevice[]> {
    return Promise.resolve(structuredClone(this.paired()));
  }

  unpair(device: string): Promise<{ ok: true } | { ok: false; error: GateRefusal }> {
    // Only a paired app device holds the gate role that may revoke a credential.
    if (this.state.state !== "paired") return Promise.resolve({ ok: false, error: "not_gate" });
    if (!this.list.some((d) => d.name === device)) return Promise.resolve({ ok: false, error: "not_found" });
    this.list = this.list.filter((d) => d.name !== device);
    if (device === this.options.device) this.state = { state: "unpaired", device, why: "unpaired" };
    this.changed();
    return Promise.resolve({ ok: true });
  }

  onChanged(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- for the engine ------------------------------------------------------------------------

  /**
   * The gate role's names now (`Engine.gateDevices`): the paired devices whose pin holds. This
   * device, while its binary changed and isn't confirmed again, isn't among them.
   */
  names(): string[] {
    return this.paired().map((d) => d.name);
  }

  /** A pairing request was decided in Pending (FakePending calls this). */
  decided(item: PendingItem, approved: boolean): void {
    if (item.pairing) this.apply(item.pairing.device, item.pairing.trust, approved);
  }

  // ---- the demo and the tests ----------------------------------------------------------------

  scenario(): PairingScenario {
    return this.current;
  }

  /** Puts this device in a scenario; requests about it that were waiting become moot. */
  setScenario(scenario: PairingScenario): void {
    const me = this.options.device;
    this.current = scenario;
    this.signedBuild = scenario === "signed";
    for (const item of this.options.pending.openPairings()) {
      if (item.pairing?.device === me) this.options.pending.closePairing(item.id, "Withdrawn: rlx asks again");
    }
    const mine = this.list.find((d) => d.name === me);
    switch (scenario) {
      case "paired":
        if (!mine) this.list.push({ name: me, trust: THIS_BUILD_TRUST, route: "local", pairedAt: this.options.now() });
        this.state = { state: "paired", device: me, trust: mine?.trust ?? THIS_BUILD_TRUST };
        break;
      case "new":
      case "signed":
        // rlxd has never seen this app: it isn't paired, and it hasn't asked yet.
        this.list = this.list.filter((d) => d.name !== me);
        this.state = { state: "unpaired", device: me };
        break;
      case "updated": {
        // It was paired; its binary changed. rlxd saw the old credential on a new binary, so it
        // asks for the confirm again, and this device isn't in the gate role until it comes.
        const trust = mine?.trust ?? THIS_BUILD_TRUST;
        if (!mine) this.list.push({ name: me, trust, route: "local", pairedAt: this.options.now() });
        this.state = { state: "pin_changed", device: me, trust };
        this.raise(me, trust, "updated");
        break;
      }
    }
    this.changed();
  }

  /** Another app device asks to pair with this host: its request goes to rlxd's notification and to the paired devices. */
  requestElsewhere(device = NEW_DEVICE, trust: PairTrust = THIS_BUILD_TRUST): void {
    this.raise(device, trust, "new");
  }

  /**
   * Decides the oldest open pairing request from outside the app it is about. Null when none is
   * open. The device it is about can't decide it: that is the app this gate pins.
   */
  async decide(from: PairingDecider, decision: "approve" | "deny"): Promise<PendingCall | null> {
    const item = this.options.pending.openPairings()[0];
    if (!item?.pairing) return null;
    const label = decision === "approve" ? PAIR_APPROVE : PAIR_DENY;
    if (from === "device") return this.options.pending.answerFrom(this.options.other, item.id, { kind: "choice", label });
    if (from === "tui") {
      const tui: PendingDevice = { surface: "tui", client: "rlx" };
      // The TUI's Approve gets not_gate; its Deny is a dismissal, which pairs nothing.
      return decision === "approve" ? this.options.pending.answerFrom(tui, item.id, { kind: "choice", label }) : this.options.pending.dismissFrom(tui, item.id);
    }
    // rlxd's own notification, or `rlxd gate pair` run by the user: rlxd settles it itself.
    const closed = this.options.pending.closePairing(item.id, DECIDED_BY[from][decision]);
    if (!closed) return { ok: false, error: "not_open", item };
    this.apply(item.pairing.device, item.pairing.trust, decision === "approve");
    return { ok: true, item: closed };
  }

  // ---- internals -----------------------------------------------------------------------------

  /** The paired devices whose pin holds now. */
  private paired(): PairedDevice[] {
    const me = this.options.device;
    const held = this.state.state === "pin_changed";
    return this.list.filter((d) => !(held && d.name === me));
  }

  /** rlxd raises a request: its notification (not drawn by the app), and an item on the paired devices' Pending. */
  private raise(device: string, trust: PairTrust, reason: "new" | "updated"): void {
    this.requests += 1;
    void this.options.pending.add({
      key: `pair:${device}:${this.requests}`,
      kind: "approval",
      asker: "rlx",
      title: reason === "updated" ? `rlx was updated on ${device}` : "A device wants to pair",
      text: pairingRequestText(device, trust),
      suggested: [
        { label: PAIR_APPROVE, description: "It can approve sends from then on" },
        { label: PAIR_DENY, description: "Nothing is paired" },
      ],
      topic: "pairing",
      ownerOnly: true,
      createdAt: this.options.now(),
      pairing: { device, trust, reason },
    });
  }

  /** rlxd carries out a decision: Approve pins the device; Deny pairs nothing (an updated device loses its old pin too). */
  private apply(device: string, trust: PairTrust, approved: boolean): void {
    const me = device === this.options.device;
    if (approved) {
      const known = this.list.find((d) => d.name === device);
      if (!known) this.list.push({ name: device, trust, route: "local", pairedAt: this.options.now() });
      if (me) {
        this.state = { state: "paired", device, trust };
        this.current = "paired";
      }
    } else {
      this.list = this.list.filter((d) => d.name !== device);
      if (me) this.state = { state: "unpaired", device, why: "denied" };
    }
    this.changed();
  }

  private set(state: PairStatus): void {
    this.state = state;
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
