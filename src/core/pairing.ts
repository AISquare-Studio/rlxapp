/**
 * Pairing this app device with its host's rlx (the 2026-11-30 decision, option C; rlxd's side is
 * rlx #57). Until rlx.app is signed, rlxd pins an unsigned build to its executable's hash: it is
 * labelled "unsigned (weaker)" everywhere, and it is never called dev mode.
 *
 * Four rules hold, here and in the core:
 * 1. The confirm comes from OUTSIDE the app being paired: rlxd's own notification, the user-run
 *    `rlxd gate pair`, or an already-paired device. The app never draws a control that confirms
 *    its own pairing; it shows what is happening and those three ways.
 * 2. Any binary change (an update) re-pairs through the same confirm. Until then the app is
 *    read-only and sends nothing.
 * 3. A signed build refuses the hash pin: the app says "This build pairs by its signature" and
 *    offers no hash path.
 * 4. The label is "unsigned (weaker)": in the Devices list, the pairing state, the request on
 *    another device, and the This-device line.
 *
 * This module is the model's words and rules, shared by the core, the screens and the fake engine.
 */
import type { PairStatus, PairTrust } from "../engine/types.ts";
import type { PendingItem } from "./pending.ts";

/** A device's one line, the same everywhere: "<name> · <trust>". */
export function deviceLine(name: string, trust: PairTrust): string {
  return `${name} · ${trust}`;
}

/** A pairing request's text, on the paired devices it asks: "<device> wants to pair · <trust>". */
export function pairingRequestText(device: string, trust: PairTrust): string {
  return `${device} wants to pair · ${trust}`;
}

/** Why a device is trusted the way it is: behind a reveal, never shown by default. */
export function trustWhy(trust: PairTrust): string {
  switch (trust) {
    case "signed":
      return "rlx checks this app's code signature every time it connects.";
    case "unsigned (weaker)":
      return "This build isn't signed yet, so rlx pinned this exact app when you confirmed it. That's weaker than a signature, and every update asks you to confirm again.";
    case "dev mode":
      return "Paired while rlx ran in developer mode, which pins nothing. Only for development.";
  }
}

/**
 * The three ways to confirm a pairing, all outside the app being paired. The app lists them as
 * text: none of them is a control in the app.
 */
export const CONFIRM_WAYS: readonly { id: "notification" | "terminal" | "device"; text: string; command?: string }[] = [
  { id: "notification", text: "In rlx's notification on this computer" },
  { id: "terminal", text: "In a terminal, run", command: "rlxd gate pair" },
  { id: "device", text: "On a device that's already paired, in Pending on you" },
];

/** This device may act (send, approve, answer) only once paired. Not read yet fails closed. */
export function isConfirmed(pairing: PairStatus | null): boolean {
  return pairing?.state === "paired";
}

/** The window is read-only: the pairing was read, and this device isn't paired. */
export function isReadOnly(pairing: PairStatus | null): boolean {
  return pairing !== null && pairing.state !== "paired";
}

/** What the pairing view shows for a state. */
export interface PairingView {
  title: string;
  /** The device's line, where it has a trust to show. */
  device?: string;
  /** One short line under it. */
  line?: string;
  /** Lists the three outside ways to confirm. */
  ways: boolean;
  /** Offers to ask again (a request: it never confirms). */
  ask: boolean;
  /** Why, behind a reveal. */
  why: string;
}

const READ_ONLY = "Read-only here until then: nothing is sent.";

export function pairingView(status: PairStatus): PairingView {
  switch (status.state) {
    case "paired":
      return { title: "This device is paired", device: deviceLine(status.device, status.trust), ways: false, ask: false, why: trustWhy(status.trust) };
    case "confirm_pending":
      return {
        title: "Confirm this device",
        device: deviceLine(status.device, status.trust),
        line: READ_ONLY,
        ways: true,
        ask: false,
        why: "An app can't vouch for itself, so rlx asks you somewhere it already trusts.",
      };
    case "pin_changed":
      return {
        title: "rlx was updated · confirm it's still you",
        device: deviceLine(status.device, status.trust),
        line: READ_ONLY,
        ways: true,
        ask: false,
        why: "rlx pins this exact app while it's unsigned, and an update changes it. The old pairing alone doesn't carry over, so rlx asks you once more.",
      };
    case "unpaired":
      if (!status.why) return { title: "Confirm this device", line: "Asking rlx…", ways: false, ask: false, why: "An app can't vouch for itself, so rlx asks you somewhere it already trusts." };
      return {
        title: "Not paired",
        line: status.why === "denied" ? "The request was denied, so nothing is paired." : "This device was unpaired.",
        ways: false,
        ask: true,
        why: "Asking again only sends rlx a request. You confirm it outside this app.",
      };
    case "pin_refused_signed":
      return {
        title: "This build pairs by its signature",
        ways: false,
        ask: false,
        why: "Signed builds of rlx pair by their code signature. rlx never pins them the weaker way unsigned builds use.",
      };
  }
}

/** Why a request on a paired device is worth a second look: behind a reveal on its card. */
export function requestWhy(device: string, trust: PairTrust): string {
  if (trust === "unsigned (weaker)") {
    return `${device} runs a build of rlx that isn't signed yet, so rlx pins that exact app. Approve only if you just installed or updated rlx there. Deny pairs nothing.`;
  }
  return `Approve only if you just set up rlx on ${device}. Deny pairs nothing.`;
}

/**
 * A pairing request about this device. The device being paired never shows it: it can't vouch
 * for itself, so it never draws an Approve for its own pairing.
 */
export function isOwnPairingRequest(item: PendingItem, device: string | undefined): boolean {
  return item.pairing !== undefined && device !== undefined && item.pairing.device === device;
}
