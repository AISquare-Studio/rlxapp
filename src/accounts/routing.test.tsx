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
import { APPROVE_CHOICE } from "../core/pending.ts";
import { changeLines, changedBy, externalChangeFor, routingWho, sendAccount, sendAccountLine } from "../core/routing.ts";
import { FakeEngine } from "../engine/fake/FakeEngine.ts";
import { seedPending } from "../engine/fake/pending.ts";
import { ROUTING_ACTORS } from "../engine/fake/routing.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS, type Settings } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

const SELF = { role: "app", client: "rlx.app", device: "Work laptop" } as const;
const cores: FakeCore[] = [];
beforeEach(() => localStorage.clear());
afterEach(() => {
  for (const core of cores.splice(0)) core.dispose();
});

function make(engine = new FakeEngine({ stepMs: 5, seed: false })) {
  const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
  cores.push(core);
  return { engine, core };
}

const accountsRead = (core: FakeCore) => vi.waitFor(() => expect(core.snapshot().accounts.list).not.toBeNull());
const slackChoice = (core: FakeCore) => core.snapshot().settings.connectorAccounts[SLACK];

describe("who changed a routing preference", () => {
  it("names every writer, and this app's own changes as 'you'", () => {
    expect(routingWho(ROUTING_ACTORS.manager, SELF)).toBe("your manager agent");
    expect(routingWho(ROUTING_ACTORS.terminal, SELF)).toBe("the terminal");
    expect(routingWho(ROUTING_ACTORS.cli, SELF)).toBe("the command line");
    expect(routingWho({ role: "app", client: "rlx.app", device: "Desk PC" }, SELF)).toBe("Desk PC");
    expect(routingWho(SELF, SELF)).toBe("you");
    expect(changedBy(ROUTING_ACTORS.manager, SELF)).toBe("Changed by your manager agent");
    expect(changedBy({ role: "app", client: "rlx.app", device: "Desk PC" }, SELF)).toBe("Changed on Desk PC");
  });
});

describe("(a) a change made elsewhere shows who made it, and Undo puts it back", () => {
  for (const [who, line] of [
    ["manager", "Changed by your manager agent"],
    ["terminal", "Changed by the terminal"],
    ["cli", "Changed by the command line"],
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
      expect(changedBy(change.by, core.snapshot().routing.self)).toBe(line);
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
    expect(changedBy(externalChangeFor(core.snapshot().routing.changes, SLACK, core.snapshot().routing.self)!.by, core.snapshot().routing.self)).toBe("Changed by the terminal");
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
    expect(routingWho(space!.by, core.snapshot().routing.self)).toBe("the terminal");
    expect(changeLines(space!, accounts)).toEqual(["Space acme: no choice → slot 1"]);
    expect(changeLines(manager!, accounts)).toEqual(["Slack: Team workspace (slot 1) → Team workspace (slot 2)"]);
    expect(routingWho(mine!.by, core.snapshot().routing.self)).toBe("you");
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
    expect(line.textContent).toBe("Changed by your manager agent · just now · Undo");
    expect(within(picker).getByText(/For Slack, you chose Team workspace \(slot 2\)\./)).toBeTruthy();

    fireEvent.click(within(picker).getByRole("button", { name: "More for Using account" }));
    fireEvent.click(within(picker).getByRole("menuitem", { name: "Routing history" }));
    const dialog = await screen.findByRole("dialog", { name: "Routing history" });
    const entries = within(dialog).getAllByTestId("routing-history-entry");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.textContent).toMatch(/^Your manager agent · just now/);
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
    await waitFor(() => expect(within(picker).getByTestId("routing-changed").textContent).toMatch(/^Changed by the terminal/));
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
});
