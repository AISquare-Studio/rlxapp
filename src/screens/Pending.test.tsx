import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { SLACK } from "../core/connectors.ts";
import { DeviceStore } from "../core/device.ts";
import { FakeCore } from "../core/fake/FakeCore.ts";
import { MemoryHostStore } from "../core/host.ts";
import { OTHER_DEVICE } from "../engine/fake/pending.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

beforeEach(() => {
  localStorage.clear();
});

/** Shows or hides the window, as closing it to the tray does. */
function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

afterEach(() => {
  setVisibility("visible");
});

/** The app past onboarding, on the seeded fake engine: 7 items open (5 from rlx's sources, a run's question, a draft). */
async function openApp() {
  const services = fakeServices({ settings: { ...DEFAULT_SETTINGS, onboarded: true }, stepMs: 50 });
  render(<App platform={browserPlatform} {...services} />);
  const nav = await screen.findByRole("navigation", { name: "Navigation" });
  await waitFor(() => expect(count()).toBe("7"));
  return { ...services, nav };
}

const pendingLink = (nav: HTMLElement) => within(nav).getByRole("button", { name: /^Pending on you/ });
const count = () => screen.queryByTestId("pending-count")?.textContent ?? null;
const dot = () => screen.queryByTestId("pending-dot");
const osBadge = () => document.documentElement.dataset.osBadge;
const card = (title: string) => screen.queryAllByTestId("pending-card").find((c) => within(c).queryByText(title, { selector: "strong" }));
const cardOf = (title: string) => {
  const found = card(title);
  if (!found) throw new Error(`no open card "${title}"`);
  return found;
};

async function openPending(nav: HTMLElement) {
  fireEvent.click(pendingLink(nav));
  await screen.findByRole("heading", { level: 1, name: "Pending on you" });
}

function answeredRows(): HTMLElement[] {
  const fold = screen.getByTestId("pending-answered");
  if (!fold.hasAttribute("open")) fireEvent.click(within(fold).getByText(/^Answered ·/));
  return within(fold).getAllByTestId("answered-row");
}

describe("Pending on you", () => {
  it("a Discard that lands after a rule's send is refused, and says it was already sent under that rule", async () => {
    const { nav, core, engine } = await openApp();
    await openPending(nav);
    const item = core.snapshot().pending.find((i) => i.draftId === "d-seed-1")!;
    const draftCard = cardOf(item.title);
    // Desk PC's Auto claims and sends it at the host before this window has redrawn.
    expect(engine.pending.carryFrom(OTHER_DEVICE, item.id, { rule: "auto" })).toMatchObject({ ok: true });
    fireEvent.click(within(draftCard).getByRole("button", { name: "Discard" }));
    expect(await screen.findByText("Already sent under Auto: a Discard can't recall it.", { selector: ".toast span" })).toBeTruthy();
    // Never filed as discarded: it waits in "Sent for you" for the person's OK.
    const sent = await screen.findByTestId("pending-sent");
    expect(within(sent).getByTestId("sent-line").textContent).toMatch(/^Sent by Auto/);
    expect(screen.queryByText(/Discarded: nothing was sent/)).toBeNull();
    expect(await engine.pending.show(item.id)).toMatchObject({ status: "open", carriedBy: { rule: "auto" } });
  });

  it("counts open items on the rail, and an answer by button or free text leaves Open with its delivery shown", async () => {
    const { nav } = await openApp();
    expect(pendingLink(nav).getAttribute("aria-label")).toMatch(/^Pending on you, 7 open/);
    await openPending(nav);
    expect(screen.getAllByTestId("pending-card")).toHaveLength(7);
    // Each card names who asked, and how long ago.
    expect(within(cardOf("Billing export is blocked")).getByTestId("pending-meta").textContent).toBe("coder-billing · 5 h ago");

    fireEvent.click(within(cardOf("Billing export is blocked")).getByRole("button", { name: "Semicolon" }));
    await waitFor(() => expect(count()).toBe("6"));
    expect(card("Billing export is blocked")).toBeUndefined();

    const board = cardOf("Scheduler date library");
    fireEvent.change(within(board).getByRole("textbox", { name: "Your answer to: Scheduler date library" }), { target: { value: "Temporal, behind a flag" } });
    fireEvent.click(within(board).getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(count()).toBe("5"));
    expect(await screen.findByText("Posted on the board for coder-api", { selector: ".toast span" })).toBeTruthy();

    const rows = answeredRows();
    expect(rows.find((r) => r.textContent?.includes("Temporal, behind a flag"))?.textContent).toMatch(/Posted on the board for coder-api/);
    expect(rows.find((r) => r.textContent?.includes("Semicolon"))?.textContent).toMatch(/Unblocked: coder-billing has your answer/);
  });

  it("shows every answer's free text, and badges owner-only items", async () => {
    const { nav } = await openApp();
    await openPending(nav);
    for (const c of screen.getAllByTestId("pending-card")) expect(within(c).getByRole("textbox")).toBeTruthy();
    for (const title of ["Merge to main", "Permission prompt in tester's pane", "Post in #launch", "To #launch"]) {
      expect(within(cardOf(title)).getByText("Only you can decide")).toBeTruthy();
    }
    expect(within(cardOf("Billing export is blocked")).queryByText("Only you can decide")).toBeNull();
  });

  it("keeps a note on an approval without sending, and sends only on Approve and send", async () => {
    const { nav, core } = await openApp();
    await openPending(nav);
    const write = cardOf("Post in #launch");
    fireEvent.change(within(write).getByRole("textbox", { name: "Note on: Post in #launch" }), { target: { value: "yes, send it" } });
    fireEvent.click(within(write).getByRole("button", { name: "Add note" }));
    expect(await within(write).findByText(/Your note: “yes, send it”. Nothing was sent./)).toBeTruthy();
    expect(count()).toBe("7");
    expect(core.snapshot().activity.some((a) => a.destination === "#launch")).toBe(false);

    fireEvent.click(within(write).getByRole("button", { name: "Approve and send" }));
    await waitFor(() => expect(count()).toBe("6"));
    expect(core.snapshot().activity[0]).toMatchObject({ destination: "#launch", approvedBy: "owner" });
  });

  it("folds a long send to three lines with Show all, so the whole message can be read before approving", async () => {
    const { nav } = await openApp();
    await openPending(nav);
    const write = cardOf("Post in #launch");
    const body = within(write).getByTestId("pending-draft-body");
    expect(body.className).toMatch(/pending-card__body--folded/);
    const toggle = within(write).getByRole("button", { name: "Show all" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(within(write).getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
    expect(body.className).not.toMatch(/folded/);
    expect(body.textContent).toMatch(/slip to next week\.$/);
    // A short send needs no fold.
    expect(within(cardOf("To #launch")).queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("says a draft another window holds isn't on this device, and holds its Approve (it fails closed)", async () => {
    const { nav, engine } = await openApp();
    // Another window on this host holds the draft: its item reaches this one too.
    const other = new FakeCore({ engine, device: new DeviceStore(null), host: new MemoryHostStore() });
    try {
      await other.createDraft({ origin: "widget", connector: SLACK, destination: "#elsewhere", body: "From the other window.", context: "" });
      await waitFor(() => expect(count()).toBe("8"));
      await openPending(nav);
      const away = cardOf("To #elsewhere");
      expect(within(away).getByTestId("pending-draft-away").textContent).toBe("This draft isn't on this device");
      expect(within(away).getByRole<HTMLButtonElement>("button", { name: /^Approve and send/ }).disabled).toBe(true);
      expect(within(away).getByRole<HTMLButtonElement>("button", { name: /^Discard/ }).disabled).toBe(false);
      // This window's own draft has no such line.
      expect(within(cardOf("To #launch")).queryByTestId("pending-draft-away")).toBeNull();
    } finally {
      other.dispose();
    }
  });

  it("offers no Dismiss on an approval: only Approve or Discard decides a send", async () => {
    const { nav } = await openApp();
    await openPending(nav);
    // A denied write has nothing else to offer; a held draft can be edited in Approvals.
    expect(within(cardOf("Post in #launch")).queryByRole("button", { name: /^More actions/ })).toBeNull();
    fireEvent.click(within(cardOf("To #launch")).getByRole("button", { name: "More actions for To #launch" }));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Edit in Approvals"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // Other items can still be dismissed.
    fireEvent.click(within(cardOf("Billing export is blocked")).getByRole("button", { name: "More actions for Billing export is blocked" }));
    expect(screen.getByRole("menuitem", { name: "Dismiss" })).toBeTruthy();
  });

  it("follows another device's Approve, never the terminal's, and shows who decided in one quiet line", async () => {
    const { nav, core } = await openApp();
    await openPending(nav);
    const demo = (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "More actions for Pending on you" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    // The terminal's Approve gets rlxd's not_gate: nothing changes here.
    demo("Approve in the terminal (demo)");
    expect(await screen.findByText("The terminal was told to approve in rlx.app. Nothing was sent.")).toBeTruthy();
    expect(count()).toBe("7");
    expect(card("Post in #launch")).toBeTruthy();
    expect(core.snapshot().activity.some((a) => a.destination === "#launch")).toBe(false);

    // Another paired app device approves the oldest approval: this app sends it, once.
    demo("Approve on another device (demo)");
    await waitFor(() => expect(count()).toBe("6"));
    expect(card("Post in #launch")).toBeUndefined();
    expect(core.snapshot().activity.filter((a) => a.id === "act-pnd-seed-absent-write")).toHaveLength(1);
    // The terminal discards the next one: nothing is sent, and the held draft goes.
    demo("Discard in the terminal (demo)");
    await waitFor(() => expect(count()).toBe("5"));
    expect(core.snapshot().drafts.some((d) => d.id === "d-seed-1")).toBe(false);
    expect(core.snapshot().activity.some((a) => a.id === "act-d-seed-1")).toBe(false);

    const decided = answeredRows().filter((r) => within(r).queryByTestId("answered-decided"));
    expect(decided.map((r) => [r.querySelector(".answered-row__title")?.textContent, within(r).getByTestId("answered-decided").textContent])).toEqual([
      ["To #launch", "Discarded in the terminal"],
      ["Post in #launch", "Approved on Desk PC"],
    ]);
    // One quiet line each: no answer label and no delivery line beside it.
    for (const row of decided) {
      expect(within(row).queryByTestId("answered-delivery")).toBeNull();
      expect(row.querySelector(".answered-row__answer")).toBeNull();
    }
  });

  it("lists what the manager assumed: Keep confirms it, Change records a new answer and the redo notice", async () => {
    const { nav, core } = await openApp();
    await openPending(nav);
    const assumed = screen.getByTestId("pending-assumed");
    expect(within(assumed).getByText("Squash")).toBeTruthy();
    // Change can be cancelled, leaving the manager's answer as it was.
    fireEvent.click(within(assumed).getByRole("button", { name: "Change" }));
    fireEvent.click(within(assumed).getByRole("button", { name: "Cancel" }));
    expect(within(assumed).getByRole("button", { name: "Keep “Squash”" })).toBeTruthy();
    // Escape leaves Change too.
    fireEvent.click(within(assumed).getByRole("button", { name: "Change" }));
    fireEvent.keyDown(within(assumed).getByRole("textbox"), { key: "Escape" });
    expect(within(assumed).getByRole("button", { name: "Keep “Squash”" })).toBeTruthy();
    fireEvent.click(within(assumed).getByRole("button", { name: "Change" }));
    fireEvent.click(within(assumed).getByRole("button", { name: "Keep them" }));
    await waitFor(() => expect(screen.queryByTestId("pending-assumed")).toBeNull());
    expect(await screen.findByText("The manager will redo the dependent work", { selector: ".toast span" })).toBeTruthy();
    const row = answeredRows().find((r) => r.textContent?.includes("Question in reviewer's pane"));
    expect(row?.textContent).toMatch(/Keep them \(changed from Squash\)/);
    expect(row?.textContent).toMatch(/The manager will redo the dependent work/);
    expect(core.snapshot().pending.find((i) => i.id === "pnd-seed-assumed")).toMatchObject({ changed: true, answeredBy: "person" });
  });

  it("keeps owner-only items open past their time while the manager assumes the safe ones (the demo clock)", async () => {
    const { nav } = await openApp();
    await openPending(nav);
    fireEvent.click(screen.getByRole("button", { name: "More actions for Pending on you" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Skip ahead a day (demo)" }));
    await waitFor(() => expect(count()).toBe("5"));
    const assumed = screen.getByTestId("pending-assumed");
    expect(within(assumed).getAllByTestId("assumed-card").map((c) => c.querySelector("strong")?.textContent)).toEqual(
      expect.arrayContaining(["Scheduler date library", "Billing export is blocked", "Question in reviewer's pane"]),
    );
    // The merge waited 30 hours past its assume time, and still waits: only the owner merges.
    expect(within(cardOf("Merge to main")).getByTestId("pending-meta").textContent).toBe("manager · 2 days ago");
    for (const title of ["Merge to main", "Permission prompt in tester's pane", "Post in #launch", "To #launch"]) {
      expect(card(title)).toBeTruthy();
      expect(within(assumed).queryByText(title)).toBeNull();
    }
  });

  it("hides the badge, the section and the cards with the off switch, and brings them back", async () => {
    const { nav, engine } = await openApp();
    await openPending(nav);
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    const toggle = await screen.findByRole("switch", { name: /^Pending on you/ });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(within(nav).queryByRole("button", { name: /^Pending on you/ })).toBeNull());
    await expect(engine.hostSettings()).resolves.toMatchObject({ pendingOn: false });
    expect(count()).toBeNull();
    expect(osBadge()).toBe("none");
    // The drafts' dot comes back to Approvals, and Home has no Pending line.
    expect(within(nav).getByRole("button", { name: "Approvals, 1 waiting" })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Dashboard" }));
    expect(screen.queryByRole("button", { name: /waiting on you$/ })).toBeNull();
    expect(screen.queryAllByTestId("pending-card")).toHaveLength(0);

    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("switch", { name: /^Pending on you/ }));
    await waitFor(() => expect(count()).toBe("7"));
    await openPending(nav);
    expect(screen.getAllByTestId("pending-card")).toHaveLength(7);
  });

  it("lights the unread dot only for items added while the section is closed, and clears it for good on opening", async () => {
    const { nav, demo } = await openApp();
    // Nothing has been glanced at yet.
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(osBadge()).toBe("dot");
    await openPending(nav);
    await waitFor(() => expect(dot()).toBeNull());
    expect(osBadge()).toBe("none");
    // Added while it's open: no dot.
    act(() => demo?.addPendingItem());
    await waitFor(() => expect(count()).toBe("8"));
    expect(dot()).toBeNull();
    // Leaving without answering anything keeps it clear.
    fireEvent.click(within(nav).getByRole("button", { name: "Dashboard" }));
    expect(dot()).toBeNull();
    // Added while it's closed: the dot.
    act(() => demo?.addPendingItem());
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(pendingLink(nav).getAttribute("aria-label")).toMatch(/new since you looked/);
    // Opened on another device: cleared here too.
    act(() => demo?.openPendingElsewhere());
    await waitFor(() => expect(dot()).toBeNull());
  });

  it("counts nothing as seen while the window is hidden on Pending: the shared marker stays put and the dot lights", async () => {
    const { nav, demo, engine } = await openApp();
    await openPending(nav);
    await waitFor(() => expect(dot()).toBeNull());
    const before = await engine.pending.seen();
    // Closing the window hides it; the app stays in the tray, still on the Pending route.
    setVisibility("hidden");
    act(() => demo?.addPendingItem());
    await waitFor(() => expect(count()).toBe("8"));
    expect(await engine.pending.seen()).toBe(before);
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(osBadge()).toBe("dot");
    // Shown again, the section is on screen: seen, here and on every device.
    setVisibility("visible");
    await waitFor(() => expect(dot()).toBeNull());
    expect(await engine.pending.seen()).toBeGreaterThan(before);
  });

  it("mutes the dot from a right-click on the entry, keeps the list, and unmutes for the next new item", async () => {
    const { nav, demo, engine } = await openApp();
    await openPending(nav);
    fireEvent.click(within(nav).getByRole("button", { name: "Dashboard" }));
    fireEvent.contextMenu(screen.getByTestId("pending-link"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mute" }));
    await waitFor(async () => expect(await engine.hostSettings()).toMatchObject({ pendingMuted: true }));
    act(() => demo?.addPendingItem());
    await waitFor(() => expect(count()).toBe("8"));
    expect(dot()).toBeNull();
    expect(osBadge()).toBe("none");
    expect(pendingLink(nav).getAttribute("aria-label")).toMatch(/muted/);

    // The ⋯ menu has Unmute; the next new item lights the dot again.
    fireEvent.click(within(screen.getByTestId("pending-link")).getByRole("button", { name: "More for Pending on you" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unmute" }));
    act(() => demo?.addPendingItem());
    await waitFor(() => expect(dot()).toBeTruthy());
    expect(osBadge()).toBe("dot");
  });
});
