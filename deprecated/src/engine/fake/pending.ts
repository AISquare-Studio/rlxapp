/**
 * FakePending: the FakeEngine's "Pending on you" list, standing in for rlxd's `pending` table in
 * the rlx home and its `pending.*` API. It plays rlxd's parts: its sources add items (a run's
 * question here; the seed and the demo add the rest), an answer is delivered to its asker, and
 * the per-user last-seen marker is shared by every client. It also plays the manager, which
 * assumes safe items once they wait past `assumeAfter`, and a second device opening the section.
 */
import { SLACK } from "../../core/connectors.ts";
import {
  APPROVE_CHOICE,
  DISCARD_CHOICE,
  PAIR_APPROVE,
  PAIR_DENY,
  canAssume,
  isGateDevice,
  isOwnerOnly,
  isStaleApproval,
  newestSeq,
  notSentLine,
  sameAccount,
  sentByRule,
  type AccountRefusal,
  type CarryClaim,
  type CarryFailure,
  type NewPendingItem,
  type PendingAnswer,
  type PendingCall,
  type PendingDevice,
  type PendingDraft,
  type PendingItem,
  type SendAccountRef,
} from "../../core/pending.ts";
import type { PendingApi, Unsubscribe } from "../types.ts";

/** This preview's paired gate device: the app's own connection. Every name is a placeholder. */
export const THIS_DEVICE: PendingDevice = { surface: "app", name: "Work laptop", route: "local", client: "rlx.app" };
/** Another paired app device on the same host, which the demo and the tests play. */
export const OTHER_DEVICE: PendingDevice = { surface: "app", name: "Desk PC", route: "ssh", client: "rlx.app" };

/** The surfaces the demo decides from: another paired app device, or rlx's TUI in a terminal. */
export const ELSEWHERE = {
  device: OTHER_DEVICE,
  terminal: { surface: "tui", client: "rlx" },
} as const satisfies Record<string, PendingDevice>;

/**
 * What a source may say about a new item (`pending.add`). Everything else (status, answer, who
 * decided, a claim) is the list's to set. Every field of NewPendingItem is listed or excluded on
 * purpose: the check below fails to compile when one is added. `createdAt` isn't the source's to
 * say: the host stamps its own clock (rlx #691 6.3 (c): a client's clock never counts).
 */
const SOURCE_FIELDS = ["key", "project", "asker", "kind", "title", "text", "suggested", "topic", "assumeAfter", "runId", "draftId", "draft", "pairing"] as const;
type Unlisted = Exclude<keyof NewPendingItem, (typeof SOURCE_FIELDS)[number] | "ownerOnly" | "createdAt">;
const everyFieldDecided: [Unlisted] extends [never] ? true : never = true;
void everyFieldDecided;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The manager assumes a safe item after this long, unless the item says otherwise (brief: 24 h). */
export const DEFAULT_ASSUME_AFTER_MS = 24 * HOUR;

export interface FakePendingHooks {
  now: () => number;
  /** This app's connection: its paired gate device. Its answers and dismissals are recorded as this device's. */
  device: PendingDevice;
  /** The host's paired app devices (`rlxd gate devices`) now: this one among them once it is paired. */
  paired: () => readonly string[];
  /** Delivers an answer to the run that asked: rlxd resumes it with the reply. */
  resumeRun: (runId: string, reply: string) => Promise<void>;
  /** Writes the host's `pendingMuted` setting. */
  setMuted: (muted: boolean) => Promise<void>;
  /** rlxd's gate carries out a pairing request's decision: approved pairs the device; denied pairs nothing. */
  pairingDecided?: (item: PendingItem, approved: boolean) => void;
  /**
   * The account another device's card names for a send (the same host's accounts and routing):
   * its Approve names it, as this app's does. Null when it can't be named.
   */
  nameAccount?: (draft: PendingDraft) => SendAccountRef | null;
}

/** Where an answer went, as the list records it. */
function deliveryFor(item: PendingItem): string {
  switch (item.kind) {
    case "question":
      return item.runId ? "Sent to the run, which picked up again" : `Posted on the board for ${item.asker}`;
    case "blocked":
      return `Unblocked: ${item.asker} has your answer`;
    case "handover":
      return `Passed to the manager, who tells ${item.asker}`;
    case "dialog":
      return `Answered in ${item.asker}'s pane; the dialog closed`;
    case "approval":
      if (item.pairing) return `Paired: ${item.pairing.device}`;
      // The list records the decision; the app's send gate (its asker) carries it out.
      return item.draft ? `Approved: the app sends it to ${item.draft.destination}` : "Approved: the app sends it";
  }
}

export class FakePending implements PendingApi {
  private items: PendingItem[];
  private head: number;
  private marker = 0;
  private ids = 0;
  private demoNext = 0;
  private readonly listeners = new Set<() => void>();
  private readonly hooks: FakePendingHooks;

  constructor(hooks: FakePendingHooks, seed: PendingItem[] = []) {
    this.hooks = hooks;
    this.items = structuredClone(seed);
    this.head = newestSeq(this.items);
  }

  // ---- pending.* ---------------------------------------------------------------------------

  list(): Promise<PendingItem[]> {
    return Promise.resolve(structuredClone([...this.items].sort((a, b) => a.seq - b.seq)));
  }

  show(id: string): Promise<PendingItem | null> {
    const item = this.find(id);
    return Promise.resolve(item ? structuredClone(item) : null);
  }

  add(input: NewPendingItem): Promise<PendingItem> {
    const known = input.key ? this.items.find((i) => i.key === input.key) : undefined;
    if (known) return Promise.resolve(structuredClone(known));
    this.ids += 1;
    // Only what a source may say, field by field: never a status, an answer, who decided or a
    // claim, whatever the input carries. A forged item can't arrive decided.
    const said: Partial<NewPendingItem> = {};
    for (const field of SOURCE_FIELDS) {
      if (input[field] !== undefined) Object.assign(said, { [field]: structuredClone(input[field]) });
    }
    const item: PendingItem = {
      ...(said as Omit<NewPendingItem, "ownerOnly" | "createdAt">),
      // The host's own clock, whatever the source said: an item (a draft under a rule) is aged from it.
      createdAt: this.hooks.now(),
      id: `pnd-${this.ids}`,
      seq: ++this.head,
      // The list applies the owner-only rule itself, whatever the source said.
      ownerOnly: isOwnerOnly(input),
      status: "open",
    };
    this.items.push(item);
    this.changed();
    return Promise.resolve(structuredClone(item));
  }

  async answer(id: string, answer: PendingAnswer): Promise<PendingItem | null> {
    const result = await this.answerFrom(this.hooks.device, id, answer);
    return result.ok ? result.item : (result.item ?? null);
  }

  dismiss(id: string, reason?: string): Promise<PendingItem | null> {
    // The gate withdrawing a send it makes under its rule speaks for the gate role: an app that
    // lost it (unpaired, or updated since its pin) is refused, as rlxd would refuse it, and the
    // item stays as it was. The person's Discard (no reason) works from any surface: it never sends.
    const item = this.find(id);
    if (reason !== undefined && item?.kind === "approval" && !this.isPairedApp(this.hooks.device)) return Promise.resolve(structuredClone(item));
    const result = this.dismissFrom(this.hooks.device, id, reason);
    return Promise.resolve(result.ok ? result.item : (result.item ?? null));
  }

  carry(id: string, claim?: CarryClaim): Promise<PendingCall> {
    return Promise.resolve(this.carryFrom(this.hooks.device, id, claim));
  }

  carryFailed(id: string, failure: CarryFailure): Promise<PendingCall> {
    return Promise.resolve(this.carryFailedFrom(this.hooks.device, id, failure));
  }

  /**
   * The claiming device reports that its claimed send never went (`pending.carry {id, failed}`):
   * its sink refused. Only the device that holds the claim may say so, and only of a claim with
   * no send. It may do so even after losing the gate role (that's why its sink refused): a report
   * that nothing went sends nothing. The design's failed delivery reopens the item: the claim,
   * the rule's resolution and any answer are cleared (the answer kept as `previous`), the host
   * records "Not sent: this device isn't confirmed", and the item waits for a fresh confirm.
   */
  carryFailedFrom(device: PendingDevice, id: string, failure: CarryFailure): PendingCall {
    const item = this.find(id);
    if (!item) return { ok: false, error: "not_found" };
    if (!item.carriedBy) return { ok: false, error: "not_approved", item: structuredClone(item) };
    if (item.carriedBy.device !== device.name) return { ok: false, error: "already_carried", item: structuredClone(item) };
    const { answer: _a, answeredBy: _b, answeredAt, answeredDevice, answeredAccount, carriedBy, sourceResolved: _s, reopened: _r, ...rest } = item;
    const account = answeredAccount ?? carriedBy.account;
    const previous = {
      ...(answeredAt !== undefined ? { answeredAt } : {}),
      ...(answeredDevice ? { answeredDevice } : {}),
      ...(carriedBy.rule ? { rule: carriedBy.rule } : {}),
      ...(account ? { account } : {}),
    };
    const reason = failure === "not_confirmed" ? "not_sent" : failure;
    const reopened: PendingItem = { ...rest, status: "open", delivery: notSentLine(failure), reopened: { reason, previous } };
    this.replace(reopened);
    return { ok: true, item: structuredClone(reopened) };
  }

  confirm(id: string): Promise<PendingItem | null> {
    const item = this.find(id);
    if (!item) return Promise.resolve(null);
    // Only what happened at the source waits for a confirm here: a draft the gate sent under its rule.
    if (item.status !== "open" || !item.sourceResolved) return Promise.resolve(structuredClone(item));
    return Promise.resolve(this.patch(id, { status: "answered", answeredBy: "elsewhere", answeredAt: this.hooks.now(), confirmed: true }));
  }

  /**
   * A claim from any client (rlx #691 6.3), in rlxd's order: the caller (only a paired app
   * device claims: `not_gate`), an earlier claim (`already_carried`), what the item is
   * (`not_open`, `not_approved`), then its age by the host's clock (`stale_approval`), then the
   * account it names against the one the Approve named (`account_unknown`, `account_changed`).
   */
  carryFrom(device: PendingDevice, id: string, claim: CarryClaim = {}): PendingCall {
    const item = this.find(id);
    if (!item) return { ok: false, error: "not_found" };
    const auto = claim.rule ? { rule: claim.rule } : undefined;
    const refuse = (error: "not_gate" | "already_carried" | "not_open" | "not_approved" | "stale_approval" | AccountRefusal, at: PendingItem = item): PendingCall => ({
      ok: false,
      error,
      item: structuredClone(at),
    });
    if (!this.isPairedApp(device)) return refuse("not_gate");
    if (item.carriedBy) return refuse("already_carried");
    const now = this.hooks.now();
    const carriedBy = { device: device.name ?? "", at: now, ...(claim.account ? { account: claim.account } : {}) };

    if (auto) {
      // Only a draft the app's gate holds, still open, with no answer: the person's decisions
      // send only through their own approval. A Discard that landed first closed it.
      if (item.kind !== "approval" || !item.draftId) return refuse("not_approved");
      if (item.status !== "open" || item.sourceResolved) return refuse("not_open");
      // A draft under a rule is as old as its item, by the host's own stamp (never the app's
      // clock): a stale one stays open, as it was.
      if (isStaleApproval(item.createdAt, now)) return refuse("stale_approval");
      // The gate checked the account against the one named when Send was pressed: it never claims on none.
      if (claim.account === null) return refuse("account_unknown");
      const sent = this.patch(id, {
        sourceResolved: { how: "gate_decided", origin: "unknown", at: now },
        carriedBy: { ...carriedBy, rule: auto.rule },
        delivery: sentByRule(auto.rule),
      });
      return sent ? { ok: true, item: sent } : { ok: false, error: "not_found" };
    }

    const approved = item.kind === "approval" && item.status === "answered" && item.answer === APPROVE_CHOICE && this.isPairedApp(item.answeredDevice);
    if (!approved) return refuse("not_approved");
    if (isStaleApproval(item.answeredAt, now)) {
      // The person's approval went stale: the item comes back open in the same commit
      // (`pending.reopened {reason: "stale_approval"}`), its answer cleared and kept as `previous`.
      const { answer: _a, answeredBy: _b, answeredAt, answeredDevice, answeredAccount: _c, delivery: _d, ...rest } = item;
      const reopened: PendingItem = { ...rest, status: "open", reopened: { reason: "stale_approval", previous: { answeredAt, answeredDevice } } };
      this.replace(reopened);
      return refuse("stale_approval", reopened);
    }
    // The send goes out on the account the Approve named, or not at all. A write rlx held goes
    // out on its run's account; an Approve that named none (an older client) names that one.
    if (claim.account !== undefined) {
      const named = item.answeredAccount ?? (item.draft?.account ? { account: item.draft.account } : undefined);
      const why: AccountRefusal | null = claim.account === null ? "account_unknown" : !named || !sameAccount(named, claim.account) ? "account_changed" : null;
      if (why) {
        // Nothing is claimed: the item comes back open in the same commit, its answer kept as `previous`.
        const { answer: _a, answeredBy: _b, answeredAt, answeredDevice, answeredAccount, delivery: _d, ...rest } = item;
        const previous = { answeredAt, answeredDevice, ...(answeredAccount ? { account: answeredAccount } : {}) };
        const reopened: PendingItem = { ...rest, status: "open", delivery: notSentLine(why), reopened: { reason: why, previous } };
        this.replace(reopened);
        return refuse(why, reopened);
      }
    }
    const carried = this.patch(id, { carriedBy });
    return carried ? { ok: true, item: carried } : { ok: false, error: "not_found" };
  }

  /**
   * An answer from any client: this app (`answer`), or another surface the demo and the tests
   * play. rlxd's rules apply in its order: the caller first (only a paired
   * app device answers an approval: `not_gate`), then the status (the first answer wins:
   * `already_answered`), then the answer itself (`bad_answer`).
   */
  async answerFrom(device: PendingDevice, id: string, answer: PendingAnswer, answeredAt?: number): Promise<PendingCall> {
    const item = this.find(id);
    if (!item) return { ok: false, error: "not_found" };
    const refuse = (error: "not_gate" | "already_answered" | "already_carried" | "bad_answer"): PendingCall => ({ ok: false, error, item: structuredClone(item) });
    if (item.kind === "approval" && !this.isPairedApp(device)) return refuse("not_gate");
    // A device never vouches for itself: its own pairing request is never its to answer.
    if (item.pairing && item.pairing.device === device.name) return refuse("not_gate");
    // A draft the gate already sent under its rule is decided: it waits only for a confirm. An
    // Approve or a Discard now can't change that: the send already went.
    if (item.sourceResolved) return refuse("already_carried");
    if (item.status !== "open" && item.status !== "assumed") return refuse("already_answered");
    const text = answer.kind === "choice" ? answer.label : answer.text.trim();
    const applies = text !== "" && (answer.kind === "text" || item.suggested.some((s) => s.label === answer.label));
    if (!applies) return refuse("bad_answer");
    const at = answeredAt ?? this.hooks.now();
    const done = (patch: Partial<PendingItem>): PendingCall => {
      // A fresh decision replaces a stale one: the item no longer says it was reopened.
      const next = this.patch(id, patch.status ? { ...patch, reopened: undefined } : patch);
      return next ? { ok: true, item: next } : { ok: false, error: "not_found" };
    };

    if (item.status === "assumed") {
      // The same answer keeps the manager's assumption; another one changes it, and the
      // manager redoes the work that depended on it.
      if (text === item.answer) return done({ status: "answered", confirmed: true, answeredAt: at, answeredDevice: device, delivery: "Kept: the manager carries on" });
      return done({
        status: "answered",
        previousAnswer: item.answer,
        answer: text,
        answeredBy: "person",
        answeredAt: at,
        answeredDevice: device,
        changed: true,
        delivery: "The manager will redo the dependent work",
      });
    }

    if (item.kind === "approval") {
      // Only an explicit choice decides a send. Free text is a note for the asker; nothing sends.
      if (answer.kind === "text") return done({ note: text });
      if (item.pairing) {
        // rlxd's gate pairs on Approve; a Deny pairs nothing.
        if (text !== PAIR_APPROVE && text !== PAIR_DENY) return refuse("bad_answer");
        const approved = text === PAIR_APPROVE;
        const decided = done({
          status: "answered",
          answer: text,
          answeredBy: "person",
          answeredAt: at,
          answeredDevice: device,
          delivery: approved ? deliveryFor(item) : "Denied: nothing was paired",
        });
        if (decided.ok) this.hooks.pairingDecided?.(decided.item, approved);
        return decided;
      }
      if (text === DISCARD_CHOICE) {
        return done({ status: "answered", answer: text, answeredBy: "person", answeredAt: at, answeredDevice: device, delivery: "Discarded: nothing was sent" });
      }
      if (text !== APPROVE_CHOICE) return refuse("bad_answer");
    }
    // An Approve of a send records the account its card named (none: the claim can't match it).
    const account = item.kind === "approval" && answer.kind === "choice" ? answer.account : undefined;
    const answered = done({ status: "answered", answer: text, answeredBy: "person", answeredAt: at, answeredDevice: device, answeredAccount: account, delivery: deliveryFor(item) });
    if (item.runId) await this.hooks.resumeRun(item.runId, text).catch(() => {});
    return answered;
  }

  /**
   * A dismissal from any client. The person may dismiss from every surface, so an
   * approval's Discard works from the TUI, the CLI and Remote too: a dismissal never sends. With
   * a `reason`, the item's asker withdraws it and says why. The gate never withdraws a send this
   * way: under Auto or a standing approval it claims it (`carry` with its rule).
   */
  dismissFrom(device: PendingDevice, id: string, reason?: string): PendingCall {
    const item = this.find(id);
    if (!item) return { ok: false, error: "not_found" };
    // A claimed send went (or is going): a Discard can't recall it, and is never recorded as
    // "nothing was sent". The item stays as it was, for the person's confirm.
    if (item.carriedBy) return { ok: false, error: "already_carried", item: structuredClone(item) };
    if (item.status !== "open") return { ok: false, error: "not_open", item: structuredClone(item) };
    const at = this.hooks.now();
    const next = reason
      ? this.patch(id, { status: "dismissed", dismissedBy: "asker", answeredAt: at, delivery: reason })
      : this.patch(id, {
          status: "dismissed",
          dismissedBy: "person",
          answeredAt: at,
          answeredDevice: device,
          delivery: item.pairing ? "Denied: nothing was paired" : item.kind === "approval" ? "Discarded: nothing was sent" : `Dismissed: nothing went to ${item.asker}`,
        });
    // A pairing request dismissed by the person, from any surface, is denied: nothing pairs.
    if (next && item.pairing && !reason) this.hooks.pairingDecided?.(next, false);
    return next ? { ok: true, item: next } : { ok: false, error: "not_found" };
  }

  /**
   * rlxd's gate closes a pairing request it settled itself: at the host's CLI (`rlxd gate
   * approve` / `deny`), expired, failed on wrong codes, or moot (the app changed). The list says how.
   */
  closePairing(id: string, delivery: string): PendingItem | null {
    const item = this.find(id);
    if (!item?.pairing || item.status !== "open") return null;
    return this.patch(id, { status: "dismissed", dismissedBy: "source", answeredAt: this.hooks.now(), delivery });
  }

  /** The open pairing requests, oldest first. */
  openPairings(): PendingItem[] {
    return structuredClone(this.items.filter((i) => i.pairing && i.status === "open").sort((a, b) => a.createdAt - b.createdAt));
  }

  seen(seq?: number): Promise<number> {
    // Forward only, never past the newest item; an event only when the marker really moved.
    const next = seq === undefined ? this.marker : Math.max(this.marker, Math.min(seq, this.head));
    if (next !== this.marker) {
      this.marker = next;
      this.changed();
    }
    return Promise.resolve(this.marker);
  }

  mute(muted: boolean): Promise<void> {
    return this.hooks.setMuted(muted);
  }

  onChanged(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- rlxd's own sources --------------------------------------------------------------------

  /** A run asked the owner something (its `question` event): one item per question. */
  addRunQuestion(runId: string, seq: number, text: string, title: string, asker: string): void {
    void this.add({ key: `run:${runId}:${seq}`, kind: "question", asker, title, text, suggested: [], topic: "clarification", createdAt: this.hooks.now(), runId });
  }

  /**
   * A run stopped waiting without an answer from the list: answered in the run itself (a reply),
   * or cancelled (its questions are moot: dismissed, never "answered by the person").
   */
  closeRun(runId: string, reply?: string): void {
    const at = this.hooks.now();
    let touched = false;
    this.items = this.items.map((item) => {
      // An approval is decided only by an explicit Approve or Discard, never by a run's reply.
      if (item.runId !== runId || item.status !== "open" || item.kind === "approval") return item;
      touched = true;
      return reply
        ? { ...item, status: "answered", answer: reply, answeredBy: "person", answeredAt: at, delivery: "Answered in the run" }
        : { ...item, status: "dismissed", dismissedBy: "source", answeredAt: at, delivery: "The run was stopped" };
    });
    if (touched) this.changed();
  }

  // ---- the manager and the demo --------------------------------------------------------------

  /** The manager's pass: assumes the first suggested answer of every due item that isn't owner-only. */
  assumeDue(): number {
    const now = this.hooks.now();
    const due = this.items.filter((item) => canAssume(item, now));
    if (!due.length) return 0;
    const ids = new Set(due.map((item) => item.id));
    this.items = this.items.map((item) =>
      ids.has(item.id)
        ? { ...item, status: "assumed", answer: item.suggested[0]?.label, answeredBy: "manager-assumed", answeredAt: now, delivery: "The manager went ahead with this" }
        : item,
    );
    this.changed();
    return due.length;
  }

  /** Time passes for the list: every item is `ms` older, then the manager makes its pass. */
  advance(ms: number): void {
    const back = (t: number | undefined) => (t === undefined ? undefined : t - ms);
    this.items = this.items.map((item) => ({
      ...item,
      createdAt: item.createdAt - ms,
      assumeAfter: back(item.assumeAfter),
      answeredAt: back(item.answeredAt),
      ...(item.reopened ? { reopened: { ...item.reopened, previous: { ...item.reopened.previous, answeredAt: back(item.reopened.previous.answeredAt) } } } : {}),
    }));
    if (!this.assumeDue()) this.changed();
  }

  /** Another device opens the Pending section: the shared marker moves to the newest item. */
  openElsewhere(): void {
    void this.seen(this.head);
  }

  /**
   * Another surface decides the oldest open send approval (pairing requests are the gate's:
   * FakeGate.decide). A paired app device answers Approve or
   * Discard. Any other surface's Discard is a dismissal, since only the app answers a gate item;
   * its Approve gets `not_gate`, and nothing changes. Null when no approval is open.
   */
  async decideElsewhere(from: keyof typeof ELSEWHERE, decision: "approve" | "discard", agoMs = 0): Promise<PendingCall | null> {
    // The oldest send approval still waiting on a decision: never a pairing request, nor one the gate already sent under its rule.
    const item = this.items.filter((i) => i.kind === "approval" && !i.pairing && i.status === "open" && !i.sourceResolved).sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!item) return null;
    const device: PendingDevice = ELSEWHERE[from];
    // With `agoMs`, it was approved that long ago, while this app wasn't looking: its claim comes only now.
    if (decision === "approve") return this.approveFrom(device, item.id, this.hooks.now() - agoMs);
    return device.surface === "app" ? this.answerFrom(device, item.id, { kind: "choice", label: DISCARD_CHOICE }) : this.dismissFrom(device, item.id);
  }

  /**
   * Another surface approves a send, as a person does there: its card names the account (the
   * same host's accounts and routing), and its Approve names that one, as this app's does.
   */
  approveFrom(device: PendingDevice, id: string, answeredAt?: number): Promise<PendingCall> {
    const draft = this.find(id)?.draft;
    const account = draft ? (this.hooks.nameAccount?.(draft) ?? undefined) : undefined;
    return this.answerFrom(device, id, { kind: "choice", label: APPROVE_CHOICE, ...(account ? { account } : {}) }, answeredAt);
  }

  /** A new item arrives from one of rlx's sources, in turn. */
  addDemoItem(): Promise<PendingItem> {
    const make = DEMO_ITEMS[this.demoNext % DEMO_ITEMS.length] ?? DEMO_ITEMS[0];
    this.demoNext += 1;
    if (!make) throw new Error("no demo items");
    return this.add({ ...make(this.hooks.now()), key: `demo:${this.demoNext}` });
  }

  // ---- internals -----------------------------------------------------------------------------

  /** A paired app device: the gate role, holding one of the host's per-device credentials. */
  private isPairedApp(device: PendingDevice | undefined): boolean {
    return isGateDevice(device, this.hooks.paired());
  }

  private find(id: string): PendingItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  private replace(next: PendingItem): void {
    this.items = this.items.map((item) => (item.id === next.id ? next : item));
    this.changed();
  }

  private patch(id: string, patch: Partial<PendingItem>): PendingItem | null {
    let next: PendingItem | null = null;
    this.items = this.items.map((item) => {
      if (item.id !== id) return item;
      const merged: PendingItem = { ...item, ...patch };
      // A field the patch clears is gone, as it is from the host's item: not kept as undefined.
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete merged[key as keyof PendingItem];
      next = merged;
      return next;
    });
    this.changed();
    return next ? structuredClone(next) : null;
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

/** What the demo's "a new item arrives" adds, in turn: each of rlx's sources. Every name is a placeholder. */
const DEMO_ITEMS: ((now: number) => NewPendingItem)[] = [
  (now) => ({
    kind: "question",
    project: "rlx-app",
    asker: "coder-api",
    title: "List pagination",
    text: "Cursor or page-number pagination for the new list endpoint?",
    suggested: [
      { label: "Cursor", description: "Stable while items are added" },
      { label: "Page numbers", description: "Simpler links" },
    ],
    topic: "clarification",
    createdAt: now,
    assumeAfter: now + DEFAULT_ASSUME_AFTER_MS,
  }),
  (now) => ({
    kind: "question",
    project: "rlx-app",
    asker: "manager",
    title: "Release 0.4.2",
    text: "Everything planned for 0.4.2 is merged. Tag and publish the release?",
    suggested: [{ label: "Publish" }, { label: "Not yet" }],
    topic: "release",
    createdAt: now,
    assumeAfter: now + DEFAULT_ASSUME_AFTER_MS,
  }),
  (now) => ({
    kind: "dialog",
    project: "rlx-app",
    asker: "coder-ui",
    title: "Question in coder-ui's pane",
    text: "Use the existing icon set for the new screen, or draw new icons?",
    suggested: [{ label: "Existing icons" }, { label: "New icons" }],
    topic: "preference",
    createdAt: now,
    assumeAfter: now + DEFAULT_ASSUME_AFTER_MS,
  }),
  (now) => ({
    kind: "blocked",
    project: "billing",
    asker: "coder-billing",
    title: "Invoice numbers",
    text: "Restart invoice numbers every year, or keep counting?",
    suggested: [{ label: "Keep counting" }, { label: "Restart yearly" }],
    topic: "clarification",
    createdAt: now,
    assumeAfter: now + DEFAULT_ASSUME_AFTER_MS,
  }),
];

/** The denied write's message: long enough that the card folds it, so "Show all" matters. */
const LAUNCH_POST = [
  "Reminder: the launch checklist review is at 15:00 today.",
  "Please bring your open items. Pricing copy, the press kit and the support macros are still unowned.",
  "If you can't make it, reply in this thread with your status and one blocker, and I'll fold it into the notes.",
  "The review decides whether we ship on Thursday or slip to next week.",
].join("\n");

/**
 * The seed: every source and every status, owner-only items among them (one waits past its
 * assume time, and stays open). Every name is a placeholder.
 */
export function seedPending(now: number): PendingItem[] {
  const items: Omit<PendingItem, "seq">[] = [
    {
      id: "pnd-seed-board",
      kind: "question",
      project: "rlx-app",
      asker: "coder-api",
      title: "Scheduler date library",
      text: "Which date library should the scheduler use?",
      suggested: [
        { label: "date-fns", description: "Small, and the web app already uses it" },
        { label: "Temporal polyfill", description: "The coming standard; adds about 40 kB" },
      ],
      topic: "clarification",
      ownerOnly: false,
      createdAt: now - 2 * HOUR,
      assumeAfter: now + 22 * HOUR,
      status: "open",
    },
    {
      id: "pnd-seed-merge",
      kind: "question",
      project: "rlx-app",
      asker: "manager",
      title: "Merge to main",
      text: "PR 41 (the billing export) passed review and CI. Merge it into main?",
      suggested: [{ label: "Merge" }, { label: "Wait" }],
      topic: "merge-to-main",
      ownerOnly: true,
      createdAt: now - 30 * HOUR,
      // Past its assume time, and still open: only the owner merges to main.
      assumeAfter: now - 6 * HOUR,
      status: "open",
    },
    {
      id: "pnd-seed-blocked",
      kind: "blocked",
      project: "billing",
      asker: "coder-billing",
      title: "Billing export is blocked",
      text: "Customers in the EU open the CSV in a spreadsheet. Comma or semicolon as the separator?",
      suggested: [
        { label: "Semicolon", description: "What spreadsheets expect in most EU locales" },
        { label: "Comma", description: "The CSV default" },
      ],
      topic: "clarification",
      ownerOnly: false,
      createdAt: now - 5 * HOUR,
      assumeAfter: now + 19 * HOUR,
      status: "open",
    },
    {
      id: "pnd-seed-permission",
      kind: "dialog",
      project: "rlx-app",
      asker: "tester",
      title: "Permission prompt in tester's pane",
      text: "tester wants to run: rm -rf build/ e2e/.cache",
      suggested: [{ label: "Allow once" }, { label: "Deny" }],
      topic: "deleting",
      ownerOnly: true,
      createdAt: now - 40 * MINUTE,
      status: "open",
    },
    {
      id: "pnd-seed-absent-write",
      kind: "approval",
      asker: "Slack agent",
      title: "Post in #launch",
      text: "The Slack agent wanted to post while the app was closed, so rlx held it for you.",
      suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }],
      topic: "sending",
      ownerOnly: true,
      createdAt: now - 3 * HOUR,
      status: "open",
      draft: {
        connector: SLACK,
        tool: "mcp__claude_ai_Slack__slack_send_message",
        destination: "#launch",
        body: LAUNCH_POST,
        args: { channel_id: "C0LAUNCH", message: LAUNCH_POST },
        // The Slack agent's run used slot 1, where Slack is connected: the post goes out on it.
        account: "slot-1",
      },
    },
    {
      id: "pnd-seed-handover",
      kind: "handover",
      project: "rlx-app",
      asker: "coder-ui",
      title: "Handover failed",
      text: "coder-ui hit its usage limit, and the handover failed: no other account has the Figma connector. What should it do?",
      suggested: [
        { label: "Wait for the reset", description: "About 2 hours" },
        { label: "Hand over without Figma" },
      ],
      topic: "clarification",
      ownerOnly: false,
      createdAt: now - 8 * HOUR,
      assumeAfter: now + 16 * HOUR,
      status: "answered",
      answer: "Wait for the reset",
      answeredBy: "person",
      answeredAt: now - 7 * HOUR,
      delivery: "Passed to the manager, who tells coder-ui",
    },
    {
      id: "pnd-seed-assumed",
      kind: "dialog",
      project: "rlx-app",
      asker: "reviewer",
      title: "Question in reviewer's pane",
      text: "Squash the 6 commits into one, or keep them?",
      suggested: [{ label: "Squash" }, { label: "Keep them" }],
      topic: "preference",
      ownerOnly: false,
      createdAt: now - 28 * HOUR,
      assumeAfter: now - 4 * HOUR,
      status: "assumed",
      answer: "Squash",
      answeredBy: "manager-assumed",
      answeredAt: now - 4 * HOUR,
      delivery: "The manager went ahead with this",
    },
    {
      id: "pnd-seed-dismissed",
      kind: "blocked",
      project: "docs",
      asker: "coder-docs",
      title: "Docs site URLs",
      text: "Should the docs site keep the old URL scheme?",
      suggested: [{ label: "Keep it" }, { label: "Switch" }],
      topic: "preference",
      ownerOnly: false,
      createdAt: now - 26 * HOUR,
      assumeAfter: now - 2 * HOUR,
      status: "dismissed",
      dismissedBy: "person",
      answeredAt: now - 20 * HOUR,
      delivery: "Dismissed: nothing went to coder-docs",
    },
  ];
  return items.map((item, i) => ({ ...item, seq: i + 1 }));
}
