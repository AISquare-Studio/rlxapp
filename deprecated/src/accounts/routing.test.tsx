/**
 * Routing preferences written elsewhere (the CLI, the TUI, the manager agent, another device) and
 * the account every send names (rlx #691 5.4): the three conditions for letting the CLI and the
 * TUI write `routing.*`. On the fakes, through the core and the whole app.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { SLACK } from "../core/connectors.ts";
import { DeviceStore } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { MemoryHostStore } from "../core/host.ts";
import { savedLine } from "../core/accounts.ts";
import { HOLD_MS } from "../core/gate.ts";
import { APPROVE_CHOICE, NOT_SENT_ACCOUNT_CHANGED, NOT_SENT_ACCOUNT_UNKNOWN, accountNote, staleLine, type PendingItem } from "../core/pending.ts";
import {
  changeFrom,
  changeLines,
  changedBy,
  changedSince,
  externalChangeFor,
  externalSpacesChange,
  historyWho,
  sendAccount,
  sendAccountLine,
  sentFromLine,
  spacesChangedBy,
} from "../core/routing.ts";
import { FakeEngine } from "../engine/fake/FakeEngine.ts";
import { mockAccounts } from "../engine/fake/data.ts";
import { OTHER_DEVICE, seedPending } from "../engine/fake/pending.ts";
import { ROUTING_ACTORS } from "../engine/fake/routing.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS, type Settings } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

const SELF = { by_role: "app", by_client: "rlx.app", by_device: "Work laptop" } as const;
const cores: FakeCore[] = [];
beforeEach(() => localStorage.clear());
afterEach(() => {
  for (const core of cores.splice(0)) core.dispose();
});

function make(engine = new FakeEngine({ stepMs: 5, seed: false }), settings?: Partial<Settings>) {
  const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore(), ...(settings ? { settings } : {}) });
  cores.push(core);
  return { engine, core };
}

/** The accounts and the routing preferences have both been read: a send's account can be named. */
const accountsRead = (core: FakeCore) =>
  vi.waitFor(() => {
    expect(core.snapshot().accounts.list).not.toBeNull();
    expect(core.snapshot().routing.self).not.toBeNull();
  });
const slackChoice = (core: FakeCore) => core.snapshot().settings.connectorAccounts[SLACK];

describe("who changed a routing preference", () => {
  it("names a change from the vouched part first, and shows a self-declared client only as a quoted label", () => {
    // A device and a role are vouched by rlxd; the client the connection declared at hello is not.
    expect(changeFrom({ by_role: "app", by_client: "rlx.app", by_device: "Desk PC" })).toBe("on Desk PC");
    expect(changeFrom(ROUTING_ACTORS.terminal)).toBe("in the terminal · “rlx TUI”");
    expect(changeFrom(ROUTING_ACTORS.cli)).toBe("in the terminal · “rlx CLI”");
    // The manager agent writes through the CLI ("in the terminal"); its name is only a label.
    expect(changeFrom(ROUTING_ACTORS.manager)).toBe("in the terminal · “manager agent”");
    expect(changeFrom({ by_role: "agent", by_client: "scheduler" })).toBe("by an agent · “scheduler”");
    expect(changedBy(ROUTING_ACTORS.manager)).toBe("Changed in the terminal · “manager agent”");
    expect(changedBy({ by_role: "app", by_client: "rlx.app", by_device: "Desk PC" })).toBe("Changed on Desk PC");
    // History names this app's own change "you"; another's by its vouched part.
    expect(historyWho(SELF, SELF)).toBe("you");
    expect(historyWho(ROUTING_ACTORS.manager, SELF)).toBe("in the terminal · “manager agent”");
  });
});

describe("(a) a change made elsewhere shows who made it, and Undo puts it back", () => {
  for (const [who, line] of [
    ["manager", "Changed in the terminal · “manager agent”"],
    ["terminal", "Changed in the terminal · “rlx TUI”"],
    ["cli", "Changed in the terminal · “rlx CLI”"],
    ["device", "Changed on Desk PC"],
  ] as const) {
    it(`${who}: '${line}', and Undo restores the previous value over the version this device read`, async () => {
      const { engine, core } = make();
      await accountsRead(core);
      await core.preferAccount(SLACK, "slot-1");
      // This app's own choice says nothing more.
      expect(externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)).toBeUndefined();
      expect(engine.changeRoutingElsewhere(who, SLACK, "slot-2")).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-2" }));
      const change = externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)!;
      expect(changedBy(change.by)).toBe(line);
      const set = vi.spyOn(engine.routing, "set");
      await expect(core.revertRoutingChange(change.version)).resolves.toBe("reverted");
      expect(set).toHaveBeenCalledWith("routing.connectors", { [SLACK]: { account: "slot-1", identity: "Team workspace" } }, change.version);
      expect(slackChoice(core)).toMatchObject({ account: "slot-1" });
      // Undone by this app: the line goes.
      expect(externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)).toBeUndefined();
    });
  }

  it("a conflict: it changed again before Undo, so nothing is overwritten and the latest is read", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    await core.preferAccount(SLACK, "slot-1");
    engine.changeRoutingElsewhere("manager", SLACK, "slot-2");
    await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-2" }));
    const manager = core.snapshot().routing.changes[0]!;
    // The terminal changes it again; this device presses Undo before it has read that.
    engine.changeRoutingElsewhere("terminal", SLACK, "slot-3");
    await expect(core.revertRoutingChange(manager.version)).resolves.toBe("changed_again");
    expect(slackChoice(core)).toMatchObject({ account: "slot-3" });
    expect(changedBy(externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)!.by)).toBe("Changed in the terminal · “rlx TUI”");
  });

  it("Remote may read but never write routing (role_not_allowed); routing never sends", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    expect(engine.routing.setFrom(ROUTING_ACTORS.phone, "routing.connectors", { [SLACK]: { account: "slot-2" } })).toEqual({ ok: false, error: "role_not_allowed" });
    const before = core.snapshot().activity.length;
    engine.changeRoutingElsewhere("manager", SLACK, "slot-2");
    await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-2" }));
    expect(core.snapshot().activity).toHaveLength(before);
  });
});

describe("(b) the routing history", () => {
  it("lists who, when and from → to for both keys, newest first, and each entry reverts only what it changed", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    await core.preferAccount(SLACK, "slot-1");
    engine.changeRoutingElsewhere("manager", SLACK, "slot-2");
    engine.changeSpaceElsewhere("terminal", "acme", "slot-1");
    await vi.waitFor(() => expect(core.snapshot().routing.changes).toHaveLength(3));
    const [space, manager, mine] = core.snapshot().routing.changes;
    const accounts = core.snapshot().accounts.list;
    expect(historyWho(space!.by, core.snapshot().routing.self)).toBe("in the terminal · “rlx TUI”");
    expect(changeLines(space!, accounts)).toEqual(["Space acme: no choice → slot 1"]);
    expect(changeLines(manager!, accounts)).toEqual(["Slack: Team workspace (slot 1) → Team workspace (slot 2)"]);
    expect(historyWho(mine!.by, core.snapshot().routing.self)).toBe("you");
    expect(changeLines(mine!, accounts)).toEqual(["Slack: ask each time → Team workspace (slot 1)"]);
    // An older entry reverts its own entry only: the space choice made since stays.
    await expect(core.revertRoutingChange(manager!.version)).resolves.toBe("reverted");
    expect(slackChoice(core)).toMatchObject({ account: "slot-1" });
    expect(core.snapshot().routing.spaces).toEqual({ acme: { account: "slot-1" } });
    await expect(core.revertRoutingChange(space!.version)).resolves.toBe("reverted");
    expect(core.snapshot().routing.spaces).toEqual({});
    await expect(core.revertRoutingChange(9_999)).resolves.toBe("gone");
  });
});

describe("(c) every send names the account it goes out on", () => {
  it("names the run's account, or Auto's route; unknown fails closed", async () => {
    const { core } = make();
    await accountsRead(core);
    const accounts = core.snapshot().accounts.list;
    // The identity when known, the slot always.
    expect(sendAccountLine(sendAccount(accounts, SLACK, {}, Date.now()), SLACK)).toBe("From slot 1 · Slack (Team workspace)");
    expect(sendAccountLine(sendAccount(accounts, SLACK, {}, Date.now(), "slot-3"), SLACK)).toBe("From slot 3 · Slack (Other workspace)");
    expect(sendAccountLine(sendAccount(accounts, "claude.ai Linear", {}, Date.now(), "slot-4"), "claude.ai Linear")).toBe("From slot 4 · Linear");
    expect(sendAccount(accounts, SLACK, {}, Date.now(), "slot-9")).toBeNull();
    expect(sendAccount(null, SLACK, {}, Date.now())).toBeNull();
    expect(sendAccountLine(null, SLACK)).toBe("Account unknown · it can be approved once rlx can say which account sends it");
  });

  it("the core never records an Approve for a send whose account can't be named", async () => {
    const pending = seedPending(Date.now()).map((i) => (i.id === "pnd-seed-absent-write" && i.draft ? { ...i, draft: { ...i.draft, account: "slot-9" } } : i));
    const { engine, core } = make(new FakeEngine({ stepMs: 5, seed: false, pending }));
    await accountsRead(core);
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.id === "pnd-seed-absent-write")).toBe(true));
    const answer = vi.spyOn(engine.pending, "answer");
    await core.answerPending("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    expect(answer).not.toHaveBeenCalled();
    expect(core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")?.status).toBe("open");
  });
});

describe("the sink sends only on the account the decision named (it fails closed)", () => {
  const SLACK_DRAFT = { origin: "widget" as const, connector: SLACK, destination: "#general", body: "Standup moved to 10.", context: "" };
  const sends = (core: FakeCore, id: string) => core.snapshot().activity.filter((a) => a.id === `act-${id}`);
  const itemOf = (core: FakeCore, draftId: string) => core.snapshot().pending.find((i) => i.draftId === draftId);
  const draftOf = (core: FakeCore, id: string) => core.snapshot().drafts.find((d) => d.id === id);
  /** The seed's held post, as rlx recorded its run: on an account rlx no longer has. */
  const unknownAccountWrite = (now: number, patch: Partial<PendingItem> = {}) =>
    seedPending(now).map((i) => (i.id === "pnd-seed-absent-write" && i.draft ? { ...i, draft: { ...i.draft, account: "slot-9" }, ...patch } : i));
  afterEach(() => vi.useRealTimers());
  /** Slack on two workspaces (slot 1's team, slot 3's other), and this person chose slot 1's: a choice of workspace moves the send. */
  const twoWorkspaces = async (settings?: Partial<Settings>) => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    engine.setAccountScenario("two-workspaces");
    const made = make(engine, settings);
    await accountsRead(made.core);
    await made.core.preferAccount(SLACK, "slot-1");
    return made;
  };
  const SLOT_1 = { account: "slot-1", identity: "Team workspace" };
  const SLOT_3 = { account: "slot-3", identity: "Other workspace" };

  it("Desk PC approves a held write whose account is unknown: this device claims nothing and sends nothing", async () => {
    const { engine, core } = make(new FakeEngine({ stepMs: 5, seed: false, pending: unknownAccountWrite(Date.now()) }));
    await accountsRead(core);
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.id === "pnd-seed-absent-write")).toBe(true));
    const carry = vi.spyOn(engine.pending, "carry");
    // Desk PC's build named no account (or one this host doesn't have): its Approve lands anyway.
    await engine.pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await core.markPendingSeen();
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")?.status).toBe("open"));
    expect(carry).toHaveBeenCalledWith("pnd-seed-absent-write", { account: null });
    const item = core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")!;
    expect(item).toMatchObject({ reopened: { reason: "account_unknown" }, delivery: NOT_SENT_ACCOUNT_UNKNOWN });
    expect(item.carriedBy).toBeUndefined();
    expect(staleLine(item, () => "")).toBe("Not sent: the account was unknown · confirm to send now");
    expect(sends(core, "pnd-seed-absent-write")).toEqual([]);
    // Read again and again: still nothing sent.
    await core.markPendingSeen();
    expect(sends(core, "pnd-seed-absent-write")).toEqual([]);
  });

  it("an Approve carried at launch waits for the accounts to be read, then goes once on the account it named", async () => {
    const now = Date.now();
    // Approved on Desk PC while no app was open, naming the run's account.
    const pending = seedPending(now).map((i) =>
      i.id === "pnd-seed-absent-write" && i.draft
        ? { ...i, draft: { ...i.draft, account: "slot-3" }, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: now - 60_000, answeredDevice: OTHER_DEVICE, answeredAccount: { account: "slot-3", identity: "Other workspace" } }
        : i,
    );
    const engine = new FakeEngine({ stepMs: 5, seed: false, pending });
    const carry = vi.spyOn(engine.pending, "carry");
    const { core } = make(engine);
    await vi.waitFor(() => expect(sends(core, "pnd-seed-absent-write")).toHaveLength(1));
    // Never claimed on a guess before the accounts were read.
    expect(carry.mock.calls.map(([, claim]) => claim)).toEqual([{ account: { account: "slot-3", identity: "Other workspace" } }]);
    expect(sends(core, "pnd-seed-absent-write")[0]?.from).toEqual({ account: "slot-3", name: "slot 3", identity: "Other workspace" });
    await core.markPendingSeen();
    expect(sends(core, "pnd-seed-absent-write")).toHaveLength(1);
  });

  it("an Approve carried at launch whose account is unknown now: nothing is sent, and it waits for a fresh confirm", async () => {
    const now = Date.now();
    const pending = unknownAccountWrite(now, { status: "answered", answer: APPROVE_CHOICE, answeredBy: "person", answeredAt: now - 60_000, answeredDevice: OTHER_DEVICE, answeredAccount: { account: "slot-9" } });
    const { core } = make(new FakeEngine({ stepMs: 5, seed: false, pending }));
    await accountsRead(core);
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")?.reopened?.reason).toBe("account_unknown"));
    expect(sends(core, "pnd-seed-absent-write")).toEqual([]);
  });

  it("the account becomes unknown during Auto's hold: nothing is claimed or sent, and the draft says why", async () => {
    vi.useFakeTimers();
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    engine.setAccountScenario("two-workspaces");
    const { core } = make(engine, { sendModes: { [SLACK]: "auto" } });
    await accountsRead(core);
    await core.preferAccount(SLACK, "slot-1");
    const id = await core.createDraft(SLACK_DRAFT);
    await expect(core.send(id)).resolves.toBe("held");
    expect(draftOf(core, id)?.sendsOn).toEqual({ account: "slot-1", identity: "Team workspace" });
    // The terminal forgets Slack's choice: with Slack on two workspaces, Auto has to ask again.
    engine.changeRoutingElsewhere("terminal", SLACK, null);
    await vi.waitFor(() => expect(slackChoice(core)).toBeUndefined());
    const carry = vi.spyOn(engine.pending, "carry");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(draftOf(core, id)?.status).toBe("pending"));
    expect(carry).not.toHaveBeenCalled();
    expect(sends(core, id)).toEqual([]);
    expect(draftOf(core, id)?.notSent).toBe("account_unknown");
    expect(accountNote(itemOf(core, id), draftOf(core, id))).toBe("Not sent: the account was unknown · confirm to send now");
  });

  it("the manager agent changes Slack's account during Auto's hold: nothing is sent; the person's confirm sends it once, on the new account", async () => {
    vi.useFakeTimers();
    const { engine, core } = await twoWorkspaces({ sendModes: { [SLACK]: "auto" } });
    const id = await core.createDraft(SLACK_DRAFT);
    await expect(core.send(id)).resolves.toBe("held");
    expect(draftOf(core, id)?.sendsOn).toEqual(SLOT_1);
    engine.changeRoutingElsewhere("manager", SLACK, "slot-3");
    await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-3" }));
    const carry = vi.spyOn(engine.pending, "carry");
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    await vi.waitFor(() => expect(draftOf(core, id)?.status).toBe("pending"));
    expect(carry).not.toHaveBeenCalled();
    expect(sends(core, id)).toEqual([]);
    expect(accountNote(itemOf(core, id), draftOf(core, id))).toBe("The account changed since you pressed Send · confirm to send now");

    // The person confirms, on the account the card names now: sent at once, exactly once.
    await core.approveAndSend(id);
    expect(sends(core, id)).toHaveLength(1);
    expect(sends(core, id)[0]?.from).toEqual({ account: "slot-3", name: "slot 3", identity: "Other workspace" });
    expect(itemOf(core, id)).toMatchObject({ answeredAccount: SLOT_3, carriedBy: { account: SLOT_3 } });
    await core.markPendingSeen();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(sends(core, id)).toHaveLength(1);
  });

  it("Desk PC approved on slot 1, then the manager agent moved Slack: nothing is claimed; a fresh Approve sends once on slot 3", async () => {
    const { engine, core } = await twoWorkspaces();
    const id = await core.createDraft(SLACK_DRAFT);
    await vi.waitFor(() => expect(itemOf(core, id)?.status).toBe("open"));
    engine.changeRoutingElsewhere("manager", SLACK, "slot-3");
    await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-3" }));
    // Desk PC's card still showed slot 1 when its Approve landed.
    await engine.pending.answerFrom(OTHER_DEVICE, itemOf(core, id)!.id, { kind: "choice", label: APPROVE_CHOICE, account: SLOT_1 });
    await core.markPendingSeen();
    await vi.waitFor(() => expect(itemOf(core, id)?.reopened?.reason).toBe("account_changed"));
    const item = itemOf(core, id)!;
    expect(item).toMatchObject({ status: "open", delivery: NOT_SENT_ACCOUNT_CHANGED, reopened: { previous: { account: { account: "slot-1" }, answeredDevice: { name: "Desk PC" } } } });
    expect(item.carriedBy).toBeUndefined();
    expect(staleLine(item, () => "")).toBe("The account changed since you approved · confirm to send now");
    expect(sends(core, id)).toEqual([]);

    await core.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(sends(core, id)).toHaveLength(1));
    expect(sends(core, id)[0]?.from).toMatchObject(SLOT_3);
    await core.markPendingSeen();
    expect(sends(core, id)).toHaveLength(1);
  });

  it("the sink checks again after the claim: a routing change that lands mid-claim sends nothing, and the host hears why", async () => {
    const { engine, core } = await twoWorkspaces();
    const id = await core.createDraft(SLACK_DRAFT);
    await vi.waitFor(() => expect(itemOf(core, id)?.status).toBe("open"));
    const real = engine.pending.carry.bind(engine.pending);
    const failed = vi.spyOn(engine.pending, "carryFailed");
    vi.spyOn(engine.pending, "carry").mockImplementationOnce(async (itemId, claim) => {
      const result = await real(itemId, claim);
      // The manager agent's change reaches this device while the claim is in flight.
      engine.changeRoutingElsewhere("manager", SLACK, "slot-3");
      await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-3" }));
      return result;
    });
    await core.approveAndSend(id);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(itemOf(core, id)!.id, "account_changed"));
    expect(sends(core, id)).toEqual([]);
    await vi.waitFor(() => expect(itemOf(core, id)).toMatchObject({ status: "open", delivery: NOT_SENT_ACCOUNT_CHANGED, reopened: { reason: "account_changed" } }));
    expect(itemOf(core, id)?.carriedBy).toBeUndefined();
    expect(draftOf(core, id)).toBeDefined();
  });

  it("Activity records the account each send went out on", async () => {
    const { core } = make();
    await accountsRead(core);
    const id = await core.createDraft(SLACK_DRAFT);
    await core.approveAndSend(id);
    expect(sends(core, id)[0]).toMatchObject({ approvedBy: "owner", from: { account: "slot-1", name: "slot 1", identity: "Team workspace" } });
    expect(sentFromLine(sends(core, id)[0]!.from!, SLACK)).toBe("From slot 1 · Slack (Team workspace)");
  });
});

describe("who chose a saved preference, a space's change, and the history's reverts", () => {
  const accounts = mockAccounts("measured", 0, 0);
  const preference = { account: "slot-2", identity: "Team workspace" };

  it("the saved line names the choice, never who chose it (a self-declared client is not a verified identity)", () => {
    // Whoever last set it — this person, their manager agent, the terminal, another device — the
    // line reads the same: it never asserts a chooser. The "Changed …" line below says who changed it.
    expect(savedLine(SLACK, preference, accounts)).toBe("For Slack: Team workspace (slot 2).");
  });

  it("a space's change made elsewhere is one line with who, and Undo puts it back", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    engine.changeSpaceElsewhere("manager", "acme", "slot-1");
    await vi.waitFor(() => expect(core.snapshot().routing.spaces).toMatchObject({ acme: { account: "slot-1" } }));
    const change = externalSpacesChange(core.snapshot().routing.changes, core.snapshot().routing.self)!;
    expect(spacesChangedBy(change)).toBe("Space acme changed in the terminal · “manager agent”");
    engine.changeSpaceElsewhere("device", "beta", "slot-2");
    await vi.waitFor(() => expect(core.snapshot().routing.spaces).toHaveProperty("beta"));
    expect(spacesChangedBy(externalSpacesChange(core.snapshot().routing.changes, core.snapshot().routing.self)!)).toBe("Space beta changed on Desk PC");
    await expect(core.revertRoutingChange(externalSpacesChange(core.snapshot().routing.changes, core.snapshot().routing.self)!.version)).resolves.toBe("reverted");
    expect(core.snapshot().routing.spaces).toEqual({ acme: { account: "slot-1" } });
    // Undone by this app: no line until another surface changes a space again.
    expect(externalSpacesChange(core.snapshot().routing.changes, core.snapshot().routing.self)).toBeUndefined();
  });

  it("a revert rlx didn't take says so: never 'It changed again'", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    engine.changeRoutingElsewhere("manager", SLACK, "slot-2");
    await vi.waitFor(() => expect(slackChoice(core)).toMatchObject({ account: "slot-2" }));
    const change = externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)!;
    vi.spyOn(engine.routing, "set").mockRejectedValueOnce(new Error("rlxd is not running"));
    await expect(core.revertRoutingChange(change.version)).resolves.toBe("unreachable");
    expect(slackChoice(core)).toMatchObject({ account: "slot-2" });
  });

  it("an older entry changed since knows the newer change to the same entries", async () => {
    const { engine, core } = make();
    await accountsRead(core);
    engine.changeRoutingElsewhere("manager", SLACK, "slot-2");
    engine.changeSpaceElsewhere("manager", "acme", "slot-1");
    engine.changeRoutingElsewhere("terminal", SLACK, "slot-3");
    await vi.waitFor(() => expect(core.snapshot().routing.changes).toHaveLength(3));
    const [terminal, space, manager] = core.snapshot().routing.changes;
    expect(changedSince(core.snapshot().routing.changes, manager!)).toEqual([terminal]);
    expect(changedSince(core.snapshot().routing.changes, space!)).toEqual([]);
    expect(changedSince(core.snapshot().routing.changes, terminal!)).toEqual([]);
  });
});

// ---- through the whole app ----------------------------------------------------------------

const onboarded: Settings = { ...DEFAULT_SETTINGS, onboarded: true };

async function slackPicker() {
  const tile = await screen.findByRole("region", { name: "Slack digest" });
  fireEvent.click(within(tile).getByRole("button", { name: "Slack digest settings" }));
  const picker = within(tile).getByRole("group", { name: "Using account" });
  await within(picker).findByRole("radio", { name: /^slot 1/ });
  return picker;
}

describe("in the app", () => {
  it("the picker says who changed Slack's account, quietly, with Undo; the history lists it and reverts", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const picker = await slackPicker();
    fireEvent.click(within(picker).getByRole("button", { name: "More for Using account" }));
    fireEvent.click(within(picker).getByRole("menuitem", { name: "The manager agent changes Slack's account (demo)" }));
    const line = await within(picker).findByTestId("routing-changed");
    expect(line.textContent).toBe("Changed in the terminal · “manager agent” · just now · Undo");
    // The saved line names the choice, never the chooser (the self-declared client isn't an identity).
    expect(within(picker).getByText(/For Slack: Team workspace \(slot 2\)\./)).toBeTruthy();
    expect(within(picker).queryByText(/chose/)).toBeNull();

    fireEvent.click(within(picker).getByRole("button", { name: "More for Using account" }));
    fireEvent.click(within(picker).getByRole("menuitem", { name: "Routing history" }));
    const dialog = await screen.findByRole("dialog", { name: "Routing history" });
    const entries = within(dialog).getAllByTestId("routing-history-entry");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.textContent).toMatch(/^In the terminal · “manager agent” · just now/);
    expect(entries[0]!.textContent).toContain("Slack: ask each time → Team workspace (slot 2)");
    fireEvent.click(within(entries[0]!).getByRole("button", { name: "Revert: Slack: ask each time → Team workspace (slot 2)" }));
    await waitFor(() => expect(services.core.snapshot().settings.connectorAccounts[SLACK]).toBeUndefined());
    expect(await screen.findByText("Put back. Nothing was sent.", { selector: ".toast span" })).toBeTruthy();
    await waitFor(() => expect(within(picker).queryByTestId("routing-changed")).toBeNull());
  });

  it("Undo after it changed again says so and shows the latest", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const picker = await slackPicker();
    act(() => void services.engine.changeRoutingElsewhere("manager", SLACK, "slot-2"));
    const line = await within(picker).findByTestId("routing-changed");
    // The terminal changes it before this window has redrawn.
    services.engine.changeRoutingElsewhere("terminal", SLACK, "slot-3");
    fireEvent.click(within(line).getByRole("button", { name: "Undo the change to Slack" }));
    expect(await screen.findByText("It changed again, so nothing was put back. This shows the latest.", { selector: ".toast span" })).toBeTruthy();
    await waitFor(() => expect(within(picker).getByTestId("routing-changed").textContent).toMatch(/^Changed in the terminal · “rlx TUI”/));
    expect(services.core.snapshot().settings.connectorAccounts[SLACK]).toMatchObject({ account: "slot-3" });
  });

  it("a send card names its account; with the account unknown, it says so and Approve is disabled", async () => {
    const pending = seedPending(Date.now()).map((i) => (i.id === "pnd-seed-absent-write" && i.draft ? { ...i, draft: { ...i.draft, account: "slot-9" } } : i));
    const services = fakeServices({ settings: onboarded, stepMs: 20 });
    // The same app over an engine whose held post names an account rlx no longer has.
    const engine = new FakeEngine({ stepMs: 20, pending });
    const core = new FakeCore({ engine, device: services.device, host: new MemoryHostStore() });
    cores.push(core);
    render(<App platform={browserPlatform} {...services} engine={engine} demo={engine} developer={engine} core={core} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
    await waitFor(() => expect(core.snapshot().accounts.list).not.toBeNull());
    const cards = await screen.findAllByTestId("pending-card");
    const launch = cards.find((c) => within(c).queryByText("Post in #launch", { selector: "strong" }))!;
    const reply = cards.find((c) => within(c).queryByTestId("send-account") && c !== launch)!;
    expect(within(launch).getByTestId("send-account").textContent).toBe("Account unknown · it can be approved once rlx can say which account sends it");
    expect(within(launch).getByRole<HTMLButtonElement>("button", { name: /^Approve and send/ }).disabled).toBe(true);
    expect(within(launch).getByRole<HTMLButtonElement>("button", { name: /^Discard/ }).disabled).toBe(false);
    // The app's own held draft goes out on the account Auto routes Slack to.
    expect(within(reply).getByTestId("send-account").textContent).toMatch(/^From slot \d · /);
    expect(within(reply).getByRole<HTMLButtonElement>("button", { name: /^Approve and send/ }).disabled).toBe(false);
  });

  it("a space's account changed elsewhere shows one quiet line in the picker, and Undo puts it back", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const picker = await slackPicker();
    expect(within(picker).queryByTestId("routing-spaces-changed")).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: "More for Using account" }));
    fireEvent.click(within(picker).getByRole("menuitem", { name: "The manager agent sets space acme's account (demo)" }));
    const line = await within(picker).findByTestId("routing-spaces-changed");
    expect(line.textContent).toBe("Space acme changed in the terminal · “manager agent” · just now · Undo");
    fireEvent.click(within(line).getByRole("button", { name: "Undo the change to space acme" }));
    expect(await screen.findByText("Put back. Nothing was sent.", { selector: ".toast span" })).toBeTruthy();
    await waitFor(() => expect(services.core.snapshot().routing.spaces).toEqual({}));
    await waitFor(() => expect(within(picker).queryByTestId("routing-spaces-changed")).toBeNull());
  });

  it("the history asks before reverting an entry changed since; a revert rlx didn't take says so", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const picker = await slackPicker();
    act(() => void services.engine.changeRoutingElsewhere("manager", SLACK, "slot-2"));
    act(() => void services.engine.changeRoutingElsewhere("terminal", SLACK, "slot-3"));
    await waitFor(() => expect(services.core.snapshot().routing.changes).toHaveLength(2));
    fireEvent.click(within(picker).getByRole("button", { name: "More for Using account" }));
    fireEvent.click(within(picker).getByRole("menuitem", { name: "Routing history" }));
    const dialog = await screen.findByRole("dialog", { name: "Routing history" });
    const older = within(dialog).getAllByTestId("routing-history-entry")[1]!;
    fireEvent.click(within(older).getByRole("button", { name: /^Revert: Slack/ }));
    // Nothing yet: it asks first, naming the newer change.
    const ask = within(older).getByTestId("routing-history-ask");
    expect(ask.textContent).toContain("Changed since in the terminal · “rlx TUI”, just now. Reverting puts this back over that.");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep the newer one" }));
    expect(within(older).queryByTestId("routing-history-ask")).toBeNull();
    expect(services.core.snapshot().settings.connectorAccounts[SLACK]).toMatchObject({ account: "slot-3" });

    // rlx can't be reached: nothing changed, and the toast says that, never "It changed again".
    vi.spyOn(services.engine.routing, "set").mockRejectedValueOnce(new Error("rlxd is not running"));
    fireEvent.click(within(older).getByRole("button", { name: /^Revert: Slack/ }));
    fireEvent.click(within(older).getByRole("button", { name: "Revert anyway" }));
    expect(await screen.findByText("Couldn't reach rlx, so nothing was put back.", { selector: ".toast span" })).toBeTruthy();
    expect(services.core.snapshot().settings.connectorAccounts[SLACK]).toMatchObject({ account: "slot-3" });

    // Asked again and confirmed: the manager agent's change is put back over the terminal's.
    fireEvent.click(within(older).getByRole("button", { name: /^Revert: Slack/ }));
    fireEvent.click(within(older).getByRole("button", { name: "Revert anyway" }));
    await waitFor(() => expect(services.core.snapshot().settings.connectorAccounts[SLACK]).toBeUndefined());
  });

  it("a stale approval whose account can't be named shows one account line, no 'confirm to send now', and Send now waits", async () => {
    const now = Date.now();
    // The held post, approved on Desk PC over a day ago, on an account rlx no longer has.
    const pending = seedPending(now).map((i) =>
      i.id === "pnd-seed-absent-write" && i.draft
        ? { ...i, draft: { ...i.draft, account: "slot-9" }, status: "answered" as const, answer: APPROVE_CHOICE, answeredBy: "person" as const, answeredAt: now - 25 * 3_600_000, answeredDevice: OTHER_DEVICE }
        : i,
    );
    const services = fakeServices({ settings: onboarded, stepMs: 20 });
    const engine = new FakeEngine({ stepMs: 20, pending });
    const core = new FakeCore({ engine, device: services.device, host: new MemoryHostStore() });
    cores.push(core);
    render(<App platform={browserPlatform} {...services} engine={engine} demo={engine} developer={engine} core={core} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
    const account = await screen.findByText("Account unknown · it can be approved once rlx can say which account sends it", { selector: "[data-testid='send-account']" });
    const card = account.closest<HTMLElement>("[data-testid='pending-card']")!;
    // While the account can't be named, the account line alone carries it: no second "confirm to
    // send now" line stacked over a Send now that can't fire yet.
    expect(within(card).queryByTestId("pending-stale")).toBeNull();
    expect(within(card).getByRole<HTMLButtonElement>("button", { name: /^Send now/ }).disabled).toBe(true);
    expect(core.snapshot().activity.some((a) => a.id === "act-pnd-seed-absent-write")).toBe(false);
  });

  it("Pending says a send didn't go out because its account changed, names the new one, and Send now sends it there", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 20, seed: false });
    services.engine.setAccountScenario("two-workspaces");
    render(<App platform={browserPlatform} {...services} />);
    const { core, engine } = services;
    await accountsRead(core as FakeCore);
    await core.preferAccount(SLACK, "slot-1");
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#general", body: "Standup moved to 10.", context: "" });
    const item = () => core.snapshot().pending.find((i) => i.draftId === id);
    await waitFor(() => expect(item()?.status).toBe("open"));
    act(() => void engine.changeRoutingElsewhere("manager", SLACK, "slot-3"));
    await waitFor(() => expect(core.snapshot().settings.connectorAccounts[SLACK]).toMatchObject({ account: "slot-3" }));
    // Desk PC's card still showed slot 1 when its Approve landed.
    await act(() => engine.pending.answerFrom(OTHER_DEVICE, item()!.id, { kind: "choice", label: APPROVE_CHOICE, account: { account: "slot-1", identity: "Team workspace" } }));
    await waitFor(() => expect(item()?.reopened?.reason).toBe("account_changed"));
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
    const card = (await screen.findAllByTestId("pending-card")).find((c) => within(c).queryByText("To #general", { selector: "strong" }))!;
    expect(within(card).getByTestId("pending-stale").textContent).toBe("The account changed since you approved · confirm to send now");
    expect(within(card).getByTestId("send-account").textContent).toBe("From slot 3 · Slack (Other workspace)");
    fireEvent.click(within(card).getByRole("button", { name: /^Send now/ }));
    await waitFor(() => expect(core.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1));
    expect(core.snapshot().activity.find((a) => a.id === `act-${id}`)?.from).toMatchObject({ account: "slot-3", identity: "Other workspace" });
  });
});
