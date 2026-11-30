import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeEngine, type FakeEngineOptions } from "../engine/fake/FakeEngine.ts";
import { HOST_TRIES, NEW_DEVICE, SAME_CODE_DEVICE, attemptCode, binaryPin } from "../engine/fake/gate.ts";
import { OTHER_DEVICE, THIS_DEVICE } from "../engine/fake/pending.ts";
import type { GatePending, GatePin } from "../engine/types.ts";
import type { Settings } from "../state/model.ts";
import { SLACK } from "./connectors.ts";
import { DeviceStore } from "./device.ts";
import { FakeCore } from "./fake/FakeCore.ts";
import { HOLD_MS } from "./gate.ts";
import { MemoryHostStore } from "./host.ts";
import { confirmWays, deviceLine, isConfirmed, isReadOnly, isSameCodeRequest, pairingRequestText, pairingView, trustLabel, trustWhy, type Pairing } from "./pairing.ts";
import { APPROVE_CHOICE, PAIR_APPROVE, PAIR_DENY, canAssume, decidedLine, staleLine, type PendingCall, type PendingDevice } from "./pending.ts";

// Pairing this device on an unsigned build (the 2026-11-30 decision, option C), on FakeCore over
// the FakeEngine, whose FakeGate plays rlxd's gate as rlx #57 part 3's wire has it.

const cores: FakeCore[] = [];
afterEach(() => {
  for (const core of cores.splice(0)) core.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function make(engineOptions: FakeEngineOptions = {}, settings?: Partial<Settings>) {
  const engine = new FakeEngine({ stepMs: 5, seed: false, ...engineOptions });
  const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore(), settings });
  cores.push(core);
  return { engine, core };
}

const ME = THIS_DEVICE.name ?? "";
const DESK = OTHER_DEVICE.name ?? "";
const CODE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const pairing = (core: FakeCore) => core.snapshot().pairing;
const request = (core: FakeCore): GatePending => {
  const p = pairing(core);
  if (p?.state !== "pending") throw new Error(`not pending: ${p?.state ?? "null"}`);
  return p.request;
};
const sent = (core: FakeCore) => core.snapshot().activity.filter((a) => a.id.startsWith("act-d")).length;
const ownItem = async (engine: FakeEngine) => (await engine.pending.list()).find((i) => i.pairing?.device === ME && i.status === "open");
/** Waits until the core has seen this device leave the gate role (an update, an unpair). */
const leftGate = (core: FakeCore) =>
  vi.waitFor(() => {
    if (pairing(core)?.state === "paired") throw new Error("still paired");
  });
const pinned = (pin: GatePin = binaryPin(1)) => ({ state: "paired", device: ME, trust: "unsigned_user", pin }) satisfies Pairing;
const SAMPLE: GatePending = { status: "pending", requestId: "req-1", code: "7KQ4-M2DX", expiresAt: 0, device: ME, trust: "unsigned_user", pin: binaryPin(1), rePair: false, confirm: ["device", "host"] };

/**
 * Everything the app can do about its own pairing, through the core and through its own
 * connection to rlxd. None of it may confirm this device: only outsiders can.
 */
async function tryEverythingFromInside(engine: FakeEngine, core: FakeCore): Promise<void> {
  const own = await ownItem(engine);
  if (!own?.pairing) throw new Error("rlxd raised no request for this device");
  const requestId = own.pairing.requestId;
  await core.answerPending(own.id, { kind: "choice", label: PAIR_APPROVE });
  await core.answerPending(own.id, { kind: "text", text: "it's me" });
  // The app's own connection answering its own request, as rlxd sees it: self_confirm.
  await expect(engine.gate.pairAnswer(requestId, true)).resolves.toEqual({ error: "not_gate", detail: { reason: "self_confirm" } });
  await expect(engine.pending.answer(own.id, { kind: "choice", label: PAIR_APPROVE })).resolves.toMatchObject({ status: "open" });
  await core.unpairDevice(ME);
  await core.markPendingSeen();
  // Asking again only makes a new request.
  await core.askToPair();
}

describe("pairing's words and rules", () => {
  it("labels a pinned unsigned_user 'unsigned (weaker)' everywhere, and never dev mode", () => {
    expect(trustLabel("unsigned_user", binaryPin(1))).toBe("unsigned (weaker)");
    expect(trustLabel("unsigned_user")).toBe("unsigned (not pinned yet)");
    expect(trustLabel("unsigned_protected")).toBe("unsigned (protected install)");
    expect(trustLabel("signed")).toBe("signed");
    expect(trustLabel("dev")).toBe("dev mode");
    expect(deviceLine("Work laptop", "unsigned_user", binaryPin(1))).toBe("Work laptop · unsigned (weaker)");
    expect(pairingRequestText("New laptop", "unsigned_user", binaryPin(2, "sha256"))).toBe("New laptop wants to pair · unsigned (weaker)");
    for (const p of [{ state: "pending", request: SAMPLE }, { state: "pending", request: { ...SAMPLE, rePair: true } }, pinned()] satisfies Pairing[]) {
      expect(pairingView(p).device).toBe("Work laptop · unsigned (weaker)");
      expect(JSON.stringify(pairingView(p))).not.toMatch(/dev mode/i);
    }
    // Why shows the pin; a protected install has none, and no re-pair.
    expect(trustWhy("unsigned_user", { kind: "cdhash", short: "3f9a1c0b7e2d" })).toMatch(/cdhash 3f9a1c0b7e2d/);
    expect(trustWhy("unsigned_protected")).toMatch(/Updates don't ask again/);
  });

  it("lists rlxd's ways with the request's code and command, and no way in the app to confirm", () => {
    // rlx #713: on one host a same-code device can't confirm, so the terminal comes first, "on this computer".
    expect(confirmWays(SAMPLE)).toEqual([
      { id: "host", text: "On this computer: in a terminal, run", command: "rlxd gate approve req-1", code: "7KQ4-M2DX" },
      { id: "device", text: "From another computer: on a paired device, in Pending on you" },
    ]);
    expect(pairingView({ state: "pending", request: SAMPLE }).why).toMatch(/On a single computer that's the terminal/);
    expect(pairingView({ state: "pending", request: { ...SAMPLE, rePair: true } }).why).toMatch(/On a single computer that's the terminal/);
    const states: Pairing[] = [
      { state: "not_paired" },
      ...(["denied", "expired", "too_many_tries", "not_the_requester", "unpaired"] as const).map((reason) => ({ state: "not_paired" as const, reason })),
      { state: "pending", request: SAMPLE },
      { state: "app_changed", device: ME, pinned: binaryPin(1), now: binaryPin(2) },
      { state: "signature_required" },
      pinned(),
    ];
    // Only a request that ended (or an unpair) offers to ask again; only a waiting one lists the ways.
    expect(states.filter((p) => pairingView(p).ask).map((p) => (p.state === "not_paired" ? p.reason : p.state))).toEqual(["denied", "expired", "too_many_tries", "not_the_requester", "unpaired"]);
    expect(states.filter((p) => pairingView(p).ways.length).map((p) => p.state)).toEqual(["pending"]);
    expect(pairingView({ state: "pending", request: { ...SAMPLE, rePair: true } }).title).toBe("rlx was updated · confirm it's still you");
    expect(pairingView({ state: "signature_required" })).toMatchObject({ title: "This build pairs by its signature", ways: [], ask: false });
  });

  it("is read-only until paired, failing closed before the first read", () => {
    expect(isConfirmed(null)).toBe(false);
    // Not read yet: read-only too, so nothing looks live that does nothing.
    expect(isReadOnly(null)).toBe(true);
    expect(isConfirmed(pinned())).toBe(true);
    for (const p of [{ state: "pending", request: SAMPLE }, { state: "not_paired" }, { state: "signature_required" }] satisfies Pairing[]) {
      expect(isConfirmed(p)).toBe(false);
      expect(isReadOnly(p)).toBe(true);
    }
  });
});

describe("FakeCore: unsigned pairing, confirmed only from outside the app", () => {
  it("(a) a first pairing goes pending with the request's code, and nothing the app can do confirms it", async () => {
    const { engine, core } = make({ pairing: "new" });
    // The core asks on its own at first connect: it holds no credential.
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    expect(request(core)).toMatchObject({ device: ME, trust: "unsigned_user", pin: binaryPin(1), rePair: false, confirm: ["device", "host"], code: attemptCode(1) });
    expect(request(core).code).toMatch(CODE);
    const own = await ownItem(engine);
    expect(own).toMatchObject({ kind: "approval", topic: "pairing", ownerOnly: true, text: "Work laptop wants to pair · unsigned (weaker)" });
    // This device never lists its own request, so it never draws its Approve.
    await core.markPendingSeen();
    expect(core.snapshot().pending.some((i) => i.pairing)).toBe(false);

    await tryEverythingFromInside(engine, core);
    expect(pairing(core)?.state).toBe("pending");
    expect(core.snapshot().gateDevices).not.toContain(ME);
    // The core's pairing calls only ask, or unpair: none of its methods confirms a pairing.
    const calls = Object.getOwnPropertyNames(FakeCore.prototype).filter((name) => /pair/i.test(name) && !/^(readGate|pairedNow|setPairing|paired)$/.test(name));
    expect(calls.sort()).toEqual(["askToPair", "unpairDevice"]);
  });

  it("(a) a new attempt replaces the code: the old one no longer works", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    const first = request(core);
    await core.askToPair();
    const second = request(core);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.code).toBe(attemptCode(2));
    expect(second.code).not.toBe(first.code);
    expect(engine.enterOwnPairingCode(first.code)).toMatchObject({ ok: false, error: "wrong_code" });
    expect(engine.enterOwnPairingCode(second.code)).toEqual({ ok: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual(pinned()));
  });

  it("(a) sends nothing while it waits: no send, no approval, no answer, no message", async () => {
    const { engine, core } = make({ pairing: "new", seed: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    const before = core.snapshot();
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    await core.approveAndSend("d-seed-1");
    await core.discardDraft("d-seed-1");
    await core.answerPending("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await core.answerPending("pnd-seed-board", { kind: "choice", label: "date-fns" });
    await core.sendMessage("slack-agent", "What's new?");
    await core.wake("slack-agent");
    const after = core.snapshot();
    expect(after.activity).toEqual(before.activity);
    expect(after.drafts).toEqual(before.drafts);
    expect(after.messages).toEqual(before.messages);
    expect((await engine.pending.show("pnd-seed-board"))?.status).toBe("open");
    expect((await engine.pending.show("pnd-seed-absent-write"))?.status).toBe("open");
  });

  for (const from of ["device", "host"] as const) {
    it(`(b) a confirm from ${from === "device" ? "a paired device (gate.pair_answer)" : "`rlxd gate approve` with the code"} pairs it, 'unsigned (weaker)'`, async () => {
      const { engine, core } = make({ pairing: "new", seed: true });
      await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
      await expect(engine.decideOwnPairing(from, "approve")).resolves.toEqual({ ok: true });
      await vi.waitFor(() => expect(pairing(core)).toEqual(pinned()));
      expect(pairingView(pairing(core)!).device).toBe("Work laptop · unsigned (weaker)");
      expect(core.snapshot().devices).toContainEqual({ device: ME, trust: "unsigned_user", route: "local", pin: binaryPin(1) });
      await vi.waitFor(() => expect(core.snapshot().gateDevices).toContain(ME));
      // Who confirmed it, as every device's Answered fold says.
      const item = (await engine.pending.list()).find((i) => i.pairing?.device === ME);
      expect(decidedLine(item!, [ME, DESK])).toBe(from === "device" ? "Paired on Desk PC" : "Confirmed with rlxd gate approve");
      // Paired: it sends again.
      await core.approveAndSend("d-seed-1");
      expect(sent(core)).toBe(1);
    });
  }

  it("(b) the TUI's Approve gets not_gate and pairs nothing", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    await expect(engine.decideOwnPairing("tui", "approve")).resolves.toEqual({ ok: false, error: "not_gate" });
    await core.markPendingSeen();
    expect(pairing(core)?.state).toBe("pending");
  });

  it("(c) after an update it is unconfirmed (app_changed), sends nothing, and re-pairs only through an outside confirm", async () => {
    const { engine, core } = make({ seed: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual(pinned()));
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.draftId === "d-seed-1")?.status).toBe("open"));
    const carry = vi.spyOn(engine.pending, "carry");
    const pairs = vi.spyOn(engine.gate, "pair");

    engine.setPairingScenario("updated");
    // hello says app_changed (it names the old pin and the new); the core re-pairs at once.
    await expect(engine.gate.hello()).resolves.toEqual({ error: "not_gate", detail: { reason: "app_changed", device: ME, pinned: binaryPin(1), now: binaryPin(2) } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    expect(pairs).toHaveBeenCalled();
    expect(request(core)).toMatchObject({ rePair: true, pin: binaryPin(2) });
    expect(pairingView(pairing(core)!).title).toBe("rlx was updated · confirm it's still you");
    // Its old credential alone doesn't count: it isn't in the gate role.
    await vi.waitFor(() => expect(core.snapshot().gateDevices).toEqual([DESK]));
    expect(await ownItem(engine)).toMatchObject({ title: "rlx was updated on Work laptop", text: "Work laptop wants to pair · unsigned (weaker)", pairing: { rePair: true } });

    // Nothing goes out: not its own sends, and not a send Desk PC approves meanwhile.
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    await core.approveAndSend("d-seed-1");
    await engine.pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await core.markPendingSeen();
    expect(carry).not.toHaveBeenCalled();
    expect(sent(core)).toBe(0);
    await tryEverythingFromInside(engine, core);
    expect(pairing(core)?.state).toBe("pending");

    // The user enters this attempt's code at `rlxd gate approve`: paired again with the new pin,
    // and the send Desk PC approved meanwhile goes out once.
    expect(engine.enterOwnPairingCode(request(core).code)).toEqual({ ok: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual(pinned(binaryPin(2))));
    await vi.waitFor(() => expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1));
    expect(carry).toHaveBeenCalledTimes(1);
  });

  it("(c) an Auto hold that ends while the device is unconfirmed sends nothing; the draft waits again", async () => {
    vi.useFakeTimers();
    const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: "auto" } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    engine.setPairingScenario("updated");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(sent(core)).toBe(0);
    expect(core.snapshot().drafts.find((d) => d.id === "d-seed-1")?.status).toBe("pending");
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
  });

  it("(c) re-checks right before it sends: an update landing while the gate's claim under its rule is in flight sends nothing", async () => {
    const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: "preapproved" } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    // The host grants the standing approval's claim, and then the update lands before the core
    // sends: only the sink's own check is left to stop it.
    const carry = engine.pending.carry.bind(engine.pending);
    let claimed: Promise<PendingCall> | undefined;
    vi.spyOn(engine.pending, "carry").mockImplementation((itemId, auto) => {
      claimed ??= (async () => {
        const claim = await carry(itemId, auto);
        engine.setPairingScenario("updated");
        await leftGate(core);
        return claim;
      })();
      return claimed;
    });
    await expect(core.send(id)).resolves.toBe("refused");
    await expect(claimed).resolves.toMatchObject({ ok: true, item: { carriedBy: { rule: "standing" } } });
    await core.markPendingSeen();
    expect(core.snapshot().activity.some((a) => a.id === `act-${id}`)).toBe(false);
    expect(core.snapshot().drafts.find((d) => d.id === id)?.status).toBe("pending");
    // The host never says "Sent": the claim is released, recorded as not sent, and the item
    // waits for a fresh confirm.
    const item = core.snapshot().pending.find((i) => i.draftId === id)!;
    const record = await engine.pending.show(item.id);
    expect(record).toMatchObject({ status: "open", delivery: "Not sent: this device isn't confirmed", reopened: { reason: "not_sent", previous: { rule: "standing" } } });
    for (const field of ["carriedBy", "sourceResolved"]) expect(record).not.toHaveProperty(field);
    expect(item.delivery).not.toMatch(/^Sent/);

    // Re-paired, the person's Send sends it exactly once: the draft isn't lost to this device's own earlier claim.
    vi.mocked(engine.pending.carry).mockRestore();
    await engine.decideOwnPairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.send(id)).resolves.toBe("sent");
    await expect(core.send(id)).resolves.toBe("refused");
    await core.markPendingSeen();
    expect(core.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1);
    expect(core.snapshot().drafts.some((d) => d.id === id)).toBe(false);
  });

  for (const mode of ["preapproved", "auto"] as const) {
    it(`(c) ${mode === "auto" ? "Auto" : "a standing approval"}: a read from before the report never drops the draft; re-paired, Send now sends it exactly once`, async () => {
      if (mode === "auto") vi.useFakeTimers();
      const tick = () => (mode === "auto" ? vi.advanceTimersByTimeAsync(0) : new Promise((r) => setTimeout(r, 0)));
      const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: mode } });
      await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
      const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
      // Every read of the list issued once the claim is granted waits, each with the host's list as
      // it was when it was asked: the pairing change's read still shows this device's claim.
      const list = engine.pending.list.bind(engine.pending);
      const waiting: (() => void)[] = [];
      let holding = false;
      vi.spyOn(engine.pending, "list").mockImplementation(async () => {
        const items = await list();
        if (!holding) return items;
        return new Promise((resolve) => waiting.push(() => resolve(items)));
      });
      const carry = engine.pending.carry.bind(engine.pending);
      vi.spyOn(engine.pending, "carry").mockImplementationOnce(async (itemId, auto) => {
        const claim = await carry(itemId, auto);
        // The update lands while the claim is in flight: the pairing change reads the list now.
        holding = true;
        engine.setPairingScenario("updated");
        await leftGate(core);
        await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
        return claim;
      });
      const failed = vi.spyOn(engine.pending, "carryFailed");
      const sending = core.send(id);
      // Auto holds it 10 s first, then claims it under its rule.
      if (mode === "auto") await vi.advanceTimersByTimeAsync(HOLD_MS);
      // The sink refused, and the host took the report: the item is reopened, the claim released.
      await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
      await expect(failed.mock.results[0]?.value).resolves.toMatchObject({ ok: true, item: { reopened: { reason: "not_sent" } } });
      // Only now do the reads land, oldest first: the first still shows this device's claim.
      holding = false;
      for (const land of waiting.splice(0)) {
        land();
        await tick();
      }
      await expect(sending).resolves.toBe(mode === "auto" ? "held" : "refused");
      await core.markPendingSeen();
      expect(core.snapshot().drafts.find((d) => d.id === id)?.status).toBe("pending");
      expect(core.snapshot().activity.some((a) => a.id === `act-${id}`)).toBe(false);
      const item = core.snapshot().pending.find((i) => i.draftId === id)!;
      expect(item).toMatchObject({ status: "open", reopened: { reason: "not_sent" } });
      expect(item.carriedBy).toBeUndefined();

      // Re-paired from outside: Pending's Send now sends it, exactly once.
      await engine.decideOwnPairing("device", "approve");
      await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
      await core.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
      await vi.waitFor(() => expect(core.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1));
      await core.markPendingSeen();
      expect(core.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1);
      expect(core.snapshot().drafts.some((d) => d.id === id)).toBe(false);
    });
  }

  it("(c) an Approve of a draft this window doesn't hold fails closed: the host records nothing, and nothing is sent", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const holder = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    const other = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    cores.push(holder, other);
    await vi.waitFor(() => expect(pairing(other)?.state).toBe("paired"));
    const id = await holder.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    await vi.waitFor(() => expect(other.snapshot().pending.some((i) => i.draftId === id)).toBe(true));
    const item = other.snapshot().pending.find((i) => i.draftId === id)!;
    const answer = vi.spyOn(engine.pending, "answer");
    await other.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
    expect(answer).not.toHaveBeenCalled();
    await expect(engine.pending.show(item.id)).resolves.toMatchObject({ status: "open" });
    expect(holder.snapshot().activity.some((a) => a.id === `act-${id}`)).toBe(false);
    // The window that holds it approves and sends it, once.
    await holder.answerPending(item.id, { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(holder.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1));
  });

  it("(c) re-checks before it claims: an update landing while the draft's item is added asks the host nothing", async () => {
    const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: "preapproved" } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    const add = engine.pending.add.bind(engine.pending);
    let flipped = false;
    vi.spyOn(engine.pending, "add").mockImplementation(async (item) => {
      const added = await add(item);
      // Once, while the draft's own item is added (the gate files its re-pair request this way too).
      if (item.draftId === id && !flipped) {
        flipped = true;
        engine.setPairingScenario("updated");
        await leftGate(core);
      }
      return added;
    });
    const claim = vi.spyOn(engine.pending, "carry");
    await expect(core.send(id)).resolves.toBe("refused");
    expect(claim).not.toHaveBeenCalled();
    expect(core.snapshot().activity.some((a) => a.id === `act-${id}`)).toBe(false);
  });

  it("(c) re-checks right before it sends: an update landing while a claim is in flight sends nothing", async () => {
    const { engine, core } = make({ seed: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    // The host grants the claim, and then the update lands before the core sends.
    const carry = engine.pending.carry.bind(engine.pending);
    let claimed: Promise<PendingCall> | undefined;
    vi.spyOn(engine.pending, "carry").mockImplementation((itemId) => {
      claimed ??= (async () => {
        const claim = await carry(itemId);
        engine.setPairingScenario("updated");
        await leftGate(core);
        return claim;
      })();
      return claimed;
    });
    await engine.pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(claimed).toBeDefined());
    await expect(claimed).resolves.toMatchObject({ ok: true });
    // The core goes on from the granted claim; give it its turn before looking.
    await new Promise((r) => setTimeout(r, 30));
    await core.markPendingSeen();
    expect(core.snapshot().activity.some((a) => a.id === "act-pnd-seed-absent-write")).toBe(false);
    // The host hears it never went: reopened for a fresh confirm, the approval kept as previous.
    await expect(engine.pending.show("pnd-seed-absent-write")).resolves.toMatchObject({
      status: "open",
      delivery: "Not sent: this device isn't confirmed",
      reopened: { reason: "not_sent", previous: { answeredDevice: OTHER_DEVICE } },
    });
    expect(staleLine(core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")!, () => "")).toBe("Not sent: this device wasn't confirmed · confirm to send now");

    // Re-paired, the person's fresh Approve sends it exactly once.
    vi.mocked(engine.pending.carry).mockRestore();
    await engine.decideOwnPairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await core.answerPending("pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    await vi.waitFor(() => expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1));
    await core.markPendingSeen();
    await new Promise((r) => setTimeout(r, 30));
    expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1);
  });

  it("(c) keeps a draft this device claimed but couldn't send while the host hasn't taken the report, and never drops it as its own 'already carried'", async () => {
    const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: "preapproved" } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    const id = await core.createDraft({ origin: "widget", connector: SLACK, destination: "#dev", body: "CI is green.", context: "" });
    const carry = engine.pending.carry.bind(engine.pending);
    vi.spyOn(engine.pending, "carry").mockImplementation(async (itemId, auto) => {
      const claim = await carry(itemId, auto);
      engine.setPairingScenario("updated");
      await leftGate(core);
      return claim;
    });
    // The host doesn't take the report the first time.
    const report = vi.spyOn(engine.pending, "carryFailed").mockRejectedValueOnce(new Error("rlxd unavailable"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(core.send(id)).resolves.toBe("refused");
    await core.markPendingSeen();
    // The host still holds this device's claim; the draft stays, unsent, and the report goes again.
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(core.snapshot().drafts.find((d) => d.id === id)?.status).toBe("pending");
    const item = core.snapshot().pending.find((i) => i.draftId === id)!;
    await vi.waitFor(async () => expect(await engine.pending.show(item.id)).toMatchObject({ reopened: { reason: "not_sent" } }));
    quiet.mockRestore();
    vi.mocked(engine.pending.carry).mockRestore();
    await engine.decideOwnPairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.send(id)).resolves.toBe("sent");
    expect(core.snapshot().activity.filter((a) => a.id === `act-${id}`)).toHaveLength(1);
  });

  it("(c) the host refuses the gate's withdrawal and claims, a rule's included, from an app that lost the gate role", async () => {
    const { engine, core } = make({ seed: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.draftId === "d-seed-1")?.status).toBe("open"));
    const item = core.snapshot().pending.find((i) => i.draftId === "d-seed-1")!;
    await engine.pending.answerFrom(OTHER_DEVICE, "pnd-seed-absent-write", { kind: "choice", label: APPROVE_CHOICE });
    engine.setPairingScenario("updated");
    await expect(engine.pending.carry("pnd-seed-absent-write")).resolves.toMatchObject({ ok: false, error: "not_gate" });
    await expect(engine.pending.carry(item.id, { rule: "auto" })).resolves.toMatchObject({ ok: false, error: "not_gate" });
    await expect(engine.pending.dismiss(item.id, "Sent by Auto after its 10-second hold")).resolves.toMatchObject({ status: "open" });
    // The person's Discard still works from here: it never sends.
    await expect(engine.pending.dismiss(item.id)).resolves.toMatchObject({ status: "dismissed", dismissedBy: "person" });
  });

  it("(c) a device paired before pins (no pin) re-pairs once", async () => {
    const { engine, core } = make({ devices: [{ device: ME, trust: "unsigned_user", route: "local" }, { device: DESK, trust: "signed", route: "ssh" }] });
    await expect(engine.gate.hello()).resolves.toMatchObject({ error: "not_gate", detail: { reason: "app_changed", pinned: null } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    expect(request(core).rePair).toBe(true);
    await engine.decideOwnPairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)).toEqual(pinned()));
    await expect(engine.gate.hello()).resolves.toMatchObject({ status: "paired", pin: binaryPin(1) });
  });

  it("(d) a signed rlxd answers signature_required: the signature message, and no hash path", async () => {
    const { engine, core } = make({ pairing: "signed", seed: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "signature_required" }));
    await expect(engine.gate.pair()).resolves.toEqual({ error: "not_gate", detail: { reason: "signature_required" } });
    const view = pairingView(pairing(core)!);
    expect(view).toMatchObject({ title: "This build pairs by its signature", ways: [], ask: false });
    expect(JSON.stringify(view)).not.toMatch(/rlxd gate|code|hash/i);
    // No request went anywhere.
    expect(engine.pending.openPairings()).toEqual([]);
    await core.askToPair();
    expect(pairing(core)).toEqual({ state: "signature_required" });
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
  });

  it("(e) on a paired device the request is owner-only and never assumed; the TUI, the CLI and Remote get not_gate; Deny pairs nothing", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    engine.requestPairingElsewhere();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.pairing?.device === NEW_DEVICE)).toBe(true));
    const item = core.snapshot().pending.find((i) => i.pairing?.device === NEW_DEVICE)!;
    expect(item).toMatchObject({
      kind: "approval",
      topic: "pairing",
      ownerOnly: true,
      status: "open",
      text: "New laptop wants to pair · unsigned (weaker)",
      suggested: [{ label: PAIR_APPROVE }, { label: PAIR_DENY }],
      pairing: { device: NEW_DEVICE, trust: "unsigned_user", rePair: false, pin: { kind: "sha256" } },
    });
    // Never assumable, however long it waits.
    expect(canAssume({ ...item, assumeAfter: 0 }, Date.now() + 365 * 86_400_000)).toBe(false);
    engine.advancePendingClock(7 * 86_400_000);
    expect(engine.assumeDue()).toBe(0);

    // Only a paired app device's answer counts; the device it is about can't answer it either.
    const elsewhere: PendingDevice[] = [{ surface: "tui", client: "rlx" }, { surface: "cli", client: "rlx" }, { surface: "remote", name: "Phone" }, { surface: "app", name: "Unpaired laptop" }, { surface: "app", name: NEW_DEVICE }];
    for (const device of elsewhere) {
      await expect(engine.pending.answerFrom(device, item.id, { kind: "choice", label: PAIR_APPROVE })).resolves.toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
    }
    expect(core.snapshot().devices.map((d) => d.device)).not.toContain(NEW_DEVICE);

    // This paired device denies it (gate.pair_answer): nothing is paired.
    const answer = vi.spyOn(engine.gate, "pairAnswer");
    await core.answerPending(item.id, { kind: "choice", label: PAIR_DENY });
    expect(answer).toHaveBeenCalledWith(item.pairing?.requestId, false);
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.id === item.id)?.status).toBe("answered"));
    expect(core.snapshot().devices.map((d) => d.device)).toEqual([ME, DESK]);
    expect(core.snapshot().gateDevices).toEqual([ME, DESK]);
    expect(decidedLine(core.snapshot().pending.find((i) => i.id === item.id)!, core.snapshot().gateDevices)).toBe("Denied on Work laptop");
  });

  it("(e) a TUI Deny is a dismissal that pairs nothing; free text decides nothing; this device's Approve pairs it", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    engine.requestPairingElsewhere();
    await expect(engine.decidePairing("tui", "deny")).resolves.toEqual({ ok: true });
    await core.markPendingSeen();
    expect(core.snapshot().devices.map((d) => d.device)).not.toContain(NEW_DEVICE);

    engine.requestPairingElsewhere();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.pairing?.device === NEW_DEVICE && i.status === "open")).toBe(true));
    const item = core.snapshot().pending.find((i) => i.pairing?.device === NEW_DEVICE && i.status === "open")!;
    await core.answerPending(item.id, { kind: "text", text: "sure" });
    expect(core.snapshot().devices.map((d) => d.device)).not.toContain(NEW_DEVICE);
    await core.answerPending(item.id, { kind: "choice", label: PAIR_APPROVE });
    await vi.waitFor(() => expect(core.snapshot().devices).toContainEqual(expect.objectContaining({ device: NEW_DEVICE, trust: "unsigned_user" })));
    expect(core.snapshot().gateDevices).toContain(NEW_DEVICE);
  });

  it("rlx #713 self_confirm: on one host, a device pinned to the same code can't answer the request; it stays open, and the terminal with the code pairs it", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    // A second copy of this very build on this computer asks to pair: pinned to this device's code.
    engine.requestPairingElsewhere({ sameCode: true });
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.pairing?.device === SAME_CODE_DEVICE && i.status === "open")).toBe(true));
    const item = core.snapshot().pending.find((i) => i.pairing?.device === SAME_CODE_DEVICE)!;
    const requestId = item.pairing?.requestId ?? "";
    expect(item.pairing?.pin).toEqual(binaryPin(1));
    expect(core.snapshot().selfConfirmRefused).toEqual([]);
    // The app knows both pins, so its card offers nothing rlxd would refuse.
    expect(isSameCodeRequest(item, pairing(core))).toBe(true);

    // Neither Approve nor Deny from this device is taken.
    await expect(engine.gate.pairAnswer(requestId, true)).resolves.toEqual({ error: "not_gate", detail: { reason: "self_confirm" } });
    await expect(engine.gate.pairAnswer(requestId, false)).resolves.toEqual({ error: "not_gate", detail: { reason: "self_confirm" } });
    await core.answerPending(item.id, { kind: "choice", label: PAIR_APPROVE });
    expect(core.snapshot().selfConfirmRefused).toEqual([requestId]);
    // The request stays open for the host's CLI; nothing was paired, and nothing says "denied".
    expect(core.snapshot().pending.find((i) => i.id === item.id)?.status).toBe("open");
    expect(core.snapshot().devices.map((d) => d.device)).toEqual([ME, DESK]);
    expect(core.snapshot().gateDevices).not.toContain(SAME_CODE_DEVICE);
    await core.answerPending(item.id, { kind: "choice", label: PAIR_APPROVE });
    expect(core.snapshot().selfConfirmRefused).toEqual([requestId]);

    // A device on another computer (Desk PC, signed) still may; here the user at the host's CLI does, with the code.
    expect(engine.enterPairingCode(attemptCode(1))).toEqual({ ok: true });
    await vi.waitFor(() => expect(core.snapshot().devices).toContainEqual(expect.objectContaining({ device: SAME_CODE_DEVICE, trust: "unsigned_user" })));

    // A request pinned to another code is this device's to answer, as before.
    engine.requestPairingElsewhere();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.pairing?.device === NEW_DEVICE && i.status === "open")).toBe(true));
    const other = core.snapshot().pending.find((i) => i.pairing?.device === NEW_DEVICE && i.status === "open")!;
    expect(isSameCodeRequest(other, pairing(core))).toBe(false);
    await core.answerPending(other.id, { kind: "choice", label: PAIR_APPROVE });
    await vi.waitFor(() => expect(core.snapshot().devices.map((d) => d.device)).toContain(NEW_DEVICE));
    expect(core.snapshot().selfConfirmRefused).toEqual([requestId]);
  });

  it("a protected install (root- or admin-owned) pairs 'unsigned (protected install)' with no pin, and an update doesn't re-pair it", async () => {
    const { engine, core } = make({ install: "protected", pairing: "new", seed: true });
    // rlxd checks its path, owner and mode: no request, no code.
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: "unsigned_protected" }));
    expect(engine.pending.openPairings()).toEqual([]);
    expect(pairingView(pairing(core)!).device).toBe("Work laptop · unsigned (protected install)");
    engine.setPairingScenario("updated");
    await core.markPendingSeen();
    await expect(engine.gate.hello()).resolves.toMatchObject({ status: "paired", trust: "unsigned_protected" });
    expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: "unsigned_protected" });
    expect(engine.pending.openPairings()).toEqual([]);
    await core.approveAndSend("d-seed-1");
    expect(sent(core)).toBe(1);
    // Reinstalled where the user can write: the weaker pin, through a request.
    engine.reinstall("user");
    await core.askToPair();
    expect(request(core)).toMatchObject({ trust: "unsigned_user" });
  });

  it("an unconfirmed device can't unpair anyone; a paired one unpairs a device, and itself waits for the person to ask again", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    await expect(core.unpairDevice(DESK)).resolves.toBe(false);
    await engine.decideOwnPairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.unpairDevice(DESK)).resolves.toBe(true);
    expect(core.snapshot().devices.map((d) => d.device)).toEqual([ME]);
    await expect(core.unpairDevice(ME)).resolves.toBe(true);
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "unpaired" }));
    expect(engine.pending.openPairings()).toEqual([]);
  });

  it("tries a failed first read again, and is read-only until it is read", async () => {
    vi.useFakeTimers();
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    const hello = engine.gate.hello.bind(engine.gate);
    vi.spyOn(engine.gate, "hello").mockRejectedValueOnce(new Error("hello unavailable")).mockImplementation(hello);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    cores.push(core);
    await vi.advanceTimersByTimeAsync(10);
    expect(core.snapshot().pairing).toBeNull();
    expect(isReadOnly(core.snapshot().pairing)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(core.snapshot().pairing).toEqual(pinned());
  });

  it("fails closed when rlxd can't say whether this device is paired", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    vi.spyOn(engine.gate, "hello").mockRejectedValue(new Error("hello unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    cores.push(core);
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    await core.approveAndSend("d-seed-1");
    expect(sent(core)).toBe(0);
    expect(core.snapshot().pairing).toBeNull();
  });
});

describe("FakeGate: every not_gate reason rlxd gives on the pairing wire", () => {
  const ready = async (options: FakeEngineOptions = { pairing: "new" }) => {
    const made = make(options);
    await vi.waitFor(() => expect(pairing(made.core)?.state).toBe("pending"));
    return made;
  };

  it("denied: a paired device's Deny ends the wait; nothing is paired, and the app can ask again", async () => {
    const { engine, core } = await ready();
    await engine.decideOwnPairing("device", "deny");
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "denied" }));
    expect(pairingView(pairing(core)!)).toMatchObject({ title: "Not paired", ask: true });
    expect(core.snapshot().devices.map((d) => d.device)).not.toContain(ME);
    await core.askToPair();
    expect(pairing(core)?.state).toBe("pending");
  });

  it("expired: the request runs out; nothing is paired", async () => {
    const { engine, core } = await ready();
    expect(engine.expireOwnPairing()).toBe(true);
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "expired" }));
    expect(pairingView(pairing(core)!)).toMatchObject({ title: "The request expired", ask: true });
  });

  it(`wrong_code: each wrong code at rlxd gate approve says how many tries are left; too_many_tries after ${HOST_TRIES}`, async () => {
    const { engine, core } = await ready();
    for (let left = HOST_TRIES - 1; left > 0; left -= 1) expect(engine.enterOwnPairingCode("0000-0000")).toEqual({ ok: false, error: "wrong_code", triesLeft: left });
    expect(pairing(core)?.state).toBe("pending");
    expect(engine.enterOwnPairingCode("0000-0000")).toEqual({ ok: false, error: "too_many_tries" });
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "too_many_tries" }));
    expect(pairingView(pairing(core)!)).toMatchObject({ title: "Too many wrong codes", ask: true });
  });

  it("app_changed: an update while it waits ends that request, and the app asks again with a new code", async () => {
    const { engine, core } = await ready();
    const first = request(core);
    const wait = engine.gate.pairWait(first.requestId);
    engine.setPairingScenario("updated");
    await expect(wait).resolves.toMatchObject({ error: "not_gate", detail: { reason: "app_changed", now: binaryPin(2) } });
    await vi.waitFor(() => expect(request(core).requestId).not.toBe(first.requestId));
    expect(request(core)).toMatchObject({ pin: binaryPin(2) });
    expect(request(core).code).not.toBe(first.code);
  });

  it("not_the_requester: only the connection that asked may wait on a request; the app shows it calmly, with ask again", async () => {
    const { engine } = make();
    engine.requestPairingElsewhere();
    const other = engine.pending.openPairings()[0]?.pairing?.requestId ?? "";
    await expect(engine.gate.pairWait(other)).resolves.toEqual({ error: "not_gate", detail: { reason: "not_the_requester" } });
    await expect(engine.gate.pairWait("req-unknown")).resolves.toEqual({ error: "not_gate", detail: { reason: "not_the_requester" } });
    expect(pairingView({ state: "not_paired", reason: "not_the_requester" })).toMatchObject({ title: "Not paired", line: "That request was made from another window.", ask: true });
  });

  it("not_the_requester through the core: the wait ends not paired, calmly, and nothing is sent", async () => {
    const { engine, core } = make({ pairing: "new", seed: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
    vi.spyOn(engine.gate, "pairWait").mockResolvedValue({ error: "not_gate", detail: { reason: "not_the_requester" } });
    await core.askToPair();
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "not_the_requester" }));
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    expect(sent(core)).toBe(0);
    expect(pairingView(pairing(core)!)).toMatchObject({ title: "Not paired", line: "That request was made from another window.", ask: true });
  });

  for (const [what, refusal] of [
    ["self_confirm", { error: "not_gate", detail: { reason: "self_confirm" } }],
    ["wrong_code", { error: "not_gate", detail: { reason: "wrong_code", tries_left: 1 } }],
    ["not_found (rlxd lost the request)", { error: "not_found" }],
    ["not_gate with no reason", { error: "not_gate" }],
  ] as const) {
    it(`${what} through the core: not paired, said neutrally (never "denied"), and nothing is sent`, async () => {
      const { engine, core } = make({ pairing: "new", seed: true });
      await vi.waitFor(() => expect(pairing(core)?.state).toBe("pending"));
      vi.spyOn(engine.gate, "pairWait").mockResolvedValue(refusal as never);
      await core.askToPair();
      await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "not_paired", reason: "refused" }));
      expect(pairingView(pairing(core)!)).toMatchObject({ title: "Not paired", line: "Nothing was paired.", ask: true });
      await expect(core.send("d-seed-1")).resolves.toBe("refused");
      expect(sent(core)).toBe(0);
    });
  }

  it("self_confirm: a device can't answer its own request", async () => {
    const { engine } = await ready();
    const own = (await ownItem(engine))?.pairing?.requestId ?? "";
    await expect(engine.gate.pairAnswer(own, true)).resolves.toEqual({ error: "not_gate", detail: { reason: "self_confirm" } });
  });

  it("signature_required: a signed rlxd refuses the unsigned app at hello and at pair", async () => {
    const { engine } = make();
    await expect(engine.gate.hello()).resolves.toMatchObject({ status: "paired" });
    engine.setPairingScenario("signed");
    await expect(engine.gate.pair()).resolves.toEqual({ error: "not_gate", detail: { reason: "signature_required" } });
  });
});
