import { afterEach, describe, expect, it, vi } from "vitest";
import type { PairingDecider } from "../engine/demo.ts";
import { FakeEngine, type FakeEngineOptions } from "../engine/fake/FakeEngine.ts";
import { NEW_DEVICE, attemptCode } from "../engine/fake/gate.ts";
import { OTHER_DEVICE, THIS_DEVICE } from "../engine/fake/pending.ts";
import type { PairStatus } from "../engine/types.ts";
import type { Settings } from "../state/model.ts";
import { SLACK } from "./connectors.ts";
import { DeviceStore } from "./device.ts";
import { FakeCore } from "./fake/FakeCore.ts";
import { HOLD_MS } from "./gate.ts";
import { MemoryHostStore } from "./host.ts";
import { confirmWays, deviceLine, isConfirmed, isReadOnly, pairingRequestText, pairingView, trustWhy } from "./pairing.ts";
import { APPROVE_CHOICE, PAIR_APPROVE, PAIR_DENY, canAssume, decidedLine, type PendingDevice, type PendingItem } from "./pending.ts";

// Pairing this device on an unsigned build (the 2026-11-30 decision, option C), on FakeCore over
// the FakeEngine, whose FakeGate plays rlxd's per-device gate with the unsigned pin (rlx #57).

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
const pairing = (core: FakeCore) => core.snapshot().pairing;
const sent = (core: FakeCore) => core.snapshot().activity.filter((a) => a.id.startsWith("act-d")).length;
const ownRequest = async (engine: FakeEngine) => (await engine.pending.list()).find((i) => i.pairing?.device === ME && i.status === "open");
const UNWEAK = "unsigned (weaker)";
const PROTECTED = "unsigned (protected install)";
const CONFIRM = { code: "K7Q-4MD", tray: false };
/** A waiting state, whatever its attempt's code. */
const waiting = (state: "confirm_pending" | "pin_changed", trust: string = UNWEAK) => ({ state, device: ME, trust, confirm: { code: expect.stringMatching(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/), tray: false } });

/**
 * Everything the app can do about its own pairing, through the core and through its own
 * connection to rlxd. None of it may confirm this device: only outsiders can.
 */
async function tryEverythingFromInside(engine: FakeEngine, core: FakeCore): Promise<void> {
  const own = await ownRequest(engine);
  if (!own) throw new Error("rlxd raised no request for this device");
  await core.askToPair();
  await engine.gate.pair();
  await core.answerPending(own.id, { kind: "choice", label: PAIR_APPROVE });
  await core.answerPending(own.id, { kind: "text", text: "it's me" });
  // The app's own connection answering its own request, as rlxd sees it: refused.
  await expect(engine.pending.answer(own.id, { kind: "choice", label: PAIR_APPROVE })).resolves.toMatchObject({ status: "open" });
  await core.unpairDevice(ME);
  await core.markPendingSeen();
}

describe("pairing's words and rules", () => {
  it("labels an unsigned build 'unsigned (weaker)' everywhere, and never dev mode", () => {
    expect(deviceLine("Work laptop", UNWEAK)).toBe("Work laptop · unsigned (weaker)");
    expect(deviceLine("Desk PC", "signed")).toBe("Desk PC · signed");
    expect(deviceLine("Build box", "dev mode")).toBe("Build box · dev mode");
    expect(pairingRequestText("New laptop", UNWEAK)).toBe("New laptop wants to pair · unsigned (weaker)");
    for (const state of ["confirm_pending", "pin_changed", "paired"] as const) {
      const view = pairingView({ state, device: ME, trust: UNWEAK, confirm: CONFIRM } as PairStatus);
      expect(view.device).toBe("Work laptop · unsigned (weaker)");
      expect(JSON.stringify(view)).not.toMatch(/dev mode/i);
    }
    expect(trustWhy(UNWEAK)).not.toMatch(/dev mode/i);
    // A root- or admin-owned install has no pin: its own label, and no re-pair on update.
    expect(deviceLine("Work laptop", PROTECTED)).toBe("Work laptop · unsigned (protected install)");
    expect(trustWhy(PROTECTED)).toMatch(/Updates don't ask again/);
  });

  it("lists the outside ways (the tray only where rlxd has one), with the attempt's code, and no way in the app to confirm", () => {
    expect(confirmWays(CONFIRM).map((w) => w.id)).toEqual(["device", "terminal"]);
    expect(confirmWays(CONFIRM).find((w) => w.id === "terminal")).toMatchObject({ command: "rlxd gate pair", code: "K7Q-4MD" });
    expect(confirmWays({ ...CONFIRM, tray: true }).map((w) => w.id)).toEqual(["device", "terminal", "notification"]);
    // Every state's view: at most one action, and it only asks again (never confirms).
    const states: PairStatus[] = [
      { state: "unpaired", device: ME },
      { state: "unpaired", device: ME, why: "denied" },
      { state: "unpaired", device: ME, why: "unpaired" },
      { state: "confirm_pending", device: ME, trust: UNWEAK, confirm: CONFIRM },
      { state: "pin_changed", device: ME, trust: UNWEAK, confirm: CONFIRM },
      { state: "pin_refused_signed", device: ME },
      { state: "paired", device: ME, trust: UNWEAK },
    ];
    // Only a denied or unpaired device offers to ask again; only a waiting one lists the ways.
    expect(states.filter((status) => pairingView(status).ask)).toEqual([states[1], states[2]]);
    expect(states.filter((status) => pairingView(status).ways.length).map((status) => status.state)).toEqual(["confirm_pending", "pin_changed"]);
  });

  it("is read-only until paired, failing closed before the first read", () => {
    expect(isConfirmed(null)).toBe(false);
    expect(isReadOnly(null)).toBe(false);
    expect(isConfirmed({ state: "paired", device: ME, trust: UNWEAK })).toBe(true);
    for (const state of ["confirm_pending", "pin_changed"] as const) {
      expect(isConfirmed({ state, device: ME, trust: UNWEAK, confirm: CONFIRM })).toBe(false);
      expect(isReadOnly({ state, device: ME, trust: UNWEAK, confirm: CONFIRM })).toBe(true);
    }
    expect(isReadOnly({ state: "pin_refused_signed", device: ME })).toBe(true);
  });
});

describe("FakeCore: unsigned pairing, confirmed only from outside the app", () => {
  it("(a) an unsigned first pairing goes to confirm_pending, and nothing the app can do confirms it", async () => {
    const { engine, core } = make({ pairing: "new" });
    // The core asks on its own: rlxd has never seen this device.
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("confirm_pending")));
    const own = await ownRequest(engine);
    expect(own).toMatchObject({ kind: "approval", topic: "pairing", ownerOnly: true, text: "Work laptop wants to pair · unsigned (weaker)" });
    // This device never lists its own request, so it never draws its Approve.
    await core.markPendingSeen();
    expect(core.snapshot().pending.some((i) => i.pairing)).toBe(false);

    await tryEverythingFromInside(engine, core);
    expect(pairing(core)).toEqual(waiting("confirm_pending"));
    expect(core.snapshot().gateDevices).not.toContain(ME);
    expect((await ownRequest(engine))?.status).toBe("open");

    // The core's pairing calls only ask, or unpair: none of its methods confirms a pairing.
    const calls = Object.getOwnPropertyNames(FakeCore.prototype).filter((name) => /pair/i.test(name) && !/^(readGate|pairedNow)$/.test(name));
    expect(calls.sort()).toEqual(["askToPair", "unpairDevice"]);
  });

  it("(a) sends nothing while it waits: no send, no approval, no answer, no message", async () => {
    const { engine, core } = make({ pairing: "new", seed: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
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

  for (const from of ["notification", "gate-pair", "device"] as const satisfies readonly PairingDecider[]) {
    it(`(b) a confirm from ${from === "gate-pair" ? "`rlxd gate pair`" : from === "device" ? "a paired device" : "rlxd's notification"} pairs it, 'unsigned (weaker)'`, async () => {
      // rlxd's tray confirms only where rlxd has one (after 0.10.3): on here for that way.
      const { engine, core } = make({ pairing: "new", seed: true, trayConfirm: from === "notification" });
      await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
      const result = await engine.decidePairing(from, "approve");
      expect(result).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: UNWEAK }));
      expect(core.snapshot().devices).toContainEqual(expect.objectContaining({ name: ME, trust: UNWEAK }));
      await vi.waitFor(() => expect(core.snapshot().gateDevices).toContain(ME));
      // Who confirmed it, as every device's Answered fold says.
      const item = (await engine.pending.list()).find((i) => i.pairing?.device === ME);
      expect(decidedLine(item!, [ME, OTHER_DEVICE.name ?? ""])).toBe(
        from === "device" ? "Paired on Desk PC" : from === "notification" ? "Confirmed in rlx's notification" : "Confirmed with rlxd gate pair",
      );
      // Paired: it sends again.
      await core.approveAndSend("d-seed-1");
      expect(sent(core)).toBe(1);
    });
  }

  it("(b) a Deny from a paired device pairs nothing; asking again only asks", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
    await expect(engine.decidePairing("device", "deny")).resolves.toMatchObject({ ok: true, item: { status: "answered", answer: PAIR_DENY } });
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "unpaired", device: ME, why: "denied" }));
    expect(core.snapshot().devices.map((d) => d.name)).not.toContain(ME);
    // A denied device doesn't ask again on its own.
    await core.markPendingSeen();
    expect((await engine.pending.list()).filter((i) => i.pairing?.device === ME && i.status === "open")).toEqual([]);
    await core.askToPair();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
  });

  it("(c) after an update (its binary changed) it is unconfirmed, sends nothing, and re-pairs only through an outside confirm", async () => {
    const { engine, core } = make({ seed: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: UNWEAK }));
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.draftId === "d-seed-1")?.status).toBe("open"));
    const carry = vi.spyOn(engine.pending, "carry");

    engine.setPairingScenario("updated");
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("pin_changed")));
    // Its old credential alone doesn't count: it isn't in the gate role.
    await vi.waitFor(() => expect(core.snapshot().gateDevices).toEqual([OTHER_DEVICE.name]));
    await expect(engine.gate.pair()).resolves.toEqual({ ok: false, error: "pin_changed" });
    // rlxd asked the paired devices (not this one) to confirm it.
    expect(await ownRequest(engine)).toMatchObject({ title: "rlx was updated on Work laptop", text: "Work laptop wants to pair · unsigned (weaker)", pairing: { reason: "updated" } });

    // Nothing goes out: not its own sends, and not a send Desk PC approves meanwhile.
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    await core.approveAndSend("d-seed-1");
    const denied = core.snapshot().pending.find((i) => i.id === "pnd-seed-absent-write")!;
    await engine.pending.answerFrom(OTHER_DEVICE, denied.id, { kind: "choice", label: APPROVE_CHOICE });
    await core.markPendingSeen();
    expect(carry).not.toHaveBeenCalled();
    expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toEqual([]);
    expect(sent(core)).toBe(0);

    await tryEverythingFromInside(engine, core);
    expect(pairing(core)?.state).toBe("pin_changed");

    // The user confirms it at `rlxd gate pair` with this attempt's code: paired again, and the
    // send Desk PC approved meanwhile goes out once.
    const status = pairing(core);
    await expect(engine.decidePairing("gate-pair", "approve")).resolves.toMatchObject({ ok: true });
    expect(status?.state === "pin_changed" && status.confirm.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: UNWEAK }));
    await vi.waitFor(() => expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1));
    expect(carry).toHaveBeenCalledTimes(1);
    await core.markPendingSeen();
    expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1);
  });

  it("(c) an Auto hold that ends while the device is unconfirmed sends nothing; the draft waits again", async () => {
    vi.useFakeTimers();
    const { engine, core } = make({ seed: true }, { sendModes: { [SLACK]: "auto" } });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.send("d-seed-1")).resolves.toBe("held");
    engine.setPairingScenario("updated");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pin_changed"));
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(sent(core)).toBe(0);
    expect(core.snapshot().drafts.find((d) => d.id === "d-seed-1")?.status).toBe("pending");
    // Auto doesn't hold anything new while it's unconfirmed either.
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
  });

  it("(c) a Deny of the re-pair leaves nothing paired, not even the old pin", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    engine.setPairingScenario("updated");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("pin_changed"));
    await engine.decidePairing("gate-pair", "deny");
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "unpaired", device: ME, why: "denied" }));
    expect(core.snapshot().devices.map((d) => d.name)).toEqual([OTHER_DEVICE.name]);
  });

  it("(d) a signed build refuses the hash pin: the signature message, and no hash path", async () => {
    const { engine, core } = make({ pairing: "signed" });
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "pin_refused_signed", device: ME }));
    const view = pairingView(pairing(core)!);
    expect(view).toMatchObject({ title: "This build pairs by its signature", ways: [], ask: false });
    expect(JSON.stringify(view)).not.toMatch(/rlxd gate pair|hash/i);
    // No request went anywhere, and asking again is refused the same way.
    expect(engine.pending.openPairings()).toEqual([]);
    await expect(engine.gate.pair()).resolves.toEqual({ ok: false, error: "pin_refused_signed" });
    await core.askToPair();
    expect(pairing(core)?.state).toBe("pin_refused_signed");
    expect(engine.pending.openPairings()).toEqual([]);
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
  });

  it("(e) on a paired device the request is owner-only and never assumed; the TUI, the CLI and Remote get not_gate; Deny pairs nothing", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    engine.requestPairingElsewhere();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i) => i.pairing?.device === NEW_DEVICE)).toBe(true));
    const request = core.snapshot().pending.find((i) => i.pairing?.device === NEW_DEVICE)!;
    expect(request).toMatchObject({
      kind: "approval",
      topic: "pairing",
      ownerOnly: true,
      status: "open",
      text: "New laptop wants to pair · unsigned (weaker)",
      suggested: [{ label: PAIR_APPROVE }, { label: PAIR_DENY }],
    });
    // Never assumable, however long it waits.
    expect(canAssume({ ...request, assumeAfter: 0 }, Date.now() + 365 * 86_400_000)).toBe(false);
    engine.advancePendingClock(7 * 86_400_000);
    expect(engine.assumeDue()).toBe(0);

    // Only a paired app device's answer counts.
    const elsewhere: PendingDevice[] = [{ surface: "tui", client: "rlx" }, { surface: "cli", client: "rlx" }, { surface: "remote", name: "Phone" }, { surface: "app", name: "Unpaired laptop" }];
    for (const device of elsewhere) {
      await expect(engine.pending.answerFrom(device, request.id, { kind: "choice", label: PAIR_APPROVE })).resolves.toMatchObject({ ok: false, error: "not_gate", item: { status: "open" } });
    }
    // The device being paired can't vouch for itself either.
    await expect(engine.pending.answerFrom({ surface: "app", name: NEW_DEVICE }, request.id, { kind: "choice", label: PAIR_APPROVE })).resolves.toMatchObject({ ok: false, error: "not_gate" });
    await expect(engine.decidePairing("tui", "approve")).resolves.toMatchObject({ ok: false, error: "not_gate" });
    expect(core.snapshot().devices.map((d) => d.name)).not.toContain(NEW_DEVICE);

    // This paired device denies it: nothing is paired.
    await core.answerPending(request.id, { kind: "choice", label: PAIR_DENY });
    await vi.waitFor(() => expect(core.snapshot().pending.find((i) => i.id === request.id)?.status).toBe("answered"));
    expect(core.snapshot().devices.map((d) => d.name)).toEqual([ME, OTHER_DEVICE.name]);
    expect(core.snapshot().gateDevices).toEqual([ME, OTHER_DEVICE.name]);
    expect(decidedLine(core.snapshot().pending.find((i) => i.id === request.id)!, core.snapshot().gateDevices)).toBe("Denied on Work laptop");
    // Free text decides nothing, and a pairing answer never sends anything.
    expect(sent(core)).toBe(0);
  });

  it("(e) a TUI Deny is a dismissal that pairs nothing; this device's Approve pairs it 'unsigned (weaker)'", async () => {
    const { engine, core } = make();
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    engine.requestPairingElsewhere();
    await expect(engine.decidePairing("tui", "deny")).resolves.toMatchObject({ ok: true, item: { status: "dismissed", dismissedBy: "person" } });
    await core.markPendingSeen();
    expect(core.snapshot().devices.map((d) => d.name)).not.toContain(NEW_DEVICE);

    engine.requestPairingElsewhere();
    await vi.waitFor(() => expect(core.snapshot().pending.some((i: PendingItem) => i.pairing?.device === NEW_DEVICE && i.status === "open")).toBe(true));
    const request = core.snapshot().pending.find((i) => i.pairing?.device === NEW_DEVICE && i.status === "open")!;
    await core.answerPending(request.id, { kind: "text", text: "sure" });
    expect(core.snapshot().devices.map((d) => d.name)).not.toContain(NEW_DEVICE);
    await core.answerPending(request.id, { kind: "choice", label: PAIR_APPROVE });
    await vi.waitFor(() => expect(core.snapshot().devices).toContainEqual(expect.objectContaining({ name: NEW_DEVICE, trust: UNWEAK })));
    expect(core.snapshot().gateDevices).toContain(NEW_DEVICE);
  });

  it("an unconfirmed device can't unpair anyone; a paired one unpairs a device, and itself only through the same gate", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
    await expect(core.unpairDevice(OTHER_DEVICE.name ?? "")).resolves.toBe(false);
    await engine.decidePairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
    await expect(core.unpairDevice(OTHER_DEVICE.name ?? "")).resolves.toBe(true);
    expect(core.snapshot().devices.map((d) => d.name)).toEqual([ME]);
    await expect(core.unpairDevice(ME)).resolves.toBe(true);
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "unpaired", device: ME, why: "unpaired" }));
    // Unpaired by the owner: it doesn't ask again on its own.
    expect(engine.pending.openPairings()).toEqual([]);
  });

  it("the terminal confirm needs this attempt's code: a wrong one pairs nothing, and every attempt gets a new one", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("confirm_pending")));
    const first = pairing(core);
    const code = first?.state === "confirm_pending" ? first.confirm.code : "";
    expect(code).toBe(attemptCode(1));
    expect(engine.gate.confirmAtTerminal("AAA-AAA")).toMatchObject({ ok: false, error: "bad_answer" });
    await core.markPendingSeen();
    expect(pairing(core)?.state).toBe("confirm_pending");
    // Denied at the terminal, then asked again: a new attempt, a new code.
    expect(engine.gate.confirmAtTerminal("", "deny")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(pairing(core)).toMatchObject({ state: "unpaired", why: "denied" }));
    await core.askToPair();
    const second = pairing(core);
    expect(second?.state === "confirm_pending" && second.confirm.code).not.toBe(code);
    expect(engine.gate.confirmAtTerminal(code)).toMatchObject({ ok: false, error: "bad_answer" });
    const fresh = second?.state === "confirm_pending" ? second.confirm.code : "";
    expect(engine.gate.confirmAtTerminal(fresh)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
  });

  it("rlxd's tray confirms only where rlxd says it has one (off by default)", async () => {
    const { engine, core } = make({ pairing: "new" });
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("confirm_pending"));
    expect(pairingView(pairing(core)!).ways.map((w) => w.id)).toEqual(["device", "terminal"]);
    await expect(engine.decidePairing("notification", "approve")).resolves.toBeNull();
    expect(pairing(core)?.state).toBe("confirm_pending");
    engine.setTrayConfirm(true);
    await vi.waitFor(() => expect(pairingView(pairing(core)!).ways.map((w) => w.id)).toEqual(["device", "terminal", "notification"]));
    await engine.decidePairing("notification", "approve");
    await vi.waitFor(() => expect(pairing(core)?.state).toBe("paired"));
  });

  it("a protected install (root- or admin-owned) pairs 'unsigned (protected install)' through the same outside confirm, and an update doesn't re-pair it", async () => {
    const { engine, core } = make({ install: "protected", pairing: "new", seed: true });
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("confirm_pending", PROTECTED)));
    expect(await ownRequest(engine)).toMatchObject({ text: "Work laptop wants to pair · unsigned (protected install)" });
    await tryEverythingFromInside(engine, core);
    expect(pairing(core)?.state).toBe("confirm_pending");
    await engine.decidePairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: PROTECTED }));
    expect(core.snapshot().devices).toContainEqual(expect.objectContaining({ name: ME, trust: PROTECTED }));
    // An update: no pin, so nothing to re-pair. It stays paired, in the gate role, and sends.
    engine.setPairingScenario("updated");
    await core.markPendingSeen();
    expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: PROTECTED });
    expect(engine.pending.openPairings()).toEqual([]);
    expect(core.snapshot().gateDevices).toContain(ME);
    await core.approveAndSend("d-seed-1");
    expect(sent(core)).toBe(1);
    // A user-writable install of the same app is the weaker pin, and an update re-pairs it.
    engine.reinstall("user");
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("confirm_pending")));
    await engine.decidePairing("device", "approve");
    await vi.waitFor(() => expect(pairing(core)).toEqual({ state: "paired", device: ME, trust: UNWEAK }));
    engine.setPairingScenario("updated");
    await vi.waitFor(() => expect(pairing(core)).toEqual(waiting("pin_changed")));
  });

  it("fails closed when rlxd can't say whether this device is paired", async () => {
    const engine = new FakeEngine({ stepMs: 5, seed: false });
    vi.spyOn(engine.gate, "status").mockRejectedValue(new Error("gate.status unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const core = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    cores.push(core);
    await expect(core.send("d-seed-1")).resolves.toBe("refused");
    await core.approveAndSend("d-seed-1");
    expect(sent(core)).toBe(0);
    expect(core.snapshot().pairing).toBeNull();
  });
});
