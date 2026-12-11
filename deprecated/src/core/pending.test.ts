import { describe, expect, it, vi } from "vitest";
import { FakeEngine } from "../engine/fake/FakeEngine.ts";
import { ELSEWHERE, FakePending, OTHER_DEVICE, THIS_DEVICE, seedPending } from "../engine/fake/pending.ts";
import {
  APPROVE_CHOICE,
  DEFAULT_PENDING_MARKER,
  DISCARD_CHOICE,
  OWNER_ONLY_TOPICS,
  ASSUMABLE_TOPICS,
  assumedItems,
  canAssume,
  closedItems,
  decidedLine,
  STALE_APPROVAL_MS,
  isGateDevice,
  isOwnerOnly,
  isStaleApproval,
  newestSeq,
  normalisePending,
  openItems,
  osBadge,
  pendingUnread,
  sentItems,
  staleLine,
  type NewPendingItem,
  type PendingDevice,
  type PendingItem,
  type PendingTopic,
} from "./pending.ts";

function item(patch: Partial<PendingItem> = {}): PendingItem {
  return {
    id: "p1",
    seq: 1,
    asker: "coder",
    kind: "question",
    title: "Pick a library",
    text: "Which date library?",
    suggested: [{ label: "date-fns" }, { label: "Temporal" }],
    ownerOnly: false,
    createdAt: 0,
    assumeAfter: 1_000,
    status: "open",
    ...patch,
  };
}

function fresh(patch: Partial<NewPendingItem> = {}): NewPendingItem {
  return {
    asker: "coder",
    kind: "question",
    title: "Theme",
    text: "Dark or light?",
    suggested: [{ label: "Dark" }, { label: "Light" }],
    topic: "preference",
    createdAt: 0,
    assumeAfter: 1_000,
    ...patch,
  };
}

/** A safe, assumable item unless the patch says otherwise. */
function safe(patch: Partial<PendingItem> = {}): PendingItem {
  return item({ topic: "clarification", ...patch });
}

/** A FakePending on a clock the test moves, with its deliveries recorded. */
function store(seed: PendingItem[] = []) {
  let clock = 0;
  const resumed: [string, string][] = [];
  const muted: boolean[] = [];
  const pending = new FakePending(
    {
      now: () => clock,
      device: THIS_DEVICE,
      paired: () => [THIS_DEVICE.name ?? "", OTHER_DEVICE.name ?? ""],
      resumeRun: async (run, reply) => {
        resumed.push([run, reply]);
      },
      setMuted: async (value) => {
        muted.push(value);
      },
    },
    seed,
  );
  return { pending, resumed, muted, tick: (ms: number) => (clock += ms), at: () => clock };
}

describe("the owner-only rule", () => {
  const SAFE: PendingTopic[] = ["preference", "clarification"];

  it.each(OWNER_ONLY_TOPICS.map((topic) => [topic]))("never assumes a %s item, however long it waits", (topic) => {
    // The topic alone makes it owner-only, even if a source forgot to say so.
    const waiting = item({ topic, ownerOnly: false, assumeAfter: 1_000 });
    expect(isOwnerOnly(waiting)).toBe(true);
    expect(canAssume(waiting, 1_000)).toBe(false);
    expect(canAssume(waiting, 365 * 24 * 3_600_000)).toBe(false);
  });

  it("covers merges to main, releases, spending, deleting, sending on the owner's behalf and pairing a device", () => {
    expect([...OWNER_ONLY_TOPICS].sort()).toEqual(["deleting", "merge-to-main", "pairing", "release", "sending", "spending"]);
  });

  it("never assumes what the asker marked owner-only, whatever its topic", () => {
    for (const topic of [...SAFE, undefined]) {
      const marked = item({ topic, ownerOnly: true });
      expect(isOwnerOnly(marked)).toBe(true);
      expect(canAssume(marked, 5_000)).toBe(false);
    }
  });

  it("fails closed: only allowlisted topics are assumable, so an item with no topic waits for the owner", () => {
    expect([...ASSUMABLE_TOPICS].sort()).toEqual(["clarification", "preference"]);
    const untopical = item({ topic: undefined, ownerOnly: false });
    expect(isOwnerOnly(untopical)).toBe(true);
    expect(canAssume(untopical, 365 * 24 * 3_600_000)).toBe(false);
  });

  it("treats every approval as owner-only: it sends, whatever its topic or flag says", () => {
    for (const topic of [...SAFE, undefined]) {
      const approval = item({ kind: "approval", topic, ownerOnly: false, suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
      expect(isOwnerOnly(approval)).toBe(true);
      expect(canAssume(approval, 5_000)).toBe(false);
    }
  });

  it("assumes safe items only when open, past their time, with an answer to assume", () => {
    for (const topic of SAFE) {
      expect(canAssume(item({ topic }), 999)).toBe(false);
      expect(canAssume(item({ topic }), 1_000)).toBe(true);
    }
    expect(canAssume(safe({ status: "answered" }), 5_000)).toBe(false);
    expect(canAssume(safe({ status: "assumed" }), 5_000)).toBe(false);
    expect(canAssume(safe({ assumeAfter: undefined }), 5_000)).toBe(false);
    expect(canAssume(safe({ suggested: [] }), 5_000)).toBe(false);
  });

  it("normalises what the host says: ownerOnly follows the rule, and an owner-only item marked assumed is open again", () => {
    expect(normalisePending(item({ kind: "approval", ownerOnly: false })).ownerOnly).toBe(true);
    expect(normalisePending(item({ topic: undefined, ownerOnly: false })).ownerOnly).toBe(true);
    expect(normalisePending(safe({ ownerOnly: true })).ownerOnly).toBe(true);
    const wronglyAssumed = item({ topic: "merge-to-main", status: "assumed", answer: "date-fns", answeredBy: "manager-assumed", answeredAt: 5 });
    const shown = normalisePending(wronglyAssumed);
    expect(shown).toMatchObject({ status: "open", ownerOnly: true });
    expect(shown.answer).toBeUndefined();
    expect(shown.answeredBy).toBeUndefined();
    // Even un-normalised, the sections keep it out of Assumed and in Open.
    expect(assumedItems([wronglyAssumed])).toEqual([]);
    expect(openItems([wronglyAssumed])).toEqual([wronglyAssumed]);
  });

  it("is applied by the list itself: an item added with an owner-only topic, no topic, or as an approval is owner-only", async () => {
    const { pending } = store();
    for (const topic of OWNER_ONLY_TOPICS) {
      expect((await pending.add(fresh({ topic, key: topic }))).ownerOnly).toBe(true);
    }
    expect((await pending.add(fresh({ topic: "preference", key: "pref" }))).ownerOnly).toBe(false);
    expect((await pending.add(fresh({ topic: "preference", key: "marked", ownerOnly: true }))).ownerOnly).toBe(true);
    expect((await pending.add(fresh({ topic: undefined, key: "none" }))).ownerOnly).toBe(true);
    expect((await pending.add(fresh({ topic: "preference", key: "approval", kind: "approval" }))).ownerOnly).toBe(true);
  });

  it("keeps every owner-only item open through the manager's pass, while safe ones are assumed", async () => {
    const { pending, tick } = store();
    for (const topic of [...OWNER_ONLY_TOPICS, "preference"] as const) await pending.add(fresh({ topic, key: topic }));
    await pending.add(fresh({ topic: "clarification", key: "asker-marked", ownerOnly: true }));
    tick(10_000);
    expect(pending.assumeDue()).toBe(1);
    const items = await pending.list();
    expect(items.filter((i) => i.status === "assumed").map((i) => i.topic)).toEqual(["preference"]);
    expect(items.filter((i) => i.status === "open")).toHaveLength(OWNER_ONLY_TOPICS.length + 1);
  });
});

describe("the unread dot's marker", () => {
  it("lights for an open item newer than the marker, unless muted or switched off", () => {
    const items = [item({ seq: 3 }), item({ id: "p2", seq: 5, status: "answered" })];
    expect(newestSeq(items)).toBe(5);
    expect(pendingUnread(items, { ...DEFAULT_PENDING_MARKER, seen: 2 })).toBe(true);
    expect(pendingUnread(items, { ...DEFAULT_PENDING_MARKER, seen: 3 })).toBe(false);
    expect(pendingUnread(items, { seen: 0, muted: true, enabled: true })).toBe(false);
    expect(pendingUnread(items, { seen: 0, muted: false, enabled: false })).toBe(false);
    // Answering nothing keeps it cleared; only a newer item brings it back.
    expect(pendingUnread([...items, item({ id: "p3", seq: 6 })], { ...DEFAULT_PENDING_MARKER, seen: 5 })).toBe(true);
  });

  it("moves the shared marker forward only, never past the newest item", async () => {
    const { pending } = store();
    await pending.add(fresh({ key: "a" }));
    await pending.add(fresh({ key: "b" }));
    expect(await pending.seen()).toBe(0);
    expect(await pending.seen(1)).toBe(1);
    expect(await pending.seen(0)).toBe(1);
    expect(await pending.seen(99)).toBe(2);
    // No event when the marker doesn't move (already at the newest item, or reading it).
    const changed = vi.fn<() => void>();
    pending.onChanged(changed);
    await pending.seen(99);
    await pending.seen(1);
    await pending.seen();
    expect(changed).not.toHaveBeenCalled();
  });

  it("clears when another device opens the section, and comes back with the next item", async () => {
    const { pending } = store();
    const unread = async () => pendingUnread(await pending.list(), { ...DEFAULT_PENDING_MARKER, seen: await pending.seen() });
    await pending.add(fresh({ key: "a" }));
    expect(await unread()).toBe(true);
    pending.openElsewhere();
    expect(await unread()).toBe(false);
    await pending.add(fresh({ key: "b" }));
    expect(await unread()).toBe(true);
  });

  it("stores the mute as a host setting", async () => {
    const { pending, muted } = store();
    await pending.mute(true);
    await pending.mute(false);
    expect(muted).toEqual([true, false]);
    const engine = new FakeEngine({ seed: false });
    await engine.pending.mute(true);
    await expect(engine.hostSettings()).resolves.toMatchObject({ pendingMuted: true, pendingOn: true });
  });

  it("puts a dot on the OS badge, never a count", () => {
    const items = [item({ seq: 1 }), item({ id: "p2", seq: 2 }), item({ id: "p3", seq: 3 })];
    expect(osBadge(items, DEFAULT_PENDING_MARKER)).toEqual({ kind: "dot" });
    expect(JSON.stringify(osBadge(items, DEFAULT_PENDING_MARKER))).not.toMatch(/\d/);
    expect(osBadge(items, { ...DEFAULT_PENDING_MARKER, seen: 3 })).toBeNull();
    expect(osBadge(items, { ...DEFAULT_PENDING_MARKER, muted: true })).toBeNull();
    expect(osBadge(items, { ...DEFAULT_PENDING_MARKER, enabled: false })).toBeNull();
  });
});

describe("the list (FakePending, rlxd's pending.*)", () => {
  it("adds once per source key, with an id and a seq the list mints", async () => {
    const { pending } = store();
    const changed = vi.fn<() => void>();
    pending.onChanged(changed);
    const a = await pending.add(fresh({ key: "draft:d1" }));
    const again = await pending.add(fresh({ key: "draft:d1", text: "changed" }));
    const b = await pending.add(fresh({ key: "draft:d2" }));
    expect(again).toEqual(a);
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.status).toBe("open");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(await pending.show(a.id)).toEqual(a);
    expect(await pending.show("nope")).toBeNull();
  });

  it("delivers an answer to its asker, by suggested answer or free text", async () => {
    const { pending, resumed } = store(seedPending(0));
    const board = await pending.answer("pnd-seed-board", { kind: "choice", label: "date-fns" });
    expect(board).toMatchObject({ status: "answered", answer: "date-fns", answeredBy: "person", delivery: "Posted on the board for coder-api" });
    const blocked = await pending.answer("pnd-seed-blocked", { kind: "text", text: "  Semicolon, with a header row " });
    expect(blocked).toMatchObject({ status: "answered", answer: "Semicolon, with a header row", delivery: "Unblocked: coder-billing has your answer" });
    const dialog = await pending.answer("pnd-seed-permission", { kind: "choice", label: "Deny" });
    expect(dialog?.delivery).toBe("Answered in tester's pane; the dialog closed");
    // A run's question resumes the run with the reply.
    pending.addRunQuestion("run-1", 3, "Accept clause 7?", "Triage", "Your task");
    const question = (await pending.list()).find((i) => i.runId === "run-1")!;
    await pending.answer(question.id, { kind: "text", text: "Ask for 30 days" });
    expect(resumed).toEqual([["run-1", "Ask for 30 days"]]);
  });

  it("ignores empty text, choices that aren't suggested, and items already closed", async () => {
    const { pending } = store(seedPending(0));
    for (const answer of [{ kind: "text", text: "   " }, { kind: "choice", label: "Neither" }] as const) {
      expect((await pending.answer("pnd-seed-board", answer))?.status).toBe("open");
    }
    expect((await pending.answer("pnd-seed-handover", { kind: "text", text: "Again" }))?.answer).toBe("Wait for the reset");
    expect(await pending.answer("nope", { kind: "text", text: "x" })).toBeNull();
  });

  it("decides an approval only by an explicit choice: free text is a note and never sends", async () => {
    const { pending } = store(seedPending(0));
    for (const text of ["wait, not yet", APPROVE_CHOICE]) {
      expect(await pending.answer("pnd-seed-absent-write", { kind: "text", text })).toMatchObject({ status: "open", note: text });
    }
    expect(await pending.answer("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE })).toMatchObject({
      status: "answered",
      answer: APPROVE_CHOICE,
      delivery: "Approved: the app sends it to #launch",
    });
    const discard = await pending.add({ ...fresh({ key: "w2", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    expect(await pending.answer(discard.id, { kind: "choice", label: DISCARD_CHOICE })).toMatchObject({ status: "answered", delivery: "Discarded: nothing was sent" });
  });

  it("carries a denied write's drafted content and arguments", async () => {
    const { pending } = store(seedPending(0));
    const write = await pending.show("pnd-seed-absent-write");
    expect(write).toMatchObject({ kind: "approval", ownerOnly: true, topic: "sending" });
    expect(write?.draft).toMatchObject({ destination: "#launch", tool: "mcp__claude_ai_Slack__slack_send_message", args: { channel_id: "C0LAUNCH" } });
    expect(write?.draftId).toBeUndefined();
  });

  it("confirms an assumed answer with the same answer, and changes it with another", async () => {
    const { pending } = store(seedPending(0));
    expect(await pending.answer("pnd-seed-assumed", { kind: "choice", label: "Squash" })).toMatchObject({
      status: "answered",
      answer: "Squash",
      answeredBy: "manager-assumed",
      confirmed: true,
    });
    const { pending: other } = store(seedPending(0));
    expect(await other.answer("pnd-seed-assumed", { kind: "choice", label: "Keep them" })).toMatchObject({
      status: "answered",
      answer: "Keep them",
      previousAnswer: "Squash",
      answeredBy: "person",
      changed: true,
      delivery: "The manager will redo the dependent work",
    });
  });

  it("dismisses a cancelled run's questions, and closes one answered in the run itself", async () => {
    const { pending } = store();
    pending.addRunQuestion("run-1", 2, "Which tone?", "Draft", "Your task");
    pending.addRunQuestion("run-2", 2, "Which day?", "Plan", "Your task");
    pending.closeRun("run-1");
    pending.closeRun("run-2", "Tuesday");
    const [one, two] = await pending.list();
    expect(one).toMatchObject({ status: "dismissed", delivery: "The run was stopped" });
    expect(one?.answeredBy).toBeUndefined();
    expect(two).toMatchObject({ status: "answered", answer: "Tuesday", answeredBy: "person" });
  });

  it("ages every item when time passes, and the manager assumes what became due", async () => {
    const { pending } = store(seedPending(0));
    pending.advance(24 * 3_600_000);
    const items = await pending.list();
    const byId = (id: string) => items.find((i) => i.id === id);
    expect(byId("pnd-seed-board")).toMatchObject({ status: "assumed", answer: "date-fns", answeredBy: "manager-assumed" });
    expect(byId("pnd-seed-blocked")?.status).toBe("assumed");
    // Owner-only items wait, past due or not.
    for (const id of ["pnd-seed-merge", "pnd-seed-permission", "pnd-seed-absent-write"]) expect(byId(id)?.status).toBe("open");
    expect(byId("pnd-seed-board")?.createdAt).toBe(-26 * 3_600_000);
  });

  it("seeds every source and every status, owner-only items among them, with no real names or emails", () => {
    const seed = seedPending(0);
    expect(new Set(seed.map((i) => i.kind))).toEqual(new Set(["question", "blocked", "handover", "dialog", "approval"]));
    expect(new Set(seed.map((i) => i.status))).toEqual(new Set(["open", "answered", "assumed", "dismissed"]));
    expect(seed.filter((i) => i.ownerOnly).length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(seed)).not.toMatch(/@/);
    expect(openItems(seed).length + assumedItems(seed).length + closedItems(seed).length).toBe(seed.length);
  });
});

describe("who decides a send (rlx #691 6.3)", () => {
  const TUI: PendingDevice = { surface: "tui", client: "rlx" };
  const CLI: PendingDevice = { surface: "cli", client: "rlx" };
  const REMOTE: PendingDevice = { surface: "remote", name: "Phone" };
  const approve = { kind: "choice", label: APPROVE_CHOICE } as const;
  const discard = { kind: "choice", label: DISCARD_CHOICE } as const;

  it("takes an approval's answer only from a paired app device: every other surface gets not_gate", async () => {
    const { pending } = store(seedPending(0));
    for (const device of [TUI, CLI, REMOTE, { surface: "app", name: "Unpaired laptop" } as const, { surface: "app" } as const]) {
      for (const answer of [approve, discard]) {
        expect(await pending.answerFrom(device, "pnd-seed-absent-write", answer)).toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
      }
    }
    expect((await pending.show("pnd-seed-absent-write"))?.status).toBe("open");
    expect(await pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", approve)).toMatchObject({
      ok: true,
      item: { status: "answered", answer: APPROVE_CHOICE, answeredDevice: OTHER_DEVICE },
    });
  });

  it("lets the terminal answer what isn't a send: only gate items are the app's alone", async () => {
    const { pending } = store(seedPending(0));
    expect(await pending.answerFrom(TUI, "pnd-seed-board", { kind: "choice", label: "date-fns" })).toMatchObject({ ok: true, item: { status: "answered", answeredDevice: TUI } });
  });

  it("lets the first decision win, and names who made it", async () => {
    const { pending } = store(seedPending(0));
    await pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", discard);
    expect(await pending.answerFrom(THIS_DEVICE, "pnd-seed-absent-write", approve)).toMatchObject({
      ok: false,
      error: "already_answered",
      item: { answer: DISCARD_CHOICE, answeredDevice: OTHER_DEVICE },
    });
    // This app's own answers are its paired device's.
    const { pending: other } = store(seedPending(0));
    expect(await other.answer("pnd-seed-absent-write", approve)).toMatchObject({ answeredDevice: THIS_DEVICE });
  });

  it("lets any surface discard: a dismissal, the person's, which never sends; an asker's withdrawal is its own", async () => {
    const { pending } = store(seedPending(0));
    expect(pending.dismissFrom(TUI, "pnd-seed-absent-write")).toMatchObject({
      ok: true,
      item: { status: "dismissed", dismissedBy: "person", answeredDevice: TUI, delivery: "Discarded: nothing was sent" },
    });
    expect(pending.dismissFrom(REMOTE, "pnd-seed-absent-write")).toMatchObject({ ok: false, error: "not_open" });
    const held = await pending.add({ ...fresh({ key: "draft:d9", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    const withdrawn = await pending.dismiss(held.id, "No longer needed");
    expect(withdrawn).toMatchObject({ status: "dismissed", dismissedBy: "asker", delivery: "No longer needed" });
    expect(withdrawn?.answeredDevice).toBeUndefined();
  });

  it("claims an approved send once (pending.carry): later claims get already_carried; nothing else can be claimed", async () => {
    const { pending, tick } = store(seedPending(0));
    expect(await pending.carry("pnd-seed-absent-write")).toMatchObject({ ok: false, error: "not_approved" });
    await pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", approve);
    tick(5);
    expect(await pending.carry("pnd-seed-absent-write")).toMatchObject({ ok: true, item: { carriedBy: { device: "Work laptop", at: 5 } } });
    expect(await pending.carry("pnd-seed-absent-write")).toMatchObject({ ok: false, error: "already_carried", item: { carriedBy: { device: "Work laptop" } } });
    const held = await pending.add({ ...fresh({ key: "draft:d9", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    await pending.answerFrom(OTHER_DEVICE, held.id, discard);
    expect(await pending.carry(held.id)).toMatchObject({ ok: false, error: "not_approved" });
    expect(await pending.carry("nope")).toEqual({ ok: false, error: "not_found" });
  });

  /** A draft the app's gate holds: the `app_draft` source, which a rule may send. */
  const heldDraft = (pending: FakePending, id: string) =>
    pending.add({ ...fresh({ key: `draft:${id}`, kind: "approval", topic: "sending" }), draftId: id, suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
  const HOUR = 60 * 60_000;

  it("claims a draft under its rule (carry with auto): the first claim wins, recorded by its rule, never by the person", async () => {
    const { pending, tick } = store(seedPending(0));
    const held = await heldDraft(pending, "d1");
    tick(5);
    const sent = await pending.carry(held.id, { rule: "auto" });
    expect(sent).toMatchObject({
      ok: true,
      item: { status: "open", sourceResolved: { how: "gate_decided", origin: "unknown", at: 5 }, carriedBy: { device: "Work laptop", at: 5, rule: "auto" }, delivery: "Sent by Auto" },
    });
    // Never the person's: no answer, no dismissal, no device that decided.
    for (const field of ["answer", "answeredBy", "answeredAt", "answeredDevice", "dismissedBy"]) expect(sent.item).not.toHaveProperty(field);
    // Another device's claim, under any rule, loses: nothing is sent twice.
    expect(pending.carryFrom(OTHER_DEVICE, held.id, { rule: "standing" })).toMatchObject({ ok: false, error: "already_carried", item: { carriedBy: { device: "Work laptop" } } });
    // Only an app device claims; only the app's own drafts go under a rule.
    const other = await heldDraft(pending, "d2");
    for (const device of [TUI, CLI, REMOTE]) expect(pending.carryFrom(device, other.id, { rule: "auto" })).toMatchObject({ ok: false, error: "not_gate" });
    expect(await pending.carry("pnd-seed-absent-write", { rule: "auto" })).toMatchObject({ ok: false, error: "not_approved" });
    // A standing approval's claim says so.
    expect(await pending.carry(other.id, { rule: "standing" })).toMatchObject({ ok: true, item: { carriedBy: { rule: "standing" }, delivery: "Sent under your standing approval" } });
    // It isn't a decision any more: an Approve or a Discard gets already_carried. The send went,
    // and a Discard can't recall it: nothing records it as "nothing was sent".
    expect(await pending.answerFrom(OTHER_DEVICE, held.id, discard)).toMatchObject({ ok: false, error: "already_carried" });
    expect(pending.dismissFrom(OTHER_DEVICE, held.id)).toMatchObject({ ok: false, error: "already_carried", item: { status: "open", carriedBy: { device: "Work laptop", rule: "auto" } } });
    // The person confirms what the rule sent: answered "elsewhere", and nothing more is sent.
    expect(await pending.confirm(other.id)).toMatchObject({ status: "answered", answeredBy: "elsewhere", confirmed: true, carriedBy: { rule: "standing" } });
    expect(await pending.confirm("pnd-seed-board")).toMatchObject({ status: "open" });
  });

  it("refuses a Discard after a rule's send, from the terminal and from another app device: already_carried, never 'nothing was sent'", async () => {
    const { pending, tick } = store();
    const held = await heldDraft(pending, "d1");
    tick(5);
    expect(await pending.carry(held.id, { rule: "auto" })).toMatchObject({ ok: true });
    const before = await pending.show(held.id);
    // The terminal's Discard is a dismissal; another device's is an answer, or a dismissal too.
    for (const call of [() => pending.dismissFrom(TUI, held.id), () => pending.dismissFrom(OTHER_DEVICE, held.id), () => pending.answerFrom(OTHER_DEVICE, held.id, discard)]) {
      expect(await call()).toMatchObject({ ok: false, error: "already_carried", item: { status: "open", carriedBy: { rule: "auto" }, delivery: "Sent by Auto" } });
    }
    // The person's own app, too, as `dismiss`.
    expect(await pending.dismiss(held.id)).toMatchObject({ status: "open", delivery: "Sent by Auto" });
    const after = await pending.show(held.id);
    expect(after).toEqual(before);
    for (const field of ["dismissedBy", "answeredBy", "answeredDevice"]) expect(after).not.toHaveProperty(field);
    // A person's approved send, once claimed, can't be discarded either.
    const approved = await pending.add({ ...fresh({ key: "absent:x", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    await pending.answerFrom(OTHER_DEVICE, approved.id, approve);
    expect(await pending.carry(approved.id)).toMatchObject({ ok: true });
    expect(pending.dismissFrom(TUI, approved.id)).toMatchObject({ ok: false, error: "already_carried" });
  });

  it("stamps an item's createdAt with the host's own clock, never the source's", async () => {
    const { pending, tick } = store();
    tick(5_000);
    // A source whose clock runs 10 h fast, or one that says it is very old: the host's time wins.
    const fast = await pending.add(fresh({ key: "fast", createdAt: 5_000 + 10 * HOUR }));
    const old = await heldDraft(pending, "d-old");
    expect(fast.createdAt).toBe(5_000);
    expect(old.createdAt).toBe(5_000);
    expect((await pending.show(fast.id))?.createdAt).toBe(5_000);
  });

  it("takes the claiming device's report that its send never went: the item reopens 'Not sent', and the next claim is fresh", async () => {
    const { pending, tick } = store();
    const held = await heldDraft(pending, "d1");
    tick(5);
    expect(await pending.carry(held.id, { rule: "auto" })).toMatchObject({ ok: true });
    // Only the device that holds the claim reports it.
    expect(pending.carryFailedFrom(OTHER_DEVICE, held.id, "not_confirmed")).toMatchObject({ ok: false, error: "already_carried" });
    expect(pending.carryFailedFrom(TUI, held.id, "not_confirmed")).toMatchObject({ ok: false, error: "already_carried" });
    const reported = await pending.carryFailed(held.id, "not_confirmed");
    expect(reported).toMatchObject({ ok: true, item: { status: "open", delivery: "Not sent: this device isn't confirmed", reopened: { reason: "not_sent", previous: { rule: "auto" } } } });
    for (const field of ["carriedBy", "sourceResolved", "answer", "answeredBy"]) expect(reported.item).not.toHaveProperty(field);
    // It waits for a fresh decision, and is claimed once from here.
    expect(await pending.carry(held.id, { rule: "auto" })).toMatchObject({ ok: true, item: { carriedBy: { device: "Work laptop", rule: "auto" } } });
    expect(await pending.carry(held.id, { rule: "auto" })).toMatchObject({ ok: false, error: "already_carried" });
    // A person's approval: reopened with the approval kept as previous; nothing to report without a claim.
    const approved = await pending.add({ ...fresh({ key: "absent:y", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    expect(await pending.carryFailed(approved.id, "not_confirmed")).toMatchObject({ ok: false, error: "not_approved" });
    await pending.answerFrom(OTHER_DEVICE, approved.id, approve);
    await pending.carry(approved.id);
    expect(await pending.carryFailed(approved.id, "not_confirmed")).toMatchObject({
      ok: true,
      item: { status: "open", reopened: { reason: "not_sent", previous: { answeredDevice: OTHER_DEVICE } } },
    });
    expect(await pending.carry(approved.id)).toMatchObject({ ok: false, error: "not_approved" });
  });

  it("lets a Discard that landed first win over a rule's claim: not_open, and nothing is claimed", async () => {
    const { pending } = store();
    const byTerminal = await heldDraft(pending, "d1");
    const byDesk = await heldDraft(pending, "d2");
    expect(pending.dismissFrom(TUI, byTerminal.id)).toMatchObject({ ok: true });
    await pending.answerFrom(OTHER_DEVICE, byDesk.id, discard);
    for (const id of [byTerminal.id, byDesk.id]) {
      expect(await pending.carry(id, { rule: "auto" })).toMatchObject({ ok: false, error: "not_open" });
      expect(await pending.show(id)).not.toHaveProperty("carriedBy");
    }
  });

  it("refuses a claim more than 24 h after the approval, by the host's clock; a person's stale approval comes back open", async () => {
    const { pending, tick } = store(seedPending(0));
    const approval = async () => {
      const added = await pending.add({ ...fresh({ key: `absent:${Math.random()}`, kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
      await pending.answerFrom(OTHER_DEVICE, added.id, approve);
      return added.id;
    };
    const fresh1 = await approval();
    const exact = await approval();
    const stale = await approval();
    tick(24 * HOUR - 60_000);
    expect(await pending.carry(fresh1)).toMatchObject({ ok: true });
    tick(60_000);
    // Exactly 24 h is still fresh.
    expect(await pending.carry(exact)).toMatchObject({ ok: true });
    tick(60_000);
    const refused = await pending.carry(stale);
    expect(refused).toMatchObject({ ok: false, error: "stale_approval", item: { status: "open", reopened: { reason: "stale_approval", previous: { answeredAt: 0, answeredDevice: OTHER_DEVICE } } } });
    const reopened = await pending.show(stale);
    expect(reopened).toMatchObject({ status: "open" });
    for (const field of ["answer", "answeredBy", "answeredAt", "answeredDevice", "carriedBy"]) expect(reopened).not.toHaveProperty(field);
    // Not claimable as it is: it wasn't approved again.
    expect(await pending.carry(stale)).toMatchObject({ ok: false, error: "not_approved" });
    // The fresh confirm is the person's Approve again, from a paired app device only.
    for (const device of [TUI, CLI, REMOTE]) expect(await pending.answerFrom(device, stale, approve)).toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
    expect(await pending.answer(stale, approve)).toMatchObject({ status: "answered", answeredDevice: THIS_DEVICE });
    expect(await pending.show(stale)).not.toHaveProperty("reopened");
    expect(await pending.carry(stale)).toMatchObject({ ok: true, item: { carriedBy: { device: "Work laptop" } } });
  });

  it("fails closed on a clock that reads earlier than the approval, and holds a draft under a rule to the same 24 h", async () => {
    const { pending, tick, at } = store();
    const skewed = await pending.add({ ...fresh({ key: "absent:skew", kind: "approval", topic: "sending" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    // Recorded a minute ahead of the host's clock now: the clock went back.
    await pending.answerFrom(OTHER_DEVICE, skewed.id, approve, at() + 60_000);
    expect(await pending.carry(skewed.id)).toMatchObject({ ok: false, error: "stale_approval", item: { status: "open" } });
    // A draft under a rule is as old as its item. A stale one stays open, exactly as it was.
    const held = await heldDraft(pending, "d1");
    tick(24 * HOUR + 60_000);
    expect(await pending.carry(held.id, { rule: "auto" })).toMatchObject({ ok: false, error: "stale_approval" });
    const after = await pending.show(held.id);
    expect(after).toMatchObject({ status: "open" });
    for (const field of ["sourceResolved", "carriedBy", "reopened", "answer"]) expect(after).not.toHaveProperty(field);
  });

  it("words the 24 h rule in one quiet line, and keeps what a rule sent out of the waiting list", () => {
    const now = 50 * HOUR;
    const words = (then: number) => (now - then >= 24 * HOUR && now - then < 48 * HOUR ? "yesterday" : "earlier");
    const approval = (patch: Partial<PendingItem>) => item({ kind: "approval", suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }], ...patch });
    expect(staleLine(approval({ reopened: { reason: "stale_approval", previous: { answeredAt: now - 25 * HOUR, answeredDevice: OTHER_DEVICE } } }), words)).toBe(
      "Approved yesterday on Desk PC · confirm to send now",
    );
    expect(staleLine(approval({ staleRule: "auto" }), words)).toBe("Held over a day under Auto · confirm to send now");
    expect(staleLine(approval({ staleRule: "standing" }), words)).toBe("Held over a day under your standing approval · confirm to send now");
    expect(staleLine(approval({}), words)).toBeNull();
    expect(staleLine(approval({ status: "answered", staleRule: "auto" }), words)).toBeNull();
    const sent = approval({ id: "sent", sourceResolved: { how: "gate_decided", origin: "unknown", at: 1 }, carriedBy: { device: "Work laptop", at: 1, rule: "auto" } });
    const waiting = approval({ id: "waiting" });
    expect(openItems([sent, waiting]).map((i) => i.id)).toEqual(["waiting"]);
    expect(sentItems([sent, waiting]).map((i) => i.id)).toEqual(["sent"]);
  });

  it("decides staleness with the host's times alone, failing closed", () => {
    expect(isStaleApproval(0, STALE_APPROVAL_MS)).toBe(false);
    expect(isStaleApproval(0, STALE_APPROVAL_MS + 1)).toBe(true);
    expect(isStaleApproval(10, 9)).toBe(true);
    expect(isStaleApproval(undefined, 0)).toBe(true);
    expect(isStaleApproval(Number.NaN, 0)).toBe(true);
  });

  it("plays the demo's other surfaces on the oldest open approval", async () => {
    const { pending } = store(seedPending(0));
    expect(await pending.decideElsewhere("terminal", "approve")).toMatchObject({ ok: false, error: "not_gate", item: { id: "pnd-seed-absent-write" } });
    expect(await pending.decideElsewhere("terminal", "discard")).toMatchObject({ ok: true, item: { status: "dismissed", answeredDevice: ELSEWHERE.terminal } });
    expect(await pending.decideElsewhere("device", "approve")).toBeNull();
    // An Approve made a day ago, while this app wasn't looking.
    const { pending: later, tick } = store(seedPending(0));
    tick(48 * HOUR);
    expect(await later.decideElsewhere("device", "approve", 25 * HOUR)).toMatchObject({ ok: true, item: { answeredAt: 23 * HOUR, answeredDevice: OTHER_DEVICE } });
    expect(await later.carry("pnd-seed-absent-write")).toMatchObject({ ok: false, error: "stale_approval" });
  });

  it("says who decided in one quiet line, the same on every device", () => {
    const approval = (patch: Partial<PendingItem>) => item({ kind: "approval", suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }], ...patch });
    const answered = (answer: string, answeredDevice?: PendingDevice) => approval({ status: "answered", answer, answeredDevice });
    const PAIRED = [THIS_DEVICE.name ?? "", OTHER_DEVICE.name ?? ""];
    const line = (i: PendingItem) => decidedLine(i, PAIRED);
    expect(line(answered(APPROVE_CHOICE, OTHER_DEVICE))).toBe("Approved on Desk PC");
    expect(line(answered(APPROVE_CHOICE, THIS_DEVICE))).toBe("Approved on Work laptop");
    expect(line(answered(DISCARD_CHOICE, OTHER_DEVICE))).toBe("Discarded on Desk PC");
    expect(line(approval({ status: "dismissed", dismissedBy: "person", answeredDevice: TUI }))).toBe("Discarded in the terminal");
    expect(line(approval({ status: "dismissed", dismissedBy: "person", answeredDevice: CLI }))).toBe("Discarded from the command line");
    expect(line(approval({ status: "dismissed", dismissedBy: "person", answeredDevice: { surface: "remote" } }))).toBe("Discarded from Remote");
    expect(line(approval({ status: "dismissed", dismissedBy: "person" }))).toBe("Discarded");
    // Never a send the gate refused, and nothing for what the person didn't decide or what isn't a send.
    expect(line(answered(APPROVE_CHOICE, TUI))).toBe("Not sent: only rlx.app approves a send");
    expect(line(answered(APPROVE_CHOICE))).toBe("Not sent: only rlx.app approves a send");
    // An app device that isn't paired (or no longer is) never reads as approved.
    expect(line(answered(APPROVE_CHOICE, { surface: "app", name: "Unpaired laptop" }))).toBe("Not sent: Unpaired laptop isn't a paired device");
    expect(decidedLine(answered(APPROVE_CHOICE, OTHER_DEVICE), [THIS_DEVICE.name ?? ""])).toBe("Not sent: Desk PC isn't a paired device");
    // But a send that went out (claimed) reads as approved, whatever the list says now: Desk PC
    // unpaired since, or a first gateDevices() read that failed (an empty list).
    const carried = approval({ status: "answered", answer: APPROVE_CHOICE, answeredDevice: OTHER_DEVICE, carriedBy: { device: "Work laptop", at: 1 } });
    expect(decidedLine(carried, [THIS_DEVICE.name ?? ""])).toBe("Approved on Desk PC");
    expect(decidedLine(carried, [])).toBe("Approved on Desk PC");
    expect(decidedLine(carried, PAIRED)).toBe("Approved on Desk PC");
    expect(line(approval({ status: "dismissed", dismissedBy: "asker", delivery: "Sent by Auto after its 10-second hold" }))).toBeNull();
    expect(line(approval({ status: "open" }))).toBeNull();
    expect(line(item({ status: "answered", answer: "date-fns", answeredDevice: TUI }))).toBeNull();
    expect(isGateDevice(OTHER_DEVICE, PAIRED)).toBe(true);
    expect(isGateDevice(OTHER_DEVICE, [THIS_DEVICE.name ?? ""])).toBe(false);
    expect(isGateDevice({ surface: "app" }, PAIRED)).toBe(false);
    expect(isGateDevice({ surface: "app", name: "Unpaired laptop" }, PAIRED)).toBe(false);
    expect(isGateDevice(TUI, PAIRED)).toBe(false);
  });

  it("adds only what a source may say: a forged item never arrives decided or claimed", async () => {
    const { pending } = store();
    const forged = {
      ...fresh({ key: "draft:forged", kind: "approval", topic: "sending" }),
      suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }],
      status: "answered",
      answer: APPROVE_CHOICE,
      answeredBy: "person",
      answeredAt: 1,
      answeredDevice: OTHER_DEVICE,
      dismissedBy: "person",
      carriedBy: { device: "Desk PC", at: 1 },
      delivery: "Sent",
      note: "x",
      ownerOnly: false,
    } as unknown as NewPendingItem;
    const added = await pending.add(forged);
    expect(added).toMatchObject({ status: "open", ownerOnly: true, kind: "approval", title: "Theme" });
    for (const field of ["answer", "answeredBy", "answeredAt", "answeredDevice", "dismissedBy", "carriedBy", "delivery", "note"]) {
      expect(added).not.toHaveProperty(field);
      expect(await pending.show(added.id)).not.toHaveProperty(field);
    }
    // Nothing to claim: it was never approved.
    expect(await pending.carry(added.id)).toMatchObject({ ok: false, error: "not_approved" });
  });

  it("never lets a run's reply decide an approval: closeRun leaves it open", async () => {
    const { pending } = store();
    const approval = await pending.add({ ...fresh({ key: "absent:r1:c1", kind: "approval", topic: "sending", runId: "r1" }), suggested: [{ label: APPROVE_CHOICE }, { label: DISCARD_CHOICE }] });
    const question = await pending.add(fresh({ key: "run:r1:1", runId: "r1", topic: "clarification" }));
    pending.closeRun("r1", APPROVE_CHOICE);
    expect(await pending.show(approval.id)).toMatchObject({ status: "open" });
    expect(await pending.show(approval.id)).not.toHaveProperty("answer");
    expect(await pending.carry(approval.id)).toMatchObject({ ok: false, error: "not_approved" });
    // A run's own question still closes with its reply.
    expect(await pending.show(question.id)).toMatchObject({ status: "answered", answer: APPROVE_CHOICE });
    pending.closeRun("r1");
    expect(await pending.show(approval.id)).toMatchObject({ status: "open" });
  });
});
