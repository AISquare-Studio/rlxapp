/**
 * "Pending on you" (owner brief, pending-on-you.md; task #30): one durable list of what waits on
 * the owner, wherever it came from. The list lives with the host's rlx (rlxd's `pending.*`,
 * mirrored by `Engine.pending`); the core follows it into its snapshot, and its send gate adds
 * the drafts it holds. Every surface (the app, the TUI, the Claude Code panel) reads the same list.
 *
 * This module is the model and its rules, shared by the core and the fake engine: the owner-only
 * rule (never assumed), the unread dot's marker, and the OS badge (a dot, never a count).
 */
import type { GatePin, GateTrust } from "../engine/types.ts";
import type { ConnectorId } from "./connectors.ts";

export type PendingKind =
  /** A run, or a board, asked the owner something. */
  | "question"
  /** A task is blocked on the owner. */
  | "blocked"
  /** A limited agent's handover failed. */
  | "handover"
  /** A dialog left open in an agent's pane (a permission prompt, AskUserQuestion). */
  | "dialog"
  /**
   * A send waits on the owner's approval: a draft the app's gate holds, or a write rlxd denied
   * while the app was away. Or an app device asks to pair (its `pairing`): rlxd's gate asks the
   * paired devices to confirm it.
   */
  | "approval";

export type PendingStatus = "open" | "answered" | "assumed" | "dismissed";

/**
 * An answer: one of the item's suggested answers, or free text (always available). An Approve of
 * a send names the account its card showed (`account`): the host records it with the answer, and
 * the send goes out on that account or not at all. // align to rlxd pending events
 */
export type PendingAnswer = { kind: "choice"; label: string; account?: SendAccountRef } | { kind: "text"; text: string };

/**
 * The account a send goes out on, as a card named it: the slot ("slot-2") and, when known, the
 * connector's identity there ("Team workspace"). Recorded with the decision (an Approve's answer,
 * the draft when Send is pressed under a rule, the claim) and checked again at the sink.
 * // align to rlxd pending events
 */
export interface SendAccountRef {
  account: string;
  identity?: string;
}

/**
 * Whether the account a send would go out on now is the one its decision named. The identity
 * counts once the decision named one (a slot whose Slack moved to another workspace is another
 * account to send on); a decision that named only the slot (a write rlx held) compares the slot.
 */
export function sameAccount(named: SendAccountRef, now: SendAccountRef): boolean {
  return named.account === now.account && (named.identity === undefined || named.identity === now.identity);
}

/** Why a send didn't go out on the account its decision named: it can't be named now, or it's another one. */
export type AccountRefusal = "account_unknown" | "account_changed";

/** An approval item's two decisions. Only these choices act on the send; free text never does. */
export const APPROVE_CHOICE = "Approve and send";
export const DISCARD_CHOICE = "Discard";

/** A pairing request's two decisions (rlxd's gate asks the paired devices). */
export const PAIR_APPROVE = "Approve";
export const PAIR_DENY = "Deny";

/**
 * What an item decides. The first six are the owner's alone (owner decision, 2026-11-25; pairing
 * a device, 2026-11-30): the manager never assumes them, however long they wait. The rest are
 * safe and reversible.
 */
export type PendingTopic = "merge-to-main" | "release" | "spending" | "deleting" | "sending" | "pairing" | "preference" | "clarification";

export const OWNER_ONLY_TOPICS: readonly PendingTopic[] = ["merge-to-main", "release", "spending", "deleting", "sending", "pairing"];

/** The only topics the manager may ever assume: safe and reversible. Everything else waits for the owner. */
export const ASSUMABLE_TOPICS: readonly PendingTopic[] = ["preference", "clarification"];

export interface SuggestedAnswer {
  label: string;
  description?: string;
}

/** Where an answer or a dismissal came from: rlxd's `hello` role, as rlx's pending API names it (`answered_device.surface`). */
export type PendingSurface = "app" | "tui" | "remote" | "cli" | "claude_code" | "manager";

/**
 * Who decided an item: rlx's `answered_device {surface, name, route, client}`. For the app,
 * `name` is the paired gate device's name (rlxd's per-device gate).
 */
export interface PendingDevice {
  surface: PendingSurface;
  name?: string;
  route?: "local" | "ssh";
  client?: string;
}

/**
 * Only a paired app device approves a send (decided 2026-11-30). rlxd refuses every other role's
 * answer to a gate item with `not_gate`; the app checks it again before it sends, failing closed:
 * an answer that names no device among the host's paired app devices (`paired`, rlxd's
 * `gate.devices`) never sends.
 */
export function isGateDevice(device: PendingDevice | undefined, paired: readonly string[]): boolean {
  return device?.surface === "app" && Boolean(device.name) && paired.includes(device.name ?? "");
}

/** What rlxd answers a client whose call didn't apply (rlx's pending API error codes). */
export type PendingRefusal =
  /** A gate item answered from a role other than `app`, or from an app device that isn't paired. */
  | "not_gate"
  /** Another answer committed first: the item shows who won and from which device. */
  | "already_answered"
  /** The item is closed: nothing to dismiss. */
  | "not_open"
  /**
   * `pending.carry`: another device claimed this send first (rlx #691, 6.3). Also an answer or a
   * Discard after the gate's claim under its rule: the send already went, and a Discard can't
   * recall it.
   */
  | "already_carried"
  /** `pending.carry` of an item that wasn't approved. */
  | "not_approved"
  /**
   * `pending.carry` more than 24 h after the approval (rlx #691 6.3, Decision 1 (c)): nothing is
   * claimed or sent. A person's stale approval comes back open (`reopened`); the person confirms
   * it again in the app, from a paired app device.
   */
  | "stale_approval"
  /**
   * `pending.carry {id, account}` of a person's approval when the send wouldn't go out on the
   * account the Approve named: the app can't name one now (`account_unknown`), or routing moved it
   * to another (`account_changed`, the manager agent's change, say). Nothing is claimed or sent:
   * the host reopens the item, and the person confirms it again, on the account its card names.
   * Under a rule, the app checks it before it claims. // align to rlx #691 6.3
   */
  | AccountRefusal
  /** An answer that doesn't fit the item: a choice that isn't one of its suggestions, or empty text. */
  | "bad_answer"
  | "not_found";

export type PendingCall = { ok: true; item: PendingItem } | { ok: false; error: PendingRefusal; item?: PendingItem };

/**
 * The rule that sent a draft without the person: Auto, after its hold, or a standing approval
 * (rlx #691 6.3, `pending.carry {id, auto: true, rule}`). The host records it (`delivery.rule`),
 * never an answer or a dismissal by the person.
 */
export type CarryRule = "auto" | "standing";

/**
 * What a claim says (`pending.carry {id, auto, rule, account}`): the rule it sends under, if any,
 * and the account it goes out on (null: the app can't name one). The host records the account
 * with the claim, and refuses a person's approval whose Approve named another. Without
 * `account`, the host doesn't check it (an older client). // align to rlx #691 6.3
 */
export interface CarryClaim {
  rule?: CarryRule;
  account?: SendAccountRef | null;
}

/** Why the host reopened an approval item (`pending.reopened`). */
export type ReopenReason = "stale_approval" | "not_sent" | AccountRefusal;

/**
 * Why a claimed send never went, as the claiming app reports it (`pending.carry {id, failed}`,
 * align to rlx #691 6.3's outcome report): the sink refused because this device wasn't confirmed
 * (an unpair or an update landed while the claim was in flight), or because the account it would
 * go out on couldn't be named, or wasn't the one its decision named, by then.
 */
export type CarryFailure = "not_confirmed" | AccountRefusal;

/** The host's record of a claimed send that never went: never "Sent". */
export const NOT_SENT_UNCONFIRMED = "Not sent: this device isn't confirmed";
export const NOT_SENT_ACCOUNT_UNKNOWN = "Not sent: the account is unknown";
export const NOT_SENT_ACCOUNT_CHANGED = "Not sent: the account changed since the approval";

/** The host's record of a send that never went, by why. */
export function notSentLine(failure: CarryFailure): string {
  if (failure === "account_unknown") return NOT_SENT_ACCOUNT_UNKNOWN;
  if (failure === "account_changed") return NOT_SENT_ACCOUNT_CHANGED;
  return NOT_SENT_UNCONFIRMED;
}

/**
 * The one quiet line on a send that didn't go out because of its account, until the person
 * confirms it again (the card's account line names the account it goes out on now). `pressed`:
 * the person pressed Send under a rule (Auto's hold), rather than approving it.
 */
export function accountRefusedLine(why: AccountRefusal, pressed = false): string {
  if (why === "account_unknown") return "Not sent: the account was unknown · confirm to send now";
  return `The account changed since you ${pressed ? "pressed Send" : "approved"} · confirm to send now`;
}

/** What the app says when a Discard comes after a rule's send: it can't recall it. */
export function alreadySentLine(rule: CarryRule | undefined): string {
  return `Already sent under ${rule === "standing" ? "your standing approval" : "Auto"}: a Discard can't recall it.`;
}

/**
 * A send claimed more than this long after its approval needs a fresh confirm (rlx #691 6.3,
 * Decision 1 (c)): a stale approval never fires unseen days later.
 */
export const STALE_APPROVAL_MS = 24 * 60 * 60_000;

/**
 * Whether an approval made at `approvedAt` is too old to send at `now`, by the host's clock.
 * Fails closed: no approval time, or a clock that reads earlier than the approval (skew), is
 * stale. Exactly 24 h is still fresh.
 */
export function isStaleApproval(approvedAt: number | undefined, now: number): boolean {
  return approvedAt === undefined || !Number.isFinite(approvedAt) || now < approvedAt || now - approvedAt > STALE_APPROVAL_MS;
}

/**
 * What an approval would send. A draft the app's gate holds has a `draftId` too; a write rlxd
 * denied while the app was away (app-absent policy (b)) has only this: the drafted content and
 * the tool call's arguments.
 */
export interface PendingDraft {
  connector: ConnectorId;
  /** The tool the agent called, when rlxd denied it. */
  tool?: string;
  destination: string;
  subject?: string;
  body: string;
  /** The tool call's exact arguments, as rlxd recorded them. */
  args?: Record<string, unknown>;
  /**
   * The account the run used, as rlxd recorded it ("slot-1"): a write rlx held goes out on it.
   * Absent for a draft the app holds, which goes out on the account Auto routes its connector to.
   */
  account?: string;
}

export interface PendingItem {
  id: string;
  /** Increases with every new item on the host; the unread marker compares against it. */
  seq: number;
  /** The source's own key (`draft:<id>`, `run:<id>:<seq>`): adding the same key twice adds one item. */
  key?: string;
  project?: string;
  /** Who asked: an agent label, a run, the send gate. */
  asker: string;
  kind: PendingKind;
  /** A short title for the thing it's about. */
  title: string;
  text: string;
  suggested: SuggestedAnswer[];
  /** What it decides, for the owner-only rule. */
  topic?: PendingTopic;
  /** Only the owner can decide: the asker marked it, or its topic is one of OWNER_ONLY_TOPICS. Never assumed. */
  ownerOnly: boolean;
  /**
   * When the host first listed it, on the host's own clock (the design's `created`). The host
   * stamps it: a source's own time is never taken, so a client's clock never ages an item
   * (rlx #691 6.3 (c): a draft under a rule is aged from this).
   */
  createdAt: number;
  /** After this, the manager may assume the first suggested answer (never for owner-only items). */
  assumeAfter?: number;
  status: PendingStatus;
  answer?: string;
  /** `elsewhere`: the person confirmed what happened at the source (a send the gate made under its rule). */
  answeredBy?: "person" | "manager-assumed" | "elsewhere";
  answeredAt?: number;
  /**
   * Who decided it, and from where. On an answer, rlxd's `answered_device`; on a dismissal, the
   * device of its `pending.dismissed` history row (the item itself names none).
   */
  answeredDevice?: PendingDevice;
  /** Who closed it unanswered (`dismissed_by`): the person, its asker withdrawing it, or its source. */
  dismissedBy?: "person" | "asker" | "source";
  /**
   * The device whose app claimed the send (`pending.carry`, rlx #691 6.3): it is sent once, by
   * that one device. `rule` is set when the gate sent it under Auto or a standing approval.
   */
  carriedBy?: { device: string; at: number; rule?: CarryRule; account?: SendAccountRef };
  /** The account the Approve named (its card's line), recorded with the answer. // align to rlxd pending events */
  answeredAccount?: SendAccountRef;
  /**
   * The gate decided it, not the person (`source_resolved {how: "gate_decided", origin:
   * "unknown"}`): a draft sent under its rule. Owner-only, so it stays open until the person
   * confirms it (`pending.confirm`).
   */
  sourceResolved?: { how: "gate_decided"; origin: "unknown"; at: number };
  /**
   * The host reopened it (`pending.reopened`): a claim found the person's approval more than
   * 24 h old (`stale_approval`), or the device that claimed the send reported it never went
   * (`not_sent`: its sink refused, as this device wasn't confirmed). `previous` is the approval
   * it cleared, if any. Either way it waits for the person's fresh confirm.
   */
  reopened?: { reason: ReopenReason; previous: { answeredAt?: number; answeredDevice?: PendingDevice; rule?: CarryRule; account?: SendAccountRef } };
  /**
   * Set by this app's core, never by the host: its gate's claim under `rule` came back
   * `stale_approval` (the draft waited more than 24 h), so it waits for the person's Send now.
   */
  staleRule?: CarryRule;
  /** What the answer did: where it was delivered ("Posted on the board for coder-api"). */
  delivery?: string;
  /** The owner kept the manager's assumed answer. */
  confirmed?: boolean;
  /** The owner changed an assumed answer: the manager redoes the work that depended on it. */
  changed?: boolean;
  /** The manager's assumed answer that a change replaced. */
  previousAnswer?: string;
  /** Free text the owner wrote on an approval: passed on, and it never sends. */
  note?: string;
  /** Where an answer goes: the run that asked. */
  runId?: string;
  /** The draft an approval item is about, when the app's gate holds it. */
  draftId?: string;
  /** What an approval would send (both kinds of approval carry it). */
  draft?: PendingDraft;
  /**
   * A pairing request (kind `approval`, topic `pairing`), from rlxd's `gate.pair.requested`: the
   * app device that asks, how rlxd would trust it and its pin, and whether it re-pairs after an
   * update. A paired app device answers it with `gate.pair_answer`; the device it is about never
   * sees it.
   */
  pairing?: PairingRequest;
}

/** What a pairing request is about (`gate.pair.requested`). */
export interface PairingRequest {
  requestId: string;
  device: string;
  trust: GateTrust;
  pin?: GatePin;
  /** `re_pair`: the device was paired before, and its binary changed. */
  rePair: boolean;
}

/** What a source hands the list; the list gives it an id, a seq and its status. */
export type NewPendingItem = Omit<
  PendingItem,
  | "id"
  | "seq"
  | "status"
  | "answer"
  | "answeredBy"
  | "answeredAt"
  | "answeredDevice"
  | "answeredAccount"
  | "dismissedBy"
  | "carriedBy"
  | "sourceResolved"
  | "reopened"
  | "staleRule"
  | "delivery"
  | "confirmed"
  | "changed"
  | "previousAnswer"
  | "note"
  | "ownerOnly"
> & {
  /** The asker marked it owner-only. */
  ownerOnly?: boolean;
};

/**
 * The owner-only rule, failing closed: an item is the owner's alone unless it is provably safe.
 * Merges to main, releases, spending, deleting and sending on the owner's behalf are theirs; so
 * is every approval (it sends), anything its asker marked owner-only, and anything whose topic
 * isn't on the safe allowlist (ASSUMABLE_TOPICS), a missing topic included.
 */
export function isOwnerOnly(item: Pick<PendingItem, "topic" | "kind"> & { ownerOnly?: boolean }): boolean {
  if (item.ownerOnly === true || item.kind === "approval") return true;
  return item.topic === undefined || !ASSUMABLE_TOPICS.includes(item.topic);
}

/**
 * An item as the core shows it: `ownerOnly` follows the rule whatever the host said, and an
 * owner-only item the host marked assumed is shown open again, never as the manager's answer.
 */
export function normalisePending(item: PendingItem): PendingItem {
  const ownerOnly = isOwnerOnly(item);
  if (ownerOnly && item.status === "assumed") {
    const { answer: _answer, answeredBy: _by, answeredAt: _at, delivery: _delivery, ...rest } = item;
    return { ...rest, ownerOnly, status: "open" };
  }
  return item.ownerOnly === ownerOnly ? item : { ...item, ownerOnly };
}

/**
 * The unread dot's state. `seen` is one per-user marker (the newest item seq seen anywhere),
 * shared across devices; `muted` and `enabled` (the off switch) are host settings.
 */
export interface PendingMarker {
  seen: number;
  muted: boolean;
  enabled: boolean;
}

export const DEFAULT_PENDING_MARKER: PendingMarker = { seen: 0, muted: false, enabled: true };

/** The dot: something open arrived since the section was last seen, unless muted or off. */
export function pendingUnread(items: PendingItem[], marker: PendingMarker): boolean {
  if (!marker.enabled || marker.muted) return false;
  return items.some((item) => item.status === "open" && item.seq > marker.seen);
}

/** The newest seq among `items`, for advancing the marker when the section is seen. */
export function newestSeq(items: PendingItem[]): number {
  return items.reduce((max, item) => Math.max(max, item.seq), 0);
}

/**
 * The manager may assume an answer only for an allowlisted, safe item (never owner-only): open,
 * past its time, with an answer to assume.
 */
export function canAssume(item: PendingItem, now: number): boolean {
  return item.status === "open" && !isOwnerOnly(item) && item.assumeAfter !== undefined && now >= item.assumeAfter && item.suggested.length > 0;
}

/**
 * Open items, oldest first: what waits longest comes first. An owner-only item is never "assumed": it waits here.
 * A draft the gate already sent under its rule isn't waiting on a decision: it is in sentItems().
 */
export function openItems(items: PendingItem[]): PendingItem[] {
  return items
    .filter((item) => (item.status === "open" && !item.sourceResolved) || (item.status === "assumed" && isOwnerOnly(item)))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Drafts the gate sent under Auto or a standing approval, open for the person to confirm: newest first. */
export function sentItems(items: PendingItem[]): PendingItem[] {
  return items.filter((item) => item.status === "open" && item.sourceResolved).sort((a, b) => (b.carriedBy?.at ?? 0) - (a.carriedBy?.at ?? 0));
}

/** What a rule's send says, the same on every device: "Sent by Auto", "Sent under your standing approval". */
export function sentByRule(rule: CarryRule | undefined): string {
  return rule === "standing" ? "Sent under your standing approval" : "Sent by Auto";
}

/**
 * A stale approval's one quiet line, or null when the item isn't waiting on a fresh confirm:
 * "Approved yesterday on Desk PC · confirm to send now" (the person's approval, reopened by the
 * host), or "Held over a day under Auto · confirm to send now" (the gate's claim came back stale).
 * `ago` words a time ("yesterday", "3 days ago").
 */
export function staleLine(item: PendingItem, ago: (then: number) => string): string | null {
  if (item.kind !== "approval" || item.status !== "open") return null;
  if (item.reopened?.reason === "stale_approval") {
    const { answeredAt, answeredDevice } = item.reopened.previous;
    const when = answeredAt !== undefined ? ` ${ago(answeredAt)}` : "";
    const where = answeredDevice ? ` ${decidedWhere(answeredDevice)}` : "";
    return `Approved${when}${where} · confirm to send now`;
  }
  // The device that claimed it reported its send never went (it wasn't confirmed then).
  if (item.reopened?.reason === "not_sent") return "Not sent: this device wasn't confirmed · confirm to send now";
  // Not sent on another account than the Approve named, nor on one rlx can't name.
  if (item.reopened?.reason === "account_unknown" || item.reopened?.reason === "account_changed") return accountRefusedLine(item.reopened.reason, item.reopened.previous.rule !== undefined);
  if (item.staleRule) return `Held over a day ${item.staleRule === "standing" ? "under your standing approval" : "under Auto"} · confirm to send now`;
  return null;
}

/**
 * A send that didn't go out because of its account, in one quiet line, until the person confirms
 * it again: the host reopened its approval (the claim's account wasn't the one the Approve named,
 * or none could be named), or its rule found that at the end of Auto's hold (`draft.notSent`).
 */
export function accountNote(item: PendingItem | undefined, draft?: { notSent?: AccountRefusal }): string | null {
  const reason = item?.kind === "approval" && item.status === "open" ? item.reopened?.reason : undefined;
  if (item && (reason === "account_unknown" || reason === "account_changed")) return accountRefusedLine(reason, item.reopened?.previous.rule !== undefined);
  return draft?.notSent ? accountRefusedLine(draft.notSent, true) : null;
}

/**
 * On the draft's own card (chat), the one quiet line when its rule can't send it any more (Auto's
 * hold, or a standing approval, found it over a day old): the person confirms it in Pending.
 */
export function heldOverADayLine(item: PendingItem | undefined): string | null {
  if (item?.kind !== "approval" || item.status !== "open" || !item.staleRule) return null;
  return `Held over a day ${item.staleRule === "standing" ? "under your standing approval" : "under Auto"}: confirm it in Pending on you to send it.`;
}

/** What the manager assumed and the owner hasn't confirmed or changed yet: never an owner-only item. */
export function assumedItems(items: PendingItem[]): PendingItem[] {
  return items.filter((item) => item.status === "assumed" && !isOwnerOnly(item)).sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0));
}

/** Answered and dismissed items, newest answer first. */
export function closedItems(items: PendingItem[]): PendingItem[] {
  return items.filter((item) => item.status === "answered" || item.status === "dismissed").sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0));
}

/**
 * The OS badge (the macOS Dock, the Windows taskbar): a dot while the unread dot is lit, else
 * nothing. Never a count, so it stays calm. The tray's dot is the rlx service's, not the app's.
 */
export type OsBadge = { kind: "dot" } | null;

export function osBadge(items: PendingItem[], marker: PendingMarker): OsBadge {
  return pendingUnread(items, marker) ? { kind: "dot" } : null;
}

/** Where a surface decided, in words: "on Desk PC", "in the terminal". */
export function decidedWhere(device: PendingDevice): string {
  switch (device.surface) {
    case "app":
      return device.name ? `on ${device.name}` : "in rlx.app";
    case "tui":
      return "in the terminal";
    case "cli":
      return "from the command line";
    case "remote":
      return device.name ? `on ${device.name}` : "from Remote";
    case "claude_code":
      return "in Claude Code";
    case "manager":
      return "by the manager";
  }
}

/**
 * A decided approval's one quiet line: the decision and where it was made ("Approved on Desk
 * PC", "Discarded in the terminal"), the same on every device. Null while it's open, and for a
 * close the person didn't make (the gate's own send under Auto: its delivery line says so).
 * `paired` is the host's paired app devices: only their Approve sends, so only theirs reads
 * "Approved". A send that was claimed (`carriedBy`) went out: it reads "Approved" whatever the
 * list says now, so a device unpaired since, or a list not read yet, never says "Not sent".
 */
export function decidedLine(item: PendingItem, paired: readonly string[]): string | null {
  if (item.kind !== "approval") return null;
  const device = item.answeredDevice;
  const where = device ? ` ${decidedWhere(device)}` : "";
  if (item.pairing) {
    // rlxd pairs on a paired app device's Approve (it answers every other surface not_gate); a
    // Deny or a dismissal from anywhere pairs nothing.
    if (item.status === "answered" && item.answer === PAIR_APPROVE) return `Paired${where}`;
    if ((item.status === "answered" && item.answer === PAIR_DENY) || (item.status === "dismissed" && item.dismissedBy === "person")) return `Denied${where}`;
    // Settled outside the list (`rlxd gate approve` / `deny`, expired, too many wrong codes): its delivery line says how.
    return item.status === "dismissed" ? (item.delivery ?? null) : null;
  }
  if (item.status === "answered" && item.answer === APPROVE_CHOICE) {
    // Never claims a send the gate refused: only a paired app device's Approve sends. The host's
    // claim says a paired device's Approve was carried out, whatever the pairing list says now.
    if (item.carriedBy || isGateDevice(device, paired)) return `Approved${where}`;
    return device?.surface === "app" && device.name ? `Not sent: ${device.name} isn't a paired device` : "Not sent: only rlx.app approves a send";
  }
  if (item.status === "answered" && item.answer === DISCARD_CHOICE) return `Discarded${where}`;
  if (item.status === "dismissed" && item.dismissedBy === "person") return `Discarded${where}`;
  return null;
}
