import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import type { PairingScenario } from "../engine/demo.ts";
import { attemptCode } from "../engine/fake/gate.ts";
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
      await demo.decidePairing("device", "deny");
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
      "On a device that's already paired, in Pending on you",
      `In a terminal, run rlxd gate approve ${request?.requestId ?? ""} Copy and enter ${request?.code ?? ""}`,
    ]);
    expect(within(items[1]!).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy the command"]);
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
