/**
 * Pairing this app device with its host's rlx (the 2026-11-30 decision, option C; rlxd's side is
 * rlx #57). Until rlx.app is signed, rlxd pins an unsigned build to its executable's hash: it is
 * labelled "unsigned (weaker)" everywhere, and it is never called dev mode.
 *
 * Four rules hold, here and in the core:
 * 1. The confirm comes from OUTSIDE the app being paired: an already-paired device, or the
 *    user-run `rlxd gate pair` in an interactive terminal with the attempt's short code (and
 *    rlxd's own tray, once rlxd says it has one). The app never draws a control that confirms
 *    its own pairing; it shows what is happening, those ways, and the code to type.
 * 2. Any binary change (an update) re-pairs through the same confirm. Until then the app is
 *    read-only and sends nothing.
 * 3. A signed build refuses the hash pin: the app says "This build pairs by its signature" and
 *    offers no hash path.
 * 4. The label is "unsigned (weaker)": in the Devices list, the pairing state, the request on
 *    another device, and the This-device line.
 *
 * The hash pin is only for user-writable installs (the macOS drag-install, the per-user NSIS,
 * the AppImage). A root- or admin-owned install (.deb/.rpm, the MSI) pairs on its path, owner
 * and mode with no pin and no re-pair on update: "unsigned (protected install)".
 *
 * This module is the model's words and rules, shared by the core, the screens and the fake engine.
 */
import type { PairConfirm, PairStatus, PairTrust } from "../engine/types.ts";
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
    case "unsigned (protected install)":
      return "This build isn't signed yet, but an administrator installed it where only they can change it, so rlx checks where it's installed and who owns it. Updates don't ask again.";
    case "dev mode":
      return "Paired while rlx ran in developer mode, which pins nothing. Only for development.";
  }
}

/** One way to confirm a waiting pairing, outside the app being paired. */
export interface ConfirmWay {
  id: "device" | "terminal" | "notification";
  text: string;
  /** The command to run, and the attempt's code to type at it. */
  command?: string;
  code?: string;
}

/**
 * The ways to confirm a waiting pairing, all outside the app being paired: a paired device, and
 * `rlxd gate pair` in a terminal with this attempt's code; rlxd's tray only where rlxd says it
 * can. The app lists them as text: none of them is a control in the app.
 */
export function confirmWays(confirm: PairConfirm): ConfirmWay[] {
  return [
    { id: "device", text: "On a device that's already paired, in Pending on you" },
    { id: "terminal", text: "In a terminal, run", command: "rlxd gate pair", code: confirm.code },
    ...(confirm.tray ? [{ id: "notification" as const, text: "In rlx's notification on this computer" }] : []),
  ];
}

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
  /** The outside ways to confirm it (none unless it waits for a confirm). */
  ways: ConfirmWay[];
  /** Offers to ask again (a request: it never confirms). */
  ask: boolean;
  /** Why, behind a reveal. */
  why: string;
}

const READ_ONLY = "Read-only here until then: nothing is sent.";

export function pairingView(status: PairStatus): PairingView {
  switch (status.state) {
    case "paired":
      return { title: "This device is paired", device: deviceLine(status.device, status.trust), ways: [], ask: false, why: trustWhy(status.trust) };
    case "confirm_pending":
      return {
        title: "Confirm this device",
        device: deviceLine(status.device, status.trust),
        line: READ_ONLY,
        ways: confirmWays(status.confirm),
        ask: false,
        why: "An app can't vouch for itself, so rlx asks you somewhere it already trusts.",
      };
    case "pin_changed":
      return {
        title: "rlx was updated · confirm it's still you",
        device: deviceLine(status.device, status.trust),
        line: READ_ONLY,
        ways: confirmWays(status.confirm),
        ask: false,
        why: "rlx pins this exact app while it's unsigned, and an update changes it. The old pairing alone doesn't carry over, so rlx asks you once more.",
      };
    case "unpaired":
      if (!status.why) return { title: "Confirm this device", line: "Asking rlx…", ways: [], ask: false, why: "An app can't vouch for itself, so rlx asks you somewhere it already trusts." };
      return {
        title: "Not paired",
        line: status.why === "denied" ? "The request was denied, so nothing is paired." : "This device was unpaired.",
        ways: [],
        ask: true,
        why: "Asking again only sends rlx a request. You confirm it outside this app.",
      };
    case "pin_refused_signed":
      return {
        title: "This build pairs by its signature",
        ways: [],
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
  if (trust === "unsigned (protected install)") {
    return `${device} runs a build of rlx that isn't signed yet, installed by an administrator. Approve only if you just installed rlx there. Deny pairs nothing.`;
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
