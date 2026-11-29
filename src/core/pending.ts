/**
 * "Pending on you" (owner brief, pending-on-you.md; task #30): one durable list of what waits on
 * the owner, wherever it came from. The list lives with the host's rlx (rlxd's `pending.*`,
 * mirrored by `Engine.pending`); the core follows it into its snapshot, and its send gate adds
 * the drafts it holds. Every surface (the app, the TUI, the Claude Code panel) reads the same list.
 *
 * This module is the model and its rules, shared by the core and the fake engine: the owner-only
 * rule (never assumed), the unread dot's marker, and the OS badge (a dot, never a count).
 */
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
  /** A send waits on the owner's approval: a draft the app's gate holds, or a write rlxd denied while the app was away. */
  | "approval";

export type PendingStatus = "open" | "answered" | "assumed" | "dismissed";

/** An answer: one of the item's suggested answers, or free text (always available). */
export type PendingAnswer = { kind: "choice"; label: string } | { kind: "text"; text: string };

/** An approval item's two decisions. Only these choices act on the send; free text never does. */
export const APPROVE_CHOICE = "Approve and send";
export const DISCARD_CHOICE = "Discard";

/**
 * What an item decides. The first five are the owner's alone (owner decision, 2026-11-25): the
 * manager never assumes them, however long they wait. The rest are safe and reversible.
 */
export type PendingTopic = "merge-to-main" | "release" | "spending" | "deleting" | "sending" | "preference" | "clarification";

export const OWNER_ONLY_TOPICS: readonly PendingTopic[] = ["merge-to-main", "release", "spending", "deleting", "sending"];

/** The only topics the manager may ever assume: safe and reversible. Everything else waits for the owner. */
export const ASSUMABLE_TOPICS: readonly PendingTopic[] = ["preference", "clarification"];

export interface SuggestedAnswer {
  label: string;
  description?: string;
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
  createdAt: number;
  /** After this, the manager may assume the first suggested answer (never for owner-only items). */
  assumeAfter?: number;
  status: PendingStatus;
  answer?: string;
  answeredBy?: "person" | "manager-assumed";
  answeredAt?: number;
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
}

/** What a source hands the list; the list gives it an id, a seq and its status. */
export type NewPendingItem = Omit<
  PendingItem,
  "id" | "seq" | "status" | "answer" | "answeredBy" | "answeredAt" | "delivery" | "confirmed" | "changed" | "previousAnswer" | "note" | "ownerOnly"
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

/** Open items, oldest first: what waits longest comes first. An owner-only item is never "assumed": it waits here. */
export function openItems(items: PendingItem[]): PendingItem[] {
  return items.filter((item) => item.status === "open" || (item.status === "assumed" && isOwnerOnly(item))).sort((a, b) => a.createdAt - b.createdAt);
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
