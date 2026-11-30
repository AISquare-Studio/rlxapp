/**
 * FakeGate: the FakeEngine's stand-in for rlxd's per-device gate (`gate.*`), with the pairing of
 * rlx #57 part 3. It plays rlxd's parts:
 * - an unsigned app in a user-writable install (the macOS drag-install, the per-user NSIS, the
 *   AppImage) is `unsigned_user`: every approval is a two-step request. `gate.pair` answers
 *   `pending` with a code, and `gate.pair_wait` resolves once the request is decided outside the
 *   app: a paired device's `gate.pair_answer`, or `rlxd gate approve <id>` in a terminal with the
 *   code (three tries). Approved, rlxd pins the app's binary;
 * - an update changes the binary: `hello` answers `app_changed`, and the app re-pairs the same
 *   way. A request waiting meanwhile ends `app_changed`;
 * - a root- or admin-owned install is `unsigned_protected`: rlxd checks its path, owner and mode
 *   and pairs it at once, with no pin and no re-pair on update;
 * - a signed rlxd (its signer set at build) refuses an unsigned app: `signature_required`;
 * - a request expires, and only the connection that asked may wait on it (`not_the_requester`);
 * - on one host, neither the request's own device nor a device pinned to the SAME code may answer
 *   it (`self_confirm`, rlx #713): a second copy of the same build could be the asker itself. So
 *   on a single computer the confirm is the host's CLI, `rlxd gate approve <id>` with the code.
 * Each request also goes to the paired devices' Pending, as `gate.pair.requested` does.
 *
 * The demo and the tests play the outsiders: another paired app device ("Desk PC"), the user at
 * the host's CLI, and rlx's TUI (whose Approve gets not_gate). Every name is a placeholder.
 */
import { PAIR_APPROVE, PAIR_DENY, type PendingDevice, type PendingItem } from "../../core/pending.ts";
import { pairingRequestText, trustLabel } from "../../core/pairing.ts";
import type { InstallKind, PairingDecider, PairingOutcome, PairingScenario } from "../demo.ts";
import type { GateApi, GatePaired, GatePending, GatePin, GateReason, GateRefusal, GateTrust, PairedDevice, Unsubscribe } from "../types.ts";
import type { FakePending } from "./pending.ts";

/** The device that asks to pair with this host in the demo. A placeholder name. */
export const NEW_DEVICE = "New laptop";
/** A second copy of this app's own build on this host, asking to pair: pinned to the same code. A placeholder name. */
export const SAME_CODE_DEVICE = "Second copy";

/** How rlxd trusts an unsigned app, by how it was installed. */
export const INSTALL_TRUST: Record<InstallKind, GateTrust> = { user: "unsigned_user", protected: "unsigned_protected" };

/** Wrong codes `rlxd gate approve` takes before the request fails. */
export const HOST_TRIES = 3;
/** How long a request waits. */
export const REQUEST_TTL_MS = 10 * 60_000;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A request's code, `XXXX-XXXX` in Crockford base32: fixed per attempt, so the preview's shots are stable. */
export function attemptCode(attempt: number): string {
  let n = (attempt * 2_654_435_761) >>> 0;
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += CROCKFORD[n % 32];
    n = (Math.floor(n / 32) + attempt * 131 + i * 17) >>> 0;
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A binary's pin: its hash's first 12 hex digits, fixed per build so the shots are stable. */
export function binaryPin(build: number, kind: GatePin["kind"] = "cdhash"): GatePin {
  let n = (build * 2_246_822_519 + (kind === "cdhash" ? 7 : 13)) >>> 0;
  let short = "";
  for (let i = 0; i < 12; i += 1) {
    short += (n % 16).toString(16);
    n = (Math.floor(n / 16) + build * 977 + i * 31) >>> 0;
  }
  return { kind, short };
}

export interface FakeGateOptions {
  now: () => number;
  pending: FakePending;
  /** This app's connection: its device name. */
  device: string;
  /** Another paired app device the demo plays (it answers requests in Pending). */
  other: PendingDevice;
  /** The host's paired devices to start with; this app holds a credential if it is among them. */
  devices: PairedDevice[];
  scenario?: PairingScenario;
  /** How this app was installed; a user-writable install by default. */
  install?: InstallKind;
}

interface Request {
  pending: GatePending;
  /** This app's connection asked; or another device did. */
  byApp: boolean;
  triesLeft: number;
  outcome?: GatePaired | GateRefusal;
  waiters: ((result: GatePaired | GateRefusal) => void)[];
}

const refused = (reason: Exclude<GateReason, "app_changed" | "wrong_code">): GateRefusal => ({ error: "not_gate", detail: { reason } });

/**
 * Whose request an outsider acts on: this app's own (`own`: the tests and the browser checks play
 * the outside world through FakeEngine's `PreviewOutside`), or another device's (`other`: the
 * window's demo menu, which never touches this app's own request).
 */
export type Whose = "own" | "other";

export class FakeGate implements GateApi {
  /** rlxd's paired devices, with their pins. */
  private list: PairedDevice[];
  /** This app's credential (the app's core holds it); null before it pairs, or once revoked. */
  private credential: string | null;
  /** This app's binary: an update makes a new one, with a new pin. */
  private build = 1;
  private install: InstallKind;
  /** rlxd's signer is set at build: it pairs signed apps only. */
  private signedRlxd = false;
  private current: PairingScenario = "paired";
  private attempts = 0;
  private readonly requests = new Map<string, Request>();
  private readonly listeners = new Set<() => void>();
  private readonly options: FakeGateOptions;

  constructor(options: FakeGateOptions) {
    this.options = options;
    this.install = options.install ?? "user";
    this.list = structuredClone(options.devices);
    this.credential = this.record() ? `cred-${options.device}` : null;
    if (options.scenario && options.scenario !== "paired") this.setScenario(options.scenario);
  }

  // ---- gate.* ----------------------------------------------------------------------------------

  hello(): Promise<GatePaired | GateRefusal | null> {
    const mine = this.record();
    if (!this.credential || !mine) {
      // Never paired, or revoked: the app holds no credential that works.
      this.credential = null;
      return Promise.resolve(null);
    }
    if (this.signedRlxd && mine.trust !== "signed") return Promise.resolve(refused("signature_required"));
    if (this.pinChanged(mine)) {
      return Promise.resolve({ error: "not_gate", detail: { reason: "app_changed", device: mine.device, pinned: mine.pin ?? null, now: this.pinNow() } });
    }
    return Promise.resolve(this.pairedReply(mine));
  }

  pair(): Promise<GatePaired | GatePending | GateRefusal> {
    const me = this.options.device;
    if (this.signedRlxd) return Promise.resolve(refused("signature_required"));
    if (this.install === "protected") {
      // Root or an administrator installed it: rlxd checks its path, owner and mode, no pin.
      const device: PairedDevice = { device: me, trust: "unsigned_protected", route: "local" };
      this.upsert(device);
      this.credential = `cred-${me}`;
      this.changed();
      return Promise.resolve(this.pairedReply(device));
    }
    const mine = this.record();
    if (this.credential && mine && !this.pinChanged(mine)) return Promise.resolve(this.pairedReply(mine));
    // A new attempt voids this app's older one: its code no longer works.
    for (const request of this.requests.values()) if (request.byApp && !request.outcome) this.finish(request, "expired", "Replaced by a new request");
    const request = this.open(me, "unsigned_user", this.pinNow(), Boolean(this.credential && mine), true);
    this.changed();
    return Promise.resolve(structuredClone(request.pending));
  }

  pairWait(requestId: string): Promise<GatePaired | GateRefusal> {
    const request = this.requests.get(requestId);
    // Only the connection that asked may wait on a request.
    if (!request?.byApp) return Promise.resolve(refused("not_the_requester"));
    if (request.outcome) return Promise.resolve(structuredClone(request.outcome));
    return new Promise((resolve) => request.waiters.push(resolve));
  }

  async pairAnswer(requestId: string, approve: boolean): Promise<{ ok: true } | GateRefusal> {
    const request = this.requests.get(requestId);
    const item = this.itemFor(requestId);
    if (!request || !item) return { error: "not_found" };
    // This app's connection answers as its paired device. Its own request is never its to answer,
    // and neither is one pinned to the code this app is pinned to (rlx #713): on one host, the same
    // build could be the asker itself. Approve or Deny alike: the host's CLI decides it.
    if (request.pending.device === this.options.device || this.sameCode(request)) return refused("self_confirm");
    if (!this.isGate()) return { error: "not_gate" };
    const result = await this.options.pending.answer(item.id, { kind: "choice", label: approve ? PAIR_APPROVE : PAIR_DENY });
    return result?.status === "answered" ? { ok: true } : { error: "not_found" };
  }

  devices(): Promise<PairedDevice[]> {
    return Promise.resolve(structuredClone(this.paired()));
  }

  unpair(device: string): Promise<{ ok: true } | GateRefusal> {
    // Only a paired app device holds the gate role that may revoke a credential.
    if (!this.isGate()) return Promise.resolve({ error: "not_gate" });
    if (!this.list.some((d) => d.device === device)) return Promise.resolve({ error: "not_found" });
    this.list = this.list.filter((d) => d.device !== device);
    if (device === this.options.device) this.credential = null;
    this.changed();
    return Promise.resolve({ ok: true });
  }

  onChanged(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- for the engine and FakePending ----------------------------------------------------------

  /** The gate role's names now (`Engine.gateDevices`): paired devices whose pin holds. */
  names(): string[] {
    return this.paired().map((d) => d.device);
  }

  /** A request was answered in Pending by a paired app device, or dismissed (FakePending calls this). */
  decided(item: PendingItem, approved: boolean): void {
    const request = item.pairing ? this.requests.get(item.pairing.requestId) : undefined;
    if (request) this.finish(request, approved ? "approved" : "denied");
  }

  // ---- the demo and the tests ----------------------------------------------------------------

  scenario(): PairingScenario {
    return this.current;
  }

  installKind(): InstallKind {
    return this.install;
  }

  /** Puts this app in a scenario. A request it was waiting on ends the way rlxd would end it. */
  setScenario(scenario: PairingScenario): void {
    const me = this.options.device;
    this.current = scenario;
    this.signedRlxd = scenario === "signed";
    switch (scenario) {
      case "paired": {
        this.endAppRequests("expired", "Withdrawn");
        const trust = INSTALL_TRUST[this.install];
        this.upsert({ device: me, trust, route: "local", ...(trust === "unsigned_user" ? { pin: this.pinNow() } : {}) });
        this.credential = `cred-${me}`;
        break;
      }
      case "new":
      case "signed":
        // A fresh install: rlxd has never seen it, and it holds no credential.
        this.endAppRequests("expired", "Withdrawn");
        this.list = this.list.filter((d) => d.device !== me);
        this.credential = null;
        break;
      case "updated":
        // A new binary. A request it was waiting on ends app_changed; a pinned pairing no longer
        // holds, so its next hello says app_changed. A protected install has no pin: no change.
        this.build += 1;
        this.endAppRequests("app_changed", "The app changed: rlx asks again");
        break;
    }
    this.changed();
  }

  /** A fresh install of this app as `kind`: it starts as a new device. */
  reinstall(kind: InstallKind): void {
    this.install = kind;
    this.setScenario("new");
  }

  /**
   * Another app device asks to pair with this host: `gate.pair.requested` on the paired devices.
   * `sameCode`: a second copy of this app's own build on this host, pinned to the same code, which
   * this app can't confirm (`self_confirm`).
   */
  requestElsewhere(options: { sameCode?: boolean } = {}): void {
    if (options.sameCode) this.open(SAME_CODE_DEVICE, "unsigned_user", this.pinNow(), false, false);
    else this.open(NEW_DEVICE, "unsigned_user", binaryPin(this.attempts + 40, "sha256"), false, false);
    this.changed();
  }

  /**
   * The user at the host's CLI: `rlxd gate approve <id>` in an interactive terminal, entering
   * `code`, for the oldest open request: this app's own (`own`) or another device's (`other`). A
   * wrong code costs a try; the last one fails the request.
   */
  enterCode(code: string, whose: Whose): PairingOutcome | null {
    const request = this.oldestOpen(whose);
    if (!request) return null;
    if (code !== request.pending.code) {
      request.triesLeft -= 1;
      if (request.triesLeft > 0) return { ok: false, error: "wrong_code", triesLeft: request.triesLeft };
      this.finish(request, "too_many_tries", "Too many wrong codes: nothing was paired");
      return { ok: false, error: "too_many_tries" };
    }
    this.finish(request, "approved", "Confirmed with rlxd gate approve");
    return { ok: true };
  }

  /** `rlxd gate deny <id>` for the oldest open request: this app's own, or another device's. */
  denyAtHost(whose: Whose): PairingOutcome | null {
    const request = this.oldestOpen(whose);
    if (!request) return null;
    this.finish(request, "denied", "Denied with rlxd gate deny: nothing was paired");
    return { ok: true };
  }

  /** The oldest open request expires: this app's own, or another device's. */
  expire(whose: Whose): boolean {
    const request = this.oldestOpen(whose);
    if (request) this.finish(request, "expired", "Expired: nothing was paired");
    return Boolean(request);
  }

  /**
   * Decides the oldest open request from outside the app it is about: this app's own (`own`, for
   * the tests and the browser checks, never a control in the window) or another device's
   * (`other`, the window's demo menu). Null when none is open.
   */
  async decide(from: PairingDecider, decision: "approve" | "deny", whose: Whose): Promise<PairingOutcome | null> {
    const request = this.oldestOpen(whose);
    const item = request ? this.itemFor(request.pending.requestId) : undefined;
    if (!request || !item) return null;
    if (from === "host") return decision === "approve" ? this.enterCode(request.pending.code, whose) : this.denyAtHost(whose);
    const label = decision === "approve" ? PAIR_APPROVE : PAIR_DENY;
    // Another paired app device answers (gate.pair_answer); rlx's TUI isn't the gate: its
    // Approve gets not_gate, and its Deny is a dismissal, which pairs nothing.
    const device: PendingDevice = from === "device" ? this.options.other : { surface: "tui", client: "rlx" };
    const call =
      from === "tui" && decision === "deny" ? this.options.pending.dismissFrom(device, item.id) : await this.options.pending.answerFrom(device, item.id, { kind: "choice", label });
    return call.ok ? { ok: true } : { ok: false, error: call.error };
  }

  // ---- internals -----------------------------------------------------------------------------

  private record(): PairedDevice | undefined {
    return this.list.find((d) => d.device === this.options.device);
  }

  private pinNow(): GatePin {
    return binaryPin(this.build);
  }

  /** A pinned app whose binary isn't the one pinned (or one paired before pins). */
  private pinChanged(device: PairedDevice): boolean {
    return device.trust === "unsigned_user" && device.pin?.short !== this.pinNow().short;
  }

  /** A request pinned to the very code this app is pinned to: on one host, rlxd's `self_confirm`. */
  private sameCode(request: Request): boolean {
    const pin = this.record()?.pin;
    return Boolean(pin && pin.kind === request.pending.pin.kind && pin.short === request.pending.pin.short);
  }

  /** This app's connection holds the gate role now. */
  private isGate(): boolean {
    const mine = this.record();
    return Boolean(this.credential && mine && !this.pinChanged(mine) && !(this.signedRlxd && mine.trust !== "signed"));
  }

  /** The paired devices whose pairing holds: this app's not while its pin changed. */
  private paired(): PairedDevice[] {
    return this.list.filter((d) => !(d.device === this.options.device && (this.pinChanged(d) || !this.credential)));
  }

  private pairedReply(device: PairedDevice): GatePaired {
    return { status: "paired", credential: `cred-${device.device}`, device: device.device, route: device.route, trust: device.trust, ...(device.pin ? { pin: device.pin } : {}) };
  }

  private upsert(device: PairedDevice): void {
    this.list = [...this.list.filter((d) => d.device !== device.device), device];
    // Keep the order rlxd lists them in: this app where it was.
    this.list.sort((a, b) => (a.device === this.options.device ? -1 : b.device === this.options.device ? 1 : 0));
  }

  private oldestOpen(whose: Whose): Request | undefined {
    return [...this.requests.values()].find((r) => !r.outcome && r.byApp === (whose === "own"));
  }

  private itemFor(requestId: string): PendingItem | undefined {
    return this.options.pending.openPairings().find((i) => i.pairing?.requestId === requestId);
  }

  /** A new request: its code, and an item on the paired devices' Pending (`gate.pair.requested`). */
  private open(device: string, trust: "unsigned_user", pin: GatePin, rePair: boolean, byApp: boolean): Request {
    this.attempts += 1;
    const requestId = `req-${this.attempts}`;
    const pending: GatePending = {
      status: "pending",
      requestId,
      code: attemptCode(this.attempts),
      expiresAt: this.options.now() + REQUEST_TTL_MS,
      device,
      trust,
      pin,
      rePair,
      confirm: ["device", "host"],
    };
    const request: Request = { pending, byApp, triesLeft: HOST_TRIES, waiters: [] };
    this.requests.set(requestId, request);
    void this.options.pending.add({
      key: `pair:${requestId}`,
      kind: "approval",
      asker: "rlx",
      title: rePair ? `rlx was updated on ${device}` : "A device wants to pair",
      text: pairingRequestText(device, trust, pin),
      suggested: [
        { label: PAIR_APPROVE, description: "It can approve sends from then on" },
        { label: PAIR_DENY, description: "Nothing is paired" },
      ],
      topic: "pairing",
      ownerOnly: true,
      createdAt: this.options.now(),
      pairing: { requestId, device, trust, pin, rePair },
    });
    return request;
  }

  private endAppRequests(reason: "expired" | "app_changed", delivery: string): void {
    for (const request of this.requests.values()) if (request.byApp && !request.outcome) this.finish(request, reason, delivery);
  }

  /**
   * rlxd ends a request: approved pins the device (and gives this app its credential); anything
   * else pairs nothing, and a denied re-pair loses the old pin too. Its waiter hears the outcome,
   * and its Pending item closes where it is still open.
   */
  private finish(request: Request, outcome: "approved" | "denied" | "expired" | "too_many_tries" | "app_changed", delivery?: string): void {
    if (request.outcome) return;
    const { device, pin } = request.pending;
    const me = device === this.options.device;
    if (outcome === "approved") {
      const paired: PairedDevice = { device, trust: request.pending.trust, route: "local", pin };
      this.upsert(paired);
      if (me) this.credential = `cred-${device}`;
      request.outcome = this.pairedReply(paired);
    } else if (outcome === "app_changed") {
      request.outcome = { error: "not_gate", detail: { reason: "app_changed", device, pinned: this.record()?.pin ?? null, now: this.pinNow() } };
    } else {
      if (outcome === "denied") {
        this.list = this.list.filter((d) => d.device !== device);
        if (me) this.credential = null;
      }
      request.outcome = refused(outcome);
    }
    const item = this.itemFor(request.pending.requestId);
    if (item) this.options.pending.closePairing(item.id, delivery ?? (outcome === "approved" ? `Paired: ${device} · ${trustLabel(request.pending.trust, pin)}` : "Nothing was paired"));
    for (const waiter of request.waiters.splice(0)) waiter(structuredClone(request.outcome));
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
