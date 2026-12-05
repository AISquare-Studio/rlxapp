/**
 * Pairing this app device with its host's rlx (the 2026-11-30 decision, option C; rlxd's side is
 * rlx #57 part 3). Until rlx.app is signed, rlxd pins an unsigned build in a user-writable install
 * to its executable's hash: "unsigned (weaker)", never dev mode.
 *
 * Four rules hold, here and in the core:
 * 1. The confirm comes from OUTSIDE the app being paired: a paired device answers rlxd's request,
 *    or the user enters the request's code at `rlxd gate approve <id>` in a terminal. The app
 *    never draws a control that confirms its own pairing; it shows what is happening, those
 *    ways, and the code (showing it confirms nothing).
 * 2. Any binary change (an update) re-pairs through the same confirm: rlxd answers `hello` with
 *    `app_changed`, and the app asks again. Until confirmed it is read-only and sends nothing.
 * 3. A signed rlxd refuses an unsigned app (`signature_required`): the app says "This build pairs
 *    by its signature" and offers no hash path.
 * 4. A pinned `unsigned_user` is labelled "unsigned (weaker)": in the Devices list, the pairing
 *    state, the request on another device, and the This-device line.
 *
 * Only a user-writable install is pinned. A root- or admin-owned one (`unsigned_protected`)
 * pairs on its path, owner and mode, with no pin and no re-pair on update.
 *
 * This module is the app's view of it (the core's `Pairing`), its words and its rules, shared by
 * the core, the screens and the fake engine.
 */
import type { GateConfirmWay, GatePending, GatePin, GateTrust } from "../engine/types.ts";
import type { PendingItem } from "./pending.ts";

/** Why a request ended without pairing, or this device was unpaired. */
/** `refused`: any other refusal (a wrong confirm, a request rlxd no longer knows): said neutrally, never "denied". */
export type PairFailure = "denied" | "expired" | "too_many_tries" | "not_the_requester" | "unpaired" | "refused";

/** This device's pairing, as the core follows it. */
export type Pairing =
  /** The gate role: this device approves sends. */
  | { state: "paired"; device: string; trust: GateTrust; pin?: GatePin }
  /** A request waits for its outside confirm (`re_pair` after an update). */
  | { state: "pending"; request: GatePending }
  /** rlxd saw a changed binary (`app_changed`): the app is asking to re-pair. */
  | { state: "app_changed"; device: string; pinned: GatePin | null; now: GatePin }
  /** Not paired: asking for the first time (no `reason`), or a request ended without pairing. */
  | { state: "not_paired"; reason?: PairFailure }
  /** A signed rlxd refuses this unsigned app: no hash path. */
  | { state: "signature_required" };

/** How a device's trust reads everywhere: "signed", "unsigned (weaker)", "unsigned (protected install)", "dev mode". */
export function trustLabel(trust: GateTrust, pin?: GatePin): string {
  switch (trust) {
    case "signed":
      return "signed";
    // Only a pinned unsigned_user is the weaker pin. One paired before pins re-pairs once.
    case "unsigned_user":
      return pin ? "unsigned (weaker)" : "unsigned (not pinned yet)";
    case "unsigned_protected":
      return "unsigned (protected install)";
    case "dev":
      return "dev mode";
  }
}

/** A device's one line, the same everywhere: "<name> · <trust>". */
export function deviceLine(name: string, trust: GateTrust, pin?: GatePin): string {
  return `${name} · ${trustLabel(trust, pin)}`;
}

/** A pairing request's text, on the paired devices it asks: "<device> wants to pair · unsigned (weaker)". */
export function pairingRequestText(device: string, trust: GateTrust, pin?: GatePin): string {
  return `${device} wants to pair · ${trustLabel(trust, pin)}`;
}

/** A pin, as Why shows it: "cdhash 3f9a1c0b7e2d". */
export function pinText(pin: GatePin): string {
  return `${pin.kind} ${pin.short}`;
}

/** Why a device is trusted the way it is: behind a reveal, never shown by default. */
export function trustWhy(trust: GateTrust, pin?: GatePin): string {
  switch (trust) {
    case "signed":
      return "rlx checks this app's code signature every time it connects.";
    case "unsigned_user":
      return pin
        ? `This build isn't signed yet, so rlx pinned this exact app (${pinText(pin)}) when you confirmed it. That's weaker than a signature, and every update asks you to confirm again.`
        : "Paired before rlx pinned unsigned apps: it confirms once more when it next connects.";
    case "unsigned_protected":
      return "This build isn't signed yet, but an administrator installed it where only they can change it, so rlx checks where it's installed and who owns it. Updates don't ask again.";
    case "dev":
      return "Paired while rlx ran in developer mode, which checks nothing. Only for development.";
  }
}

/** Why a request on a paired device is worth a second look: behind a reveal on its card. */
export function requestWhy(device: string, pin?: GatePin): string {
  const pinned = pin ? ` (${pinText(pin)})` : "";
  return `${device} runs a build of rlx that isn't signed yet, so rlx pins that exact app${pinned}. Approve only if you just installed or updated rlx there. Deny pairs nothing.`;
}

/** One way to confirm a waiting request, outside the app being paired. */
export interface ConfirmWay {
  id: GateConfirmWay;
  text: string;
  /** The command to run (the app offers to copy it), and the code to enter at it. */
  command?: string;
  code?: string;
}

/**
 * The ways to confirm a waiting request, as rlxd lists them (`confirm`): the host's CLI with the
 * request's code, and a paired device. The app shows them as text: none is a control in the app.
 * Its only button copies the command, never the code: the user types the code.
 *
 * The host's CLI comes first and says "on this computer": on one host, a device pinned to the
 * same code can't confirm the request (rlx #713, `self_confirm`), so with a single computer the
 * terminal is the way. A paired device is the way from another computer.
 */
export function confirmWays(request: GatePending): ConfirmWay[] {
  const ways = request.confirm.map(
    (way): ConfirmWay =>
      way === "device"
        ? { id: "device", text: "From another computer: on a paired device, in Pending on you" }
        : { id: "host", text: "On this computer: in a terminal, run", command: `rlxd gate approve ${request.requestId}`, code: request.code },
  );
  return ways.sort((a, b) => (a.id === b.id ? 0 : a.id === "host" ? -1 : 1));
}

/** This device may act (send, approve, answer) only once paired. Not read yet fails closed. */
export function isConfirmed(pairing: Pairing | null): boolean {
  return pairing?.state === "paired";
}

/**
 * The window is read-only: this device isn't paired, or its pairing hasn't been read yet (a first
 * `hello` that failed). It says which: "Checking this device…" until the first read.
 */
export function isReadOnly(pairing: Pairing | null): boolean {
  return pairing?.state !== "paired";
}

/** What the pairing view shows for a state. */
export interface PairingView {
  title: string;
  /** The device's line, where it has a trust to show. */
  device?: string;
  /** One short line under it. */
  line?: string;
  /** The outside ways to confirm it (none unless a request waits). */
  ways: ConfirmWay[];
  /** Offers to ask again (a new request: it never confirms). */
  ask: boolean;
  /** Why, behind a reveal. */
  why: string;
}

const READ_ONLY = "Read-only here until then: nothing is sent.";
const UPDATED = "rlx was updated · confirm it's still you";
const VOUCH = "An app can't vouch for itself, so rlx asks you somewhere it already trusts.";
/** rlx #713: why the terminal is the way on a single computer. */
const ONE_COMPUTER = "On a single computer that's the terminal: another copy of rlx there runs the same code, so it can't confirm this one either.";
const AGAIN = "Asking again starts a new request with a new code. You confirm it outside this app.";

const FAILED: Record<PairFailure, { title: string; line: string }> = {
  denied: { title: "Not paired", line: "The request was denied, so nothing is paired." },
  expired: { title: "The request expired", line: "Nothing was paired." },
  too_many_tries: { title: "Too many wrong codes", line: "Nothing was paired." },
  not_the_requester: { title: "Not paired", line: "That request was made from another window." },
  unpaired: { title: "Not paired", line: "This device was unpaired." },
  refused: { title: "Not paired", line: "Nothing was paired." },
};

export function pairingView(pairing: Pairing): PairingView {
  switch (pairing.state) {
    case "paired":
      return { title: "This device is paired", device: deviceLine(pairing.device, pairing.trust, pairing.pin), ways: [], ask: false, why: trustWhy(pairing.trust, pairing.pin) };
    case "pending": {
      const { request } = pairing;
      return {
        title: request.rePair ? UPDATED : "Confirm this device",
        device: deviceLine(request.device, request.trust, request.pin),
        line: READ_ONLY,
        ways: confirmWays(request),
        ask: false,
        why: request.rePair
          ? `rlx pins this exact app while it's unsigned (${pinText(request.pin)} now), and an update changes it. The old pairing alone doesn't carry over, so rlx asks you once more. ${ONE_COMPUTER}`
          : `${VOUCH} ${ONE_COMPUTER}`,
      };
    }
    case "app_changed":
      return { title: UPDATED, line: "Asking rlx…", ways: [], ask: false, why: VOUCH };
    case "not_paired":
      if (!pairing.reason) return { title: "Confirm this device", line: "Asking rlx…", ways: [], ask: false, why: VOUCH };
      return { ...FAILED[pairing.reason], ways: [], ask: true, why: AGAIN };
    case "signature_required":
      return {
        title: "This build pairs by its signature",
        ways: [],
        ask: false,
        why: "This rlx only pairs apps signed by rlx's publisher. It never pins an unsigned app instead.",
      };
  }
}

/** The device this pairing is about, where it names one. */
export function pairingDevice(pairing: Pairing | null): string | undefined {
  if (!pairing) return undefined;
  if (pairing.state === "paired" || pairing.state === "app_changed") return pairing.device;
  return pairing.state === "pending" ? pairing.request.device : undefined;
}

/**
 * A request pinned to the very code this paired device is pinned to. On one host rlxd always
 * refuses this device's answer to it (`self_confirm`, rlx #713): the same build could be the asker
 * itself. So its card shows the way (the host's CLI with the code), never Approve or Deny.
 */
export function isSameCodeRequest(item: PendingItem, pairing: Pairing | null): boolean {
  const mine = pairing?.state === "paired" ? pairing.pin : undefined;
  const theirs = item.pairing?.pin;
  return Boolean(mine && theirs && mine.kind === theirs.kind && mine.short === theirs.short);
}

/**
 * A pairing request about this device. The device being paired never shows it: it can't vouch
 * for itself, so it never draws an Approve for its own pairing.
 */
export function isOwnPairingRequest(item: PendingItem, device: string | undefined): boolean {
  return item.pairing !== undefined && device !== undefined && item.pairing.device === device;
}
