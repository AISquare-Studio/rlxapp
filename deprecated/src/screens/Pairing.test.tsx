import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import type { PairingScenario } from "../engine/demo.ts";
import { FakeGate, NEW_DEVICE, SAME_CODE_DEVICE, attemptCode } from "../engine/fake/gate.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

beforeEach(() => {
  localStorage.clear();
});

/** The app past onboarding, with this device in a pairing scenario. */
async function openApp(pairing?: PairingScenario) {
  const services = fakeServices({ settings: { ...DEFAULT_SETTINGS, onboarded: true }, stepMs: 50, pairing });
  render(<App platform={browserPlatform} {...services} />);
  const nav = await screen.findByRole("navigation", { name: "Navigation" });
  return { ...services, nav };
}

/** Words a control that confirms or vouches for this device would use. */
const CONFIRMING = /confirm|approve|accept|allow|trust|verify|vouch|it'?s me|\byes\b|pair (it|now|this)/i;

const controlsIn = (region: HTMLElement) =>
  [...region.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary, [role=button], [role=menuitem], [role=switch], [role=checkbox]")];

describe("the pairing view", () => {
  for (const scenario of ["new", "updated", "signed"] as const) {
    it(`(${scenario}) has no control that confirms this device's own pairing, and pressing every one leaves it unpaired`, async () => {
      const { core } = await openApp(scenario);
      const view = await screen.findByTestId("pairing-body");
      const waiting = view.dataset.state;
      expect(waiting).not.toBe("paired");
      const region = screen.getByTestId("pairing-view");
      for (const control of controlsIn(region)) {
        expect(control.getAttribute("aria-label") ?? control.textContent ?? "").not.toMatch(CONFIRMING);
        fireEvent.click(control);
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(core.snapshot().pairing?.state).toBe(waiting);
      // The read-only line opens it again from anywhere.
      expect(screen.getByTestId("read-only-status").textContent).toMatch(/Read-only until paired/);
    });
  }

  it("after a Deny, its one action asks again, and asking only waits for an outside confirm", async () => {
    const { core, demo } = await openApp("new");
    await waitFor(() => expect(screen.getByTestId("pairing-body").dataset.state).toBe("pending"));
    await act(async () => {
      await demo.decideOwnPairing("device", "deny");
    });
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Not paired"));
    const region = screen.getByTestId("pairing-view");
    expect(within(region).getAllByRole("button").map((b) => b.textContent)).toEqual(["Ask to pair again"]);
    fireEvent.click(within(region).getByRole("button", { name: "Ask to pair again" }));
    await waitFor(() => expect(core.snapshot().pairing?.state).toBe("pending"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Confirm this device");
  });

  it("shows the request's code and the command to enter it at, with Copy for the command only", async () => {
    const { core } = await openApp("updated");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("rlx was updated · confirm it's still you"));
    expect(screen.getByTestId("pairing-device").textContent).toBe("Work laptop · unsigned (weaker)");
    const pairing = core.snapshot().pairing;
    const request = pairing?.state === "pending" ? pairing.request : null;
    // The code shown is the engine's for this attempt.
    expect(screen.getByTestId("pairing-code").textContent).toBe(request?.code);
    expect(request?.code).toBe(attemptCode(1));
    const items = within(screen.getByTestId("pairing-ways")).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      `On this computer: in a terminal, run rlxd gate approve ${request?.requestId ?? ""} Copy and enter ${request?.code ?? ""}`,
      "From another computer: on a paired device, in Pending on you",
    ]);
    expect(within(items[0]!).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy the command"]);
  });

  it("a new attempt replaces the code it shows", async () => {
    const { core } = await openApp("new");
    await waitFor(() => expect(screen.getByTestId("pairing-code").textContent).toBe(attemptCode(1)));
    await act(async () => {
      await core.askToPair();
    });
    expect(screen.getByTestId("pairing-code").textContent).toBe(attemptCode(2));
  });

  it("(signed) says it pairs by its signature, with no hash path and nothing to press but Why", async () => {
    await openApp("signed");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("This build pairs by its signature"));
    const region = screen.getByTestId("pairing-view");
    expect(region.textContent).not.toMatch(/rlxd gate|code/);
    expect(screen.queryByTestId("pairing-ways")).toBeNull();
    expect(within(region).queryAllByRole("button")).toEqual([]);
  });
});

describe("a window without DemoControls, as a build on a real engine has", () => {
  /** Presses every enabled control in a region once, menus' items too as their menus open. */
  async function pressEverything(region: () => HTMLElement | null): Promise<number> {
    const pressed = new Set<HTMLElement>();
    for (let round = 0; round < 6; round += 1) {
      const where = region();
      if (!where) break;
      const next = controlsIn(where).filter((c) => !pressed.has(c) && !(c as HTMLButtonElement).disabled);
      if (!next.length) break;
      for (const control of next) {
        pressed.add(control);
        if (!document.contains(control)) continue;
        fireEvent.click(control);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 5));
        });
      }
    }
    return pressed.size;
  }

  for (const scenario of ["new", "updated"] as const) {
    it(`(${scenario}) has nothing anywhere that confirms this device: every control pressed, it still waits, and no demo item renders`, async () => {
      const services = fakeServices({ settings: { ...DEFAULT_SETTINGS, onboarded: true }, stepMs: 50, pairing: scenario });
      const { demo: _demo, ...withoutDemo } = services;
      render(<App platform={browserPlatform} {...withoutDemo} />);
      const nav = await screen.findByRole("navigation", { name: "Navigation" });
      await waitFor(() => expect(services.core.snapshot().pairing?.state).toBe("pending"));
      const main = () => document.querySelector<HTMLElement>("main");

      // The pairing view, Pending with its cards and ⋯, and Settings › Devices with its ⋯.
      expect(await pressEverything(() => screen.queryByTestId("pairing-view"))).toBeGreaterThan(0);
      fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
      await screen.findByRole("heading", { name: "Waiting on you" });
      expect(await pressEverything(main)).toBeGreaterThan(5);
      fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
      await screen.findByTestId("device-list");
      expect(await pressEverything(() => document.getElementById("devices"))).toBeGreaterThan(0);

      await new Promise((r) => setTimeout(r, 100));
      expect(services.core.snapshot().pairing?.state).toBe("pending");
      expect(services.engine.gate.names()).not.toContain("Work laptop");
      expect(document.body.textContent).not.toMatch(/\(demo\)/);
      expect(screen.queryByRole("button", { name: "More for Devices" })).toBeNull();
      expect(screen.queryByRole("button", { name: "More actions for Pending on you" })).toBeNull();
    });
  }
});

describe("Copy", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("writes the command, once, and never the code", async () => {
    const { core } = await openApp("new");
    await waitFor(() => expect(screen.getByTestId("pairing-body").dataset.state).toBe("pending"));
    const pairing = core.snapshot().pairing;
    const request = pairing?.state === "pending" ? pairing.request : null;
    fireEvent.click(screen.getByRole("button", { name: "Copy the command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(`rlxd gate approve ${request?.requestId ?? ""}`);
    for (const [text] of writeText.mock.calls) expect(text).not.toContain(request?.code ?? "no code");
  });
});

describe("the review's smaller points", () => {
  it("an updated device's line keeps its trust label while it asks again", async () => {
    const services = fakeServices({ settings: { ...DEFAULT_SETTINGS, onboarded: true }, stepMs: 50, pairing: "updated" });
    // rlx hasn't answered the re-pair yet: the device stays in app_changed.
    services.engine.gate.pair = () => new Promise(() => {});
    render(<App platform={browserPlatform} {...services} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    await waitFor(() => expect(services.core.snapshot().pairing?.state).toBe("app_changed"));
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(screen.getAllByTestId("device-line")[0]?.textContent).toBe("Work laptop · unsigned (weaker) · updated"));
  });

  it("says so, quietly, when rlx refuses this device's answer to another device's request", async () => {
    const { engine, nav } = await openApp();
    engine.requestPairingElsewhere();
    fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
    const card = await waitFor(() => {
      const found = screen.getAllByTestId("pending-card").find((c) => c.textContent?.includes(`${NEW_DEVICE} wants to pair`));
      if (!found) throw new Error("no request card yet");
      return found;
    });
    // This device lost the gate role between the render and the click.
    engine.gate.pairAnswer = () => Promise.resolve({ error: "not_gate" });
    fireEvent.click(within(card).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText("That answer wasn't taken: this device can't decide pairings right now. Nothing was paired.")).toBeTruthy());
    expect(engine.gate.names()).not.toContain(NEW_DEVICE);
  });

  it("rlx #713 self_confirm: a copy of rlx on this computer asks; the card offers no Approve or Deny and says the terminal is the way, calmly", async () => {
    const { engine, nav } = await openApp();
    fireEvent.click(within(nav).getByRole("button", { name: /^Pending on you/ }));
    // The demo case, from Pending's ⋯.
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Pending on you" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "A copy of rlx on this computer asks to pair (demo)" }));
    const card = await waitFor(() => {
      const found = screen.getAllByTestId("pending-card").find((c) => c.textContent?.includes(`${SAME_CODE_DEVICE} wants to pair · unsigned (weaker)`));
      if (!found) throw new Error("no request card yet");
      return found;
    });
    const requestId = engine.pending.openPairings().find((i) => i.pairing?.device === SAME_CODE_DEVICE)?.pairing?.requestId ?? "";
    // The app knows both pins: the card shows the way at once, with nothing to press that rlxd would refuse.
    const line = await within(card).findByTestId("pairing-self-confirm");
    expect(line.textContent).toBe(
      `This device runs the same rlx as ${SAME_CODE_DEVICE}, so it can't confirm it. On this computer, run rlxd gate approve ${requestId} in a terminal and enter the code ${SAME_CODE_DEVICE} shows.`,
    );
    // Calm: no answers left on the card, no toast, never "denied"; the request stays open, nothing is paired.
    expect(within(card).queryAllByRole("button", { name: /^(Approve|Deny)$/ })).toEqual([]);
    expect(screen.queryByText(/That answer wasn't taken/)).toBeNull();
    expect(card.textContent).not.toMatch(/denied/i);
    expect(engine.pending.openPairings().map((i) => i.pairing?.device)).toContain(SAME_CODE_DEVICE);
    expect(engine.gate.names()).not.toContain(SAME_CODE_DEVICE);
  });

  it("while rlx can't say whether this device is paired, the window is read-only and says it's checking", async () => {
    // The core reads the pairing as it starts: hello fails from the first call.
    const hello = vi.spyOn(FakeGate.prototype, "hello").mockRejectedValue(new Error("hello unavailable"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const services = fakeServices({ settings: { ...DEFAULT_SETTINGS, onboarded: true }, stepMs: 50 });
    render(<App platform={browserPlatform} {...services} />);
    const status = await screen.findByTestId("read-only-status");
    expect(status.textContent).toMatch(/Checking this device…/);
    expect(services.core.snapshot().pairing).toBeNull();
    hello.mockRestore();
    quiet.mockRestore();
  });
});

describe("Settings › Devices", () => {
  it("shows one line per paired device with its trust, Why behind a reveal and Unpair in its ⋯", async () => {
    const { nav } = await openApp();
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(screen.getAllByTestId("device-line").map((l) => l.textContent)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]));
    const mine = screen.getAllByTestId("device-row")[0]!;
    expect(within(mine).getByText("This device")).toBeTruthy();
    const why = within(mine).getByRole("button", { name: "Why" });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    expect(within(mine).getByText(/isn't signed yet/).hidden).toBe(true);
    fireEvent.click(why);
    // Why shows the pin.
    expect(within(mine).getByText(/isn't signed yet/).hidden).toBe(false);
    expect(within(mine).getByText(/isn't signed yet/).textContent).toMatch(/\(cdhash [0-9a-f]{12}\)/);
    expect(within(mine).getByRole("button", { name: "More for Work laptop" })).toBeTruthy();
  });

  it("while this device waits, its line says so and nothing in the list can unpair", async () => {
    const { nav } = await openApp("new");
    await screen.findByTestId("pairing-body");
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(screen.getAllByTestId("device-line")[0]?.textContent).toBe("Work laptop · unsigned (weaker)"));
    expect(screen.getAllByTestId("device-line").map((l) => l.textContent)).toEqual(["Work laptop · unsigned (weaker)", "Desk PC · signed"]);
    const list = screen.getByTestId("device-list");
    expect(list.textContent).toMatch(/Waiting for your confirm/);
    expect(within(list).queryAllByRole("button", { name: /^More for/ })).toEqual([]);
    expect(list.textContent).not.toMatch(/dev mode/i);
  });
});
