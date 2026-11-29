import { describe, expect, it, vi } from "vitest";
import { FakeEngine } from "../engine/fake/FakeEngine.ts";
import { FakePending, seedPending } from "../engine/fake/pending.ts";
import {
  APPROVE_CHOICE,
  DEFAULT_PENDING_MARKER,
  DISCARD_CHOICE,
  OWNER_ONLY_TOPICS,
  ASSUMABLE_TOPICS,
  assumedItems,
  canAssume,
  closedItems,
  isOwnerOnly,
  newestSeq,
  normalisePending,
  openItems,
  osBadge,
  pendingUnread,
  type NewPendingItem,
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

  it("covers merges to main, releases, spending, deleting and sending on the owner's behalf", () => {
    expect([...OWNER_ONLY_TOPICS].sort()).toEqual(["deleting", "merge-to-main", "release", "sending", "spending"]);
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
