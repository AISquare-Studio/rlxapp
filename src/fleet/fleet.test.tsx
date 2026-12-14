/**
 * The fleet shell against the preview's made-up fleet (the Rust core's own tests run the same
 * actions through a fake rlx and a private tmux server, and assert their argv): the sidebar, an
 * agent's terminal, the actions (Stop, Pause and Restart confirm; Resume and Tell don't; Pause only
 * on a live agent, where rlx pauses one agent), Spawn
 * (offered only with its host running; rlx's hint shown as written), fleet.host, and no fleet.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { browserPlatform } from "../platform/index.ts";
import { fakeServices } from "../test/fakeServices.ts";
import { PREVIEW_PTY } from "../terminal/backend.ts";
import type { PreviewFleetOptions } from "./preview.ts";
import { CHECK_PENDING, PAUSE_NEEDS, START_FLEET, TMUX_OWNED, type ActionOutcome } from "./types.ts";
import { COPIED_MS, CopyCommand } from "./FleetScreen.tsx";
import { STARTING_AGAIN, outcomeText, useFleet } from "./context.ts";
import { FleetProvider } from "./FleetProvider.tsx";
import { AppProvider } from "../state/AppProvider.tsx";
import { OS_UNKNOWN_NOTE } from "../screens/Settings.tsx";
import { VERSION_UNKNOWN } from "../shell/Shell.tsx";

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("../test/fakeXterm.ts")).FakeTerminal }));
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("../test/fakeXterm.ts")).FakeAddon }));
vi.mock("@xterm/addon-unicode11", async () => ({ Unicode11Addon: (await import("../test/fakeXterm.ts")).FakeAddon }));

beforeEach(() => {
  localStorage.clear();
});

const APP = "prj_preview_app";

async function open(fleet: PreviewFleetOptions = {}, os?: string | Promise<string>) {
  const services = fakeServices({ fleet, stepMs: 50 });
  const acts = vi.spyOn(services.fleet, "act");
  const setHost = vi.spyOn(services.fleet, "setHost");
  const canPause = vi.spyOn(services.fleet, "canPause");
  const platform = os ? { ...browserPlatform, appInfo: () => browserPlatform.appInfo().then(async (info) => ({ ...info, os: await os })) } : browserPlatform;
  const { unmount } = render(<App platform={platform} {...services} />);
  const nav = await screen.findByRole("navigation", { name: "Navigation" });
  return { services, acts, setHost, canPause, nav, unmount };
}

async function openAgent(nav: HTMLElement, label: string, project?: string) {
  const list = project ? await within(nav).findByRole("list", { name: `${project}'s agents` }) : nav;
  fireEvent.click(await within(list).findByRole("button", { name: new RegExp(`^${label}:`) }));
  expect(await screen.findByRole("heading", { level: 1, name: label })).toBeTruthy();
}

function menu(label: string, item: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

describe("the sidebar", () => {
  it("lists the projects with agents, their agents with state chips, and the live count", async () => {
    const { nav } = await open();
    const projects = within(nav).getByRole("list", { name: "Projects" });
    const app = await within(projects).findByRole("list", { name: "demo-app's agents" });
    const rows = within(app).getAllByTestId("fleet-agent").map((row) => row.textContent);
    expect(rows).toEqual(["manager Waiting#1", "coder-login Working#2", "tester-login Needs you#3", "reviewer-pricing Paused#1", "reviewerrlxd Working#2"].map((t) => t.replace(" ", "")));
    expect(within(projects).getByRole("button", { name: "demo-api: 1 live, 1 limited" })).toBeTruthy();
    expect(within(projects).getByRole("button", { name: "demo-app: 4 live, 1 needs you" })).toBeTruthy();
    // A project without agents waits behind "more".
    expect(within(projects).queryByRole("button", { name: /^demo-site:/ })).toBeNull();
    expect(within(nav).getByTestId("live-count").textContent).toBe("5 live");
    fireEvent.click(within(nav).getByRole("button", { name: /1 more project without agents/ }));
    expect(within(projects).getByRole("button", { name: /^demo-site:/ })).toBeTruthy();
  });

  it("opens an agent's terminal when it is selected, and says why when it has none", async () => {
    const { nav } = await open();
    await openAgent(nav, "coder-login");
    const deck = await screen.findByTestId("terminal-deck");
    expect(await within(deck).findByTestId("terminal-view")).toBeTruthy();
    expect(screen.getByTestId("agent-facts").textContent).toContain("Working");
    await openAgent(nav, "reviewer-pricing");
    expect(within(await screen.findByTestId("terminal-deck")).getByText(/is paused: no pane until it resumes/)).toBeTruthy();
  });

  it("marks an agent on rlxd, in its row and its header; tmux, the default, only in the header", async () => {
    const { nav } = await open();
    const rlxd = await within(nav).findByRole("button", { name: /^reviewer: Working, reviewer, account #2, on rlxd$/ });
    expect(within(rlxd).getByTitle("Runs in rlxd").textContent).toBe("rlxd");
    expect(within(nav).getAllByTitle("Runs in rlxd")).toHaveLength(1);
    expect(within(nav).queryByTitle("Runs in tmux")).toBeNull();
    await openAgent(nav, "reviewer");
    expect(within(screen.getByTestId("agent-facts")).getByTitle("Runs in rlxd").textContent).toBe("rlxd");
    await openAgent(nav, "coder-login");
    expect(within(screen.getByTestId("agent-facts")).getByTitle("Runs in tmux").textContent).toBe("tmux");
  });

  it("opens each agent through its own host's target: the rlxd PTY by its id, the tmux pane by its id", async () => {
    const { nav, services } = await open();
    const opened = vi.spyOn(services.fleet.terminals, "open");
    await openAgent(nav, "reviewer");
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    expect(opened.mock.calls[0]?.[0]).toEqual({ host: "rlxd", ptyId: PREVIEW_PTY });
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
    expect(opened.mock.calls[1]?.[0]).toEqual({ host: "tmux", socket: "preview", paneId: "%2" });
  });
});

/** The ⋯ menu's items for the open agent, closed again after. */
function menuItems(label: string): string[] {
  fireEvent.click(screen.getByRole("button", { name: `${label} actions` }));
  const items = screen.getAllByRole("menuitem").map((item) => item.textContent ?? "");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  return items;
}

const toastTexts = () => [...document.querySelectorAll(".toast--error")].map((t) => t.textContent);

describe("Pause: one agent, where rlx pauses one", () => {
  it("confirms with what it keeps, then asks rlx to pause that one agent; the row comes back paused, with Resume", async () => {
    const { nav, acts } = await open();
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(menuItems("coder-login")).toContain("Pause…"));
    menu("coder-login actions", "Pause…");
    const dialog = screen.getByRole("dialog", { name: "Pause coder-login?" });
    expect(dialog.textContent).toContain("Its process exits; its label, task, worktree and session are kept. Resume starts it again.");
    expect(within(dialog).getByText("rlx fleet pause coder-login")).toBeTruthy();
    expect(acts).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(acts).not.toHaveBeenCalled();
    menu("coder-login actions", "Pause…");
    fireEvent.click(within(screen.getByRole("dialog", { name: "Pause coder-login?" })).getByRole("button", { name: "Pause coder-login" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "pause", project: APP, label: "coder-login" }));
    expect(acts).toHaveBeenCalledTimes(1);
    // Paused: Resume (fleet restart) is its action now, and Pause is gone from its menu.
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(menuItems("coder-login")).not.toContain("Pause…");
  });

  it("shows only on a live agent: working, waiting, needing you or limited; never paused or exited", async () => {
    const { nav } = await open();
    // Working (on tmux and on rlxd), waiting, needing you, limited.
    for (const [label, project] of [
      ["coder-login", "demo-app"],
      ["reviewer", "demo-app"],
      ["manager", "demo-app"],
      ["tester-login", "demo-app"],
      ["manager", "demo-api"],
    ] as const) {
      await openAgent(nav, label, project);
      await waitFor(() => expect(menuItems(label)).toContain("Pause…"));
    }
    await openAgent(nav, "reviewer-pricing");
    expect(menuItems("reviewer-pricing")).toEqual(["Stop…"]);
    await openAgent(nav, "coder-rate-limit");
    expect(menuItems("coder-rate-limit")).toEqual(["Stop…"]);
  });

  it("is asked of rlx once, when a live agent's actions first show; where rlx can't pause one agent there is none", async () => {
    const { nav, canPause } = await open({ pause: false });
    expect(canPause).not.toHaveBeenCalled();
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(canPause).toHaveBeenCalledTimes(1));
    expect(menuItems("coder-login")).toEqual(["Stop…", "Restart…"]);
    await openAgent(nav, "tester-login");
    await openAgent(nav, "reviewer");
    expect(menuItems("reviewer")).not.toContain("Pause…");
    expect(canPause).toHaveBeenCalledTimes(1);
    // Never a fleet's pause: the project's menu has none either.
    fireEvent.click(within(nav).getByRole("button", { name: "demo-app actions" }));
    expect(screen.getByRole("menuitem", { name: "Board" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /pause/i })).toBeNull();
  });

  it("isn't offered while rlx hasn't said whether it pauses one agent", async () => {
    const { nav, canPause } = await open();
    let said!: (yes: boolean) => void;
    canPause.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          said = resolve;
        }),
    );
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(canPause).toHaveBeenCalledTimes(1));
    // Asked, not answered: no Pause yet.
    expect(menuItems("coder-login")).toEqual(["Stop…", "Restart…"]);
    await act(async () => {
      said(true);
    });
    await waitFor(() => expect(menuItems("coder-login")).toEqual(["Pause…", "Stop…", "Restart…"]));
  });

  it("asks once however many live agents show", async () => {
    const { nav, canPause } = await open();
    for (const label of ["coder-login", "manager", "tester-login", "reviewer", "coder-login"]) await openAgent(nav, label, "demo-app");
    await waitFor(() => expect(menuItems("coder-login")).toContain("Pause…"));
    expect(canPause).toHaveBeenCalledTimes(1);
  });

  it("a pause rlx read as a usage error (exit 2) hides Pause for the run and says which rlx it needs", async () => {
    const { nav, acts } = await open({ pauseExit2: true });
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(menuItems("coder-login")).toContain("Pause…"));
    menu("coder-login actions", "Pause…");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause coder-login" }));
    });
    expect(acts).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toastTexts()).toEqual([PAUSE_NEEDS]));
    expect(menuItems("coder-login")).not.toContain("Pause…");
    await openAgent(nav, "tester-login");
    expect(menuItems("tester-login")).not.toContain("Pause…");
    expect(acts).toHaveBeenCalledTimes(1);
  });

  it("is gated as Stop is: with the fleet's tmux server down it still goes (it starts nothing), while Restart waits", async () => {
    const { nav, acts } = await open({ server: false });
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(menuItems("coder-login")).toContain("Pause…"));
    fireEvent.click(screen.getByRole("button", { name: "coder-login actions" }));
    const state = (name: string) => (screen.getByRole("menuitem", { name }) as HTMLButtonElement).disabled;
    expect([state("Pause…"), state("Stop…"), state("Restart…")]).toEqual([false, false, true]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Pause…" }));
    fireEvent.click(screen.getByRole("button", { name: "Pause coder-login" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "pause", project: APP, label: "coder-login" }));
  });

  it("shows rlx's refusal as rlx wrote it: its code, its words and its hint", async () => {
    const refusal = { error: "fleet_unavailable", detail: "tmux isn't on PATH", hint: "Install tmux, then try again." };
    const { nav } = await open({ pauseRefusal: refusal });
    await openAgent(nav, "coder-login");
    await waitFor(() => expect(menuItems("coder-login")).toContain("Pause…"));
    menu("coder-login actions", "Pause…");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause coder-login" }));
    });
    await waitFor(() => expect(toastTexts()).toEqual(["fleet_unavailable: tmux isn't on PATH — Install tmux, then try again."]));
    // A refusal is rlx's answer, not an rlx without pause: Pause stays.
    expect(menuItems("coder-login")).toContain("Pause…");
  });
});

describe("an agent's actions", () => {
  it("Stop confirms (with Force), and only then asks rlx", async () => {
    const { nav, acts } = await open();
    await openAgent(nav, "coder-login");
    menu("coder-login actions", "Stop…");
    const dialog = screen.getByRole("dialog", { name: "Stop coder-login?" });
    expect(acts).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop coder-login" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "stop", project: APP, label: "coder-login", force: true }));
  });

  it("Restart confirms; Tell sends at once, with no confirm", async () => {
    const { nav, acts } = await open();
    await openAgent(nav, "coder-login");
    menu("coder-login actions", "Restart…");
    const dialog = screen.getByRole("dialog", { name: "Restart coder-login?" });
    expect(acts).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Restart coder-login" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "restart", project: APP, label: "coder-login" }));

    fireEvent.click(screen.getByRole("button", { name: "Tell…" }));
    const tell = screen.getByRole("dialog", { name: "Tell coder-login" });
    fireEvent.change(within(tell).getByRole("textbox"), { target: { value: "run the tests again" } });
    fireEvent.click(within(tell).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(acts).toHaveBeenLastCalledWith({ kind: "tell", project: APP, label: "coder-login", text: "run the tests again" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Resume goes at once, with no confirm", async () => {
    const { nav, acts } = await open();
    await openAgent(nav, "reviewer-pricing");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "resume", project: APP, label: "reviewer-pricing" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("starts nothing while the host is down: Restart and Resume wait, and say how to start the fleet", async () => {
    const { nav, acts } = await open({ server: false });
    await openAgent(nav, "reviewer-pricing");
    const resume = screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    expect(screen.getByTestId("start-gate").textContent).toBe(START_FLEET);
    fireEvent.click(resume);
    expect(acts).not.toHaveBeenCalled();
  });

  it("Restart and Resume go by the agent's own host: a tmux agent waits for tmux even when new agents start in rlxd; an rlxd agent doesn't", async () => {
    const { nav, acts } = await open({ server: false, host: { state: "set", value: "rlxd" } });
    // A paused tmux agent: rlx would resume it on tmux, so it waits for the fleet's server.
    await openAgent(nav, "reviewer-pricing");
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("start-gate").textContent).toBe(START_FLEET);
    // An exited tmux agent: the same for Restart.
    await openAgent(nav, "coder-rate-limit");
    expect((screen.getByRole("button", { name: "Restart…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(acts).not.toHaveBeenCalled();
    // An agent on rlxd: rlx starts rlxd detached from its caller, so Restart goes.
    await openAgent(nav, "reviewer");
    fireEvent.click(screen.getByRole("button", { name: "reviewer actions" }));
    const restart = screen.getByRole("menuitem", { name: "Restart…" });
    expect(restart.getAttribute("aria-disabled")).not.toBe("true");
    expect((restart as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(restart);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart reviewer" }));
    });
    expect(acts).toHaveBeenCalledWith({ kind: "restart", project: APP, label: "reviewer" });
    expect(await acts.mock.results[0]!.value).toMatchObject({ ok: true });
  });

  it("where the core says the relaxed tmux rule applies, a tmux agent's Resume and Restart go with the server down", async () => {
    const { nav, acts } = await open({ server: false, startsTmux: true });
    await openAgent(nav, "reviewer-pricing");
    const resume = screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(false);
    expect(screen.queryByTestId("start-gate")).toBeNull();
    await act(async () => {
      fireEvent.click(resume);
    });
    expect(acts).toHaveBeenCalledWith({ kind: "resume", project: APP, label: "reviewer-pricing" });
    expect(await acts.mock.results[0]!.value).toMatchObject({ ok: true });
    // The other project's exited tmux agent: Restart goes too.
    await openAgent(nav, "coder-rate-limit");
    const restart = screen.getByRole("button", { name: "Restart…" }) as HTMLButtonElement;
    expect(restart.disabled).toBe(false);
    fireEvent.click(restart);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart coder-rate-limit" }));
    });
    expect(acts).toHaveBeenLastCalledWith({ kind: "restart", project: "prj_preview_api", label: "coder-rate-limit" });
    // Nothing went wrong, so nothing is said but what each did.
    expect(toastTexts()).toEqual([]);
  });

  it("a start whose server doctor couldn't call its own: the notice says doctor's words until dismissed, and the gate is back for the run", async () => {
    const said = "rlx doctor: the tmux server asq runs (pid 4242); responsible: pid 777 (rlx) — an app's, so quitting that app can end the tmux server asq and every agent on it";
    const notice = `${TMUX_OWNED} ${said}`;
    const { nav, acts, services } = await open({ server: false, startsTmux: true, tmuxNotice: said });
    await openAgent(nav, "reviewer-pricing");
    const reads = vi.spyOn(services.fleet, "read");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume" }));
      });
      expect(acts).toHaveBeenCalledTimes(1);
      await act(async () => {
        await Promise.resolve();
      });
      expect(toastTexts()).toEqual([notice]);
      // Every project is read again at once (no `projects`: a full read), not only the one acted on.
      expect(reads.mock.calls.map(([request]) => request.projects)).toContain(undefined);
      // Not gone with the success toast's 4.5 s, nor a minute later.
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(toastTexts()).toEqual([notice]);
      fireEvent.click(within(screen.getByText(notice).closest(".toast") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(toastTexts()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    // Strict from now on: every project read again, and the tmux rule is back everywhere.
    await openAgent(nav, "coder-rate-limit");
    await waitFor(() => expect((screen.getByRole("button", { name: "Restart…" }) as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByTestId("start-gate").textContent).toBe(START_FLEET);
    fireEvent.click(within(nav).getByRole("button", { name: "Spawn agent" }));
    const form = await screen.findByTestId("spawn-dialog");
    expect(within(form).getByTestId("spawn-gate").textContent).toBe(START_FLEET);
    expect((screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement).disabled).toBe(true);
    expect(acts).toHaveBeenCalledTimes(1);
  });

  it("a start's outcome shows as soon as rlx answers it; the check's notice follows as its own event", async () => {
    const said = "rlx doctor didn't answer, so who owns the fleet's tmux server can't be told.";
    const notice = `${TMUX_OWNED} ${said}`;
    const { nav, acts, services } = await open({ server: false, startsTmux: true, tmuxNotice: said });
    await openAgent(nav, "reviewer-pricing");
    // The check runs on: its verdict is held back until the test lets it go.
    let verdictIn!: () => void;
    const held = new Promise<void>((resolve) => {
      verdictIn = resolve;
    });
    const asked = services.fleet.checked.bind(services.fleet);
    const checked = vi.spyOn(services.fleet, "checked").mockImplementation(async (id) => {
      await held;
      return asked(id);
    });
    const reads = vi.spyOn(services.fleet, "read");
    const successes = () => [...document.querySelectorAll(".toast--success")].map((t) => t.textContent);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    });
    // The outcome: its toast, and its project read again, with the check still running.
    expect(await acts.mock.results[0]!.value).toMatchObject({ ok: true, check: 1 });
    expect(successes()).toEqual(["Resuming reviewer-pricing"]);
    await waitFor(() => expect(reads.mock.calls.map(([request]) => request.projects)).toContainEqual([APP]));
    expect(checked).toHaveBeenCalledWith(1);
    expect(toastTexts()).toEqual([]);
    expect(reads.mock.calls.map(([request]) => request.projects)).not.toContain(undefined);
    // The row is Working now, so there is no Resume to click twice.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Resume" })).toBeNull());
    // The verdict: its notice, then every project read again.
    const before = reads.mock.calls.length;
    await act(async () => {
      verdictIn();
    });
    await waitFor(() => expect(toastTexts()).toEqual([notice]));
    await waitFor(() => expect(reads.mock.calls.slice(before).map(([request]) => request.projects)).toContain(undefined));
    expect(acts).toHaveBeenCalledTimes(1);
  });

  describe("an agent's Restart and Resume, from the click until rlx answers", () => {
    const answered: ActionOutcome = { ok: true, error: null, ref: null, hint: null, detail: null, data: {} };
    /** The next act is held until the test answers it. */
    function holdNextAct(acts: ReturnType<typeof vi.spyOn>) {
      let answer!: (outcome: ActionOutcome) => void;
      let fail!: (error: Error) => void;
      acts.mockImplementationOnce(
        () =>
          new Promise<ActionOutcome>((resolve, reject) => {
            answer = resolve;
            fail = reject;
          }),
      );
      return { answer: (outcome: ActionOutcome) => answer(outcome), fail: (error: Error) => fail(error) };
    }
    const resumeButton = () => screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    /**
     * An agent's ⋯ menu, opened once while `check` runs on it (each item and whether it is
     * disabled), then closed. `check` may wait: it only reads, so a wait never loops on the
     * menu's own opening and closing.
     */
    async function inMenu(label: string, check: (items: () => [string, boolean][]) => Promise<void> | void) {
      fireEvent.click(screen.getByRole("button", { name: `${label} actions` }));
      try {
        await check(() => screen.getAllByRole("menuitem").map((item): [string, boolean] => [item.textContent ?? "", (item as HTMLButtonElement).disabled]));
      } finally {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      }
    }

    it("two fast clicks on Resume send one restart; Stop stays usable, and Resume comes back once rlx answers", async () => {
      const { nav, acts } = await open();
      await openAgent(nav, "reviewer-pricing");
      const held = holdNextAct(acts);
      fireEvent.click(resumeButton());
      fireEvent.click(resumeButton());
      expect(acts).toHaveBeenCalledTimes(1);
      expect(acts).toHaveBeenCalledWith({ kind: "resume", project: APP, label: "reviewer-pricing" });
      await waitFor(() => expect(resumeButton().disabled).toBe(true));
      expect(resumeButton().title).toBe(STARTING_AGAIN);
      fireEvent.click(resumeButton());
      expect(acts).toHaveBeenCalledTimes(1);
      // Its Stop isn't held.
      await inMenu("reviewer-pricing", (items) => expect(items()).toEqual([["Stop…", false]]));
      await act(async () => {
        held.answer(answered);
      });
      await waitFor(() => expect(resumeButton().disabled).toBe(false));
      await act(async () => {
        fireEvent.click(resumeButton());
      });
      expect(acts).toHaveBeenCalledTimes(2);
    });

    it("two calls in one tick, before React shows the first: the second sends nothing", async () => {
      const services = fakeServices({ stepMs: 50 });
      const acts = vi.spyOn(services.fleet, "act");
      const results: (ActionOutcome | null)[] = [];
      function Twice() {
        const { startAgain } = useFleet();
        const twice = () => {
          for (let i = 0; i < 2; i += 1) void startAgain({ kind: "resume", project: APP, label: "reviewer-pricing" }, "Resuming reviewer-pricing").then((r) => results.push(r));
        };
        return (
          <button type="button" onClick={twice}>
            twice
          </button>
        );
      }
      render(
        <AppProvider core={services.core} engine={services.engine} fleet={services.fleet} platform={browserPlatform} demo={services.demo}>
          <FleetProvider>
            <Twice />
          </FleetProvider>
        </AppProvider>,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "twice" }));
      });
      await waitFor(() => expect(results).toHaveLength(2));
      expect(acts).toHaveBeenCalledTimes(1);
      expect(results[0]).toBeNull();
      expect(results[1]).toMatchObject({ ok: true });
    });

    it("is released when the call fails, and says why", async () => {
      const { nav, acts } = await open();
      await openAgent(nav, "reviewer-pricing");
      const held = holdNextAct(acts);
      fireEvent.click(resumeButton());
      await waitFor(() => expect(resumeButton().disabled).toBe(true));
      await act(async () => {
        held.fail(new Error("the app's call failed"));
      });
      await waitFor(() => expect(resumeButton().disabled).toBe(false));
      expect(toastTexts().join(" ")).toContain("the app's call failed");
      await act(async () => {
        fireEvent.click(resumeButton());
      });
      expect(acts).toHaveBeenCalledTimes(2);
    });

    it("holds that agent only: a live agent's Restart in its menu is held, its Tell and Stop aren't, and another agent's Restart goes", async () => {
      const { nav, acts } = await open();
      await openAgent(nav, "coder-login");
      const held = holdNextAct(acts);
      menu("coder-login actions", "Restart…");
      fireEvent.click(screen.getByRole("button", { name: "Restart coder-login" }));
      expect(acts).toHaveBeenCalledTimes(1);
      await inMenu("coder-login", async (items) => {
        await waitFor(() => expect(items()).toContainEqual(["Restart…", true]));
        expect(items()).toContainEqual(["Stop…", false]);
      });
      expect((screen.getByRole("button", { name: "Tell…" }) as HTMLButtonElement).disabled).toBe(false);
      // Another agent, meanwhile: its Restart goes.
      await openAgent(nav, "coder-rate-limit");
      const restart = screen.getByRole("button", { name: "Restart…" }) as HTMLButtonElement;
      expect(restart.disabled).toBe(false);
      fireEvent.click(restart);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Restart coder-rate-limit" }));
      });
      expect(acts).toHaveBeenCalledTimes(2);
      expect(acts).toHaveBeenLastCalledWith({ kind: "restart", project: "prj_preview_api", label: "coder-rate-limit" });
      // The first is still held until rlx answers it, wherever it is shown.
      await openAgent(nav, "coder-login");
      await inMenu("coder-login", (items) => expect(items()).toContainEqual(["Restart…", true]));
      await act(async () => {
        held.answer(answered);
      });
      await inMenu("coder-login", async (items) => {
        await waitFor(() => expect(items()).toContainEqual(["Restart…", false]));
      });
    });
  });

  it("a tmux start with the server down while a check is pending is refused, as the core refuses it", async () => {
    const { nav, acts, services } = await open({ server: false, startsTmux: true });
    // The UI never asks for the verdict here: the check stays pending.
    vi.spyOn(services.fleet, "checked").mockImplementation(() => new Promise(() => {}));
    await openAgent(nav, "reviewer-pricing");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    });
    await openAgent(nav, "coder-rate-limit");
    fireEvent.click(screen.getByRole("button", { name: "Restart…" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart coder-rate-limit" }));
    });
    expect(acts).toHaveBeenCalledTimes(2);
    const refused = await acts.mock.results[1]!.value;
    expect(refused).toMatchObject({ ok: false, error: "check_pending" });
    expect(refused.check ?? null).toBeNull();
    await waitFor(() => expect(toastTexts()).toEqual([CHECK_PENDING]));
  });

  it("an error's toast (Restart's host_unavailable hint) stays until it is dismissed; any other goes after 4.5 s", async () => {
    const hint = "tmux isn't installed: install it, or stop the agent and spawn it on rlxd.";
    const { nav } = await open({ restartHint: hint });
    await openAgent(nav, "coder-login");
    const toasts = () => [...document.querySelectorAll(".toast")].map((t) => [t.className, t.textContent]);
    // The toasts' timers, faked from here on: they run only as the test moves the clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Tell…" }));
      fireEvent.change(within(screen.getByRole("dialog", { name: "Tell coder-login" })).getByRole("textbox"), { target: { value: "go on" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      menu("coder-login actions", "Restart…");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Restart coder-login" }));
      });
      expect(toasts()).toEqual([
        ["toast toast--success", "Told coder-login"],
        ["toast toast--error", hint],
      ]);
      await act(async () => {
        vi.advanceTimersByTime(4_500);
      });
      expect(toasts()).toEqual([["toast toast--error", hint]]);
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(toasts()).toEqual([["toast toast--error", hint]]);
      fireEvent.click(within(screen.getByText(hint).closest(".toast") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(toasts()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Spawn", () => {
  async function spawnDialog(nav: HTMLElement) {
    fireEvent.click(within(nav).getByRole("button", { name: "Spawn agent" }));
    return screen.findByTestId("spawn-dialog");
  }

  it("builds the spawn from what was filled in, and opens the new agent", async () => {
    const { nav, acts } = await open();
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    const form = await spawnDialog(nav);
    fireEvent.change(within(form).getByLabelText("Role"), { target: { value: "tester" } });
    fireEvent.change(within(form).getByLabelText("Label (optional)"), { target: { value: "tester-e2e" } });
    const task = within(form).getByLabelText("Task (optional)");
    await within(form).findByRole("option", { name: "#13 Run the e2e suite on the login fix" });
    fireEvent.change(task, { target: { value: "tsk_e2e" } });
    fireEvent.change(within(form).getByLabelText("Account (optional)"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "spawn", project: APP, role: "tester", label: "tester-e2e", task: "tsk_e2e", account: "2" }));
    expect(await screen.findByRole("heading", { level: 1, name: "tester-e2e" })).toBeTruthy();
  });

  it("refuses a label rlx would refuse, before asking rlx", async () => {
    const { nav } = await open();
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    const form = await spawnDialog(nav);
    fireEvent.change(within(form).getByLabelText("Label (optional)"), { target: { value: "Bad Label" } });
    expect(within(form).getByText(/a lowercase letter, then lowercase letters, digits or -/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText("Label (optional)"), { target: { value: "manager" } });
    expect(within(form).getByText("manager is the manager's label.")).toBeTruthy();
  });

  it("is disabled while its host is down, and says how to start the fleet", async () => {
    const { nav, acts } = await open({ server: false });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    const form = await spawnDialog(nav);
    expect(within(form).getByTestId("spawn-gate").textContent).toBe(START_FLEET);
    const spawn = screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement;
    expect(spawn.disabled).toBe(true);
    fireEvent.click(spawn);
    expect(acts).not.toHaveBeenCalled();
  });

  it("goes with no tmux server where the core says the relaxed tmux rule applies to the project", async () => {
    const { nav, acts } = await open({ server: false, startsTmux: true });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    const form = await spawnDialog(nav);
    await waitFor(() => expect((screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(form).queryByTestId("spawn-gate")).toBeNull();
    expect(within(form).getByTestId("spawn-host").textContent).toContain("the fleet's tmux");
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    await waitFor(() => expect(acts).toHaveBeenCalledWith({ kind: "spawn", project: APP, role: "coder" }));
  });

  it("goes with no tmux server when new agents start in rlxd", async () => {
    const { nav } = await open({ server: false, host: { state: "set", value: "rlxd" } });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    const form = await spawnDialog(nav);
    await waitFor(() => expect((screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(form).queryByTestId("spawn-gate")).toBeNull();
    expect(within(form).getByTestId("spawn-host").textContent).toContain("rlxd");
  });

  it("shows host_unavailable's hint as rlx wrote it", async () => {
    const hint = "rlxd isn't running: start it with `rlx daemon start`, or set fleet.host = tmux.";
    const { nav } = await open({ spawnHint: hint });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    await spawnDialog(nav);
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    expect((await screen.findByTestId("spawn-refusal")).textContent).toBe(hint);
    expect(screen.getByTestId("spawn-dialog")).toBeTruthy();
  });

  it("shows rlx caee40c4b's native Windows hint verbatim", async () => {
    const hint = "Install rlxd with rlx daemon install";
    const { nav } = await open({ spawnHint: hint, host: { state: "set", value: "rlxd" } });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    await spawnDialog(nav);
    await waitFor(() => expect((screen.getByRole("button", { name: "Spawn" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    expect((await screen.findByTestId("spawn-refusal")).textContent).toBe(hint);
  });
});

describe("rlx error wording (rlx caee40c4b)", () => {
  const RETRY = "2026-12-13T18:05:00+00:00";
  const local = new Date(Date.parse(RETRY)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const DETAIL = "that would be 4 live agents while the machine is busy (load 12.0; busy_floor = 3)";
  const busy = { ok: false, error: "capacity_busy", ref: null, hint: `retry_at ${RETRY}`, detail: DETAIL, data: null };

  it("a capacity refusal whose hint is only its retry time says its detail, and the time in local time", () => {
    expect(outcomeText(busy)).toBe(`${DETAIL} Try again after ${local}.`);
    expect(outcomeText({ ...busy, hint: "retry_at soon" })).toBe(DETAIL);
    // No detail: a sentence, never the bare code.
    expect(outcomeText({ ...busy, detail: null })).toBe(`rlx is holding new agents while the machine is busy. Try again after ${local}.`);
    expect(outcomeText({ ...busy, detail: null, hint: "retry_at soon" })).toBe("rlx is holding new agents while the machine is busy.");
    expect(outcomeText({ ...busy, error: "capacity_other", detail: null })).toBe(`rlx is holding it for now. Try again after ${local}.`);
    // Any other hint is still said first, verbatim.
    expect(outcomeText({ ...busy, error: "host_unavailable", hint: "Install tmux, then restart the agent" })).toBe("Install tmux, then restart the agent");
  });

  it("a held Spawn says why, never a bare timestamp", async () => {
    const { nav, acts } = await open();
    acts.mockResolvedValueOnce(busy);
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    fireEvent.click(within(nav).getByRole("button", { name: "Spawn agent" }));
    await screen.findByTestId("spawn-dialog");
    fireEvent.click(screen.getByRole("button", { name: "Spawn" }));
    expect((await screen.findByTestId("spawn-refusal")).textContent).toBe(`${DETAIL} Try again after ${local}.`);
  });

  it("a held Restart says why in its toast, never a bare timestamp", async () => {
    const { nav, acts } = await open();
    acts.mockResolvedValueOnce(busy);
    await openAgent(nav, "coder-login");
    menu("coder-login actions", "Restart…");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart coder-login" }));
    });
    expect(toastTexts()).toEqual([`${DETAIL} Try again after ${local}.`]);
  });
});

describe("New agents start in (fleet.host)", () => {
  /** Settings' host field once rlx has answered; its hosts come once the app knows its OS (`os`, held back while it is pending). */
  async function settingsHost(fleet: PreviewFleetOptions, os?: string | Promise<string>) {
    const opened = await open(fleet, os);
    fireEvent.click(within(opened.nav).getByRole("button", { name: "Settings" }));
    const field = await screen.findByTestId("fleet-host");
    await waitFor(() => expect(within(field).getByTestId("fleet-host-note").textContent).not.toBe("Asking rlx…"));
    return { ...opened, field };
  }

  async function hostField(fleet: PreviewFleetOptions, os?: string) {
    const opened = await settingsHost(fleet, os);
    await waitFor(() => expect(within(opened.field).queryAllByRole("radio").length).toBeGreaterThan(0));
    return opened;
  }

  it("on an rlx without the key: tmux, unchangeable, and why", async () => {
    const { field } = await hostField({ host: { state: "unsupported" } });
    const tmux = within(field).getByLabelText("tmux") as HTMLInputElement;
    const rlxd = within(field).getByLabelText("rlxd") as HTMLInputElement;
    expect([tmux.checked, tmux.disabled, rlxd.disabled]).toEqual([true, true, true]);
    expect(within(field).getByTestId("fleet-host-note").textContent).toContain("needs rlx 0.11.0");
  });

  it("set: shows it, and changes it through rlx", async () => {
    const { field, setHost } = await hostField({ host: { state: "set", value: "tmux" } });
    const rlxd = within(field).getByLabelText("rlxd") as HTMLInputElement;
    expect(rlxd.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(rlxd);
    });
    expect(setHost).toHaveBeenCalledWith("rlxd");
    await waitFor(() => expect((within(field).getByLabelText("rlxd") as HTMLInputElement).checked).toBe(true));
  });

  it("on native Windows: rlxd only, since there is no tmux to choose (rlx refuses it there)", async () => {
    const { field, setHost } = await hostField({ host: { state: "set", value: "rlxd" } }, "windows");
    await waitFor(() => expect(within(field).queryByLabelText("tmux")).toBeNull());
    expect((within(field).getByLabelText("rlxd") as HTMLInputElement).checked).toBe(true);
    expect(within(field).getByTestId("fleet-host-note").textContent).toContain("Native Windows has no tmux.");
    expect(setHost).not.toHaveBeenCalled();
  });

  it("offers no host until the app knows its OS, so native Windows never shows tmux, even for a moment", async () => {
    let said!: (os: string) => void;
    const os = new Promise<string>((resolve) => {
      said = resolve;
    });
    const { field } = await settingsHost({ host: { state: "set", value: "rlxd" } }, os);
    expect(within(field).queryAllByRole("radio")).toEqual([]);
    await act(async () => {
      said("windows");
    });
    await waitFor(() => expect(within(field).getAllByRole("radio").map((r) => (r as HTMLInputElement).value)).toEqual(["rlxd"]));
  });

  it("on native Windows with fleet.host already tmux: says it's tmux, which Windows lacks, and offers rlxd", async () => {
    const { field, setHost } = await hostField({ host: { state: "set", value: "tmux" } }, "windows");
    await waitFor(() => expect(within(field).getByTestId("fleet-host-note").textContent).toBe("rlx's fleet.host is tmux, which native Windows doesn't have: choose rlxd."));
    expect(within(field).queryByLabelText("tmux")).toBeNull();
    const rlxd = within(field).getByLabelText("rlxd") as HTMLInputElement;
    expect([rlxd.checked, rlxd.disabled]).toEqual([false, false]);
    await act(async () => {
      fireEvent.click(rlxd);
    });
    expect(setHost).toHaveBeenCalledWith("rlxd");
    await waitFor(() => expect((within(field).getByLabelText("rlxd") as HTMLInputElement).checked).toBe(true));
    expect(within(field).getByTestId("fleet-host-note").textContent).toContain("Native Windows has no tmux.");
  });

  it("on macOS and Linux: both hosts are offered", async () => {
    for (const os of ["macos", "linux"]) {
      const { field, unmount } = await hostField({ host: { state: "set", value: "tmux" } }, os);
      expect(within(field).getByLabelText("tmux")).toBeTruthy();
      expect(within(field).getByLabelText("rlxd")).toBeTruthy();
      expect(within(field).getByTestId("fleet-host-note").textContent).not.toContain("Windows");
      unmount();
    }
  });

  it("an app that couldn't learn its OS offers both hosts and says so; the Agents section says it too", async () => {
    // Every ask fails: Settings' two and the About box's.
    let failed = 0;
    const platform = { ...browserPlatform, appInfo: () => (failed++, Promise.reject(new Error("no app info"))) };
    const services = fakeServices({ fleet: { host: { state: "set", value: "tmux" } }, stepMs: 50 });
    render(<App platform={platform} {...services} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    const field = await screen.findByTestId("fleet-host");
    await waitFor(() => expect(within(field).getAllByRole("radio").map((r) => (r as HTMLInputElement).value)).toEqual(["tmux", "rlxd"]));
    await waitFor(() => expect(within(field).getByTestId("fleet-host-note").textContent).toContain(OS_UNKNOWN_NOTE));
    expect(await screen.findByTestId("agents-where-lost")).toBeTruthy();
    expect(failed).toBe(2);
    fireEvent.click(screen.getAllByRole("button", { name: "About rlx" })[0]!);
    await waitFor(() => expect(screen.getByTestId("about-version").textContent).toBe(`Version ${VERSION_UNKNOWN}`));
    expect(failed).toBe(3);
  });

  it("unknown: says what rlx said, and changes nothing", async () => {
    const { field } = await hostField({ host: { state: "unknown", detail: "rlx config get failed" } });
    expect(within(field).getByTestId("fleet-host-note").textContent).toContain("rlx config get failed");
    expect((within(field).getByLabelText("rlxd") as HTMLInputElement).disabled).toBe(true);
  });

  /** The window's clock (Date, which AppProvider's `now` reads), faked: it moves only when set, to `ms` after it was faked. */
  function fakeClock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-08T10:00:00Z");
    vi.setSystemTime(start);
    return (ms: number) => vi.setSystemTime(start + ms);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  async function focus() {
    await act(async () => {
      fireEvent.focus(window);
    });
  }

  it("an unknown answer isn't for the session: focusing the window asks rlx again", async () => {
    const at = fakeClock();
    const { field, services } = await hostField({ host: { state: "unknown", detail: "rlx config get failed" } });
    const asked = vi.spyOn(services.fleet, "host").mockResolvedValue({ state: "set", value: "tmux" });
    at(10_000);
    await focus();
    expect(asked).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((within(field).getByLabelText("rlxd") as HTMLInputElement).disabled).toBe(false));
  });

  it("focus asks rlx again only once its last answer is 10 s old, as the fleet's own focus read", async () => {
    const at = fakeClock();
    const { services } = await hostField({ host: { state: "unknown", detail: "rlx config get failed" } });
    const asked = vi.spyOn(services.fleet, "host");
    // Switching windows back and forth: rlx answered under 10 s ago, so nothing is asked.
    for (const ms of [0, 5_000, 9_999]) {
      at(ms);
      await focus();
    }
    expect(asked).not.toHaveBeenCalled();
    at(10_000);
    await focus();
    expect(asked).toHaveBeenCalledTimes(1);
    // That answer is the last now: the next focus waits 10 s from it.
    at(19_999);
    await focus();
    expect(asked).toHaveBeenCalledTimes(1);
    at(20_000);
    await focus();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("a set's answer counts as the last answer: focus within 10 s of it asks nothing", async () => {
    const at = fakeClock();
    const { field, services } = await hostField({ host: { state: "set", value: "tmux" } });
    at(60_000);
    await act(async () => {
      fireEvent.click(within(field).getByLabelText("rlxd"));
    });
    await waitFor(() => expect((within(field).getByLabelText("rlxd") as HTMLInputElement).checked).toBe(true));
    const asked = vi.spyOn(services.fleet, "host");
    at(69_999);
    await focus();
    expect(asked).not.toHaveBeenCalled();
    at(70_000);
    await focus();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("a set rlx couldn't do asks rlx again, so the choice isn't stuck", async () => {
    const { field, services } = await hostField({ host: { state: "set", value: "tmux" } });
    vi.spyOn(services.fleet, "setHost").mockRejectedValue(new Error("rlx config set failed"));
    const asked = vi.spyOn(services.fleet, "host").mockResolvedValue({ state: "set", value: "tmux" });
    await act(async () => {
      fireEvent.click(within(field).getByLabelText("rlxd"));
    });
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await waitFor(() => expect((within(field).getByLabelText("rlxd") as HTMLInputElement).disabled).toBe(false));
    expect((within(field).getByLabelText("tmux") as HTMLInputElement).checked).toBe(true);
  });
});

describe("no fleet", () => {
  it("says no rlx fleet is running, with the command to copy, and starts nothing", async () => {
    const { acts } = await open({ server: false, empty: true });
    const none = await screen.findByTestId("no-fleet");
    expect(within(none).getByRole("heading", { name: "No rlx fleet is running" })).toBeTruthy();
    expect(within(none).getByTestId("start-command").textContent).toBe("rlx fleet spawn manager");
    expect(acts).not.toHaveBeenCalled();
  });
});

describe("a command to copy", () => {
  it("copies it, shows a check for a moment, and adds nothing beside the button", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const { container } = render(<CopyCommand command="rlx fleet spawn manager" />);
      const box = container.querySelector(".copy-command") as HTMLElement;
      const parts = box.children.length;
      const button = within(box).getByRole("button", { name: "Copy the command" });
      const said = () => box.querySelector("[aria-live]")?.textContent;
      await act(async () => {
        fireEvent.click(button);
      });
      expect(writeText).toHaveBeenCalledWith("rlx fleet spawn manager");
      expect(button.getAttribute("title")).toBe("Copied");
      expect(said()).toBe("Copied");
      expect(box.children.length, "nothing added beside the button").toBe(parts);
      act(() => vi.advanceTimersByTime(COPIED_MS - 1));
      expect(button.getAttribute("title")).toBe("Copied");
      act(() => vi.advanceTimersByTime(1));
      expect(button.getAttribute("title")).toBe("Copy");
      expect(said()).toBe("");
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      vi.useRealTimers();
    }
  });

  it("may break a path after each '/', and nowhere else in a word, and copies it exactly", async () => {
    const command = "claude mcp add --scope user rlx-dashboards -- '/Applications/rlx.app/Contents/MacOS/rlxapp' mcp";
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const { container } = render(<CopyCommand command={command} testId="mcp-command" />);
      const code = container.querySelector("code") as HTMLElement;
      expect(code.textContent, "a <wbr> adds no text").toBe(command);
      // A break opportunity after each '/' of the path: the piece before it ends with one.
      const breaks = [...code.querySelectorAll("wbr")];
      expect(breaks.map((wbr) => wbr.previousElementSibling?.textContent)).toEqual(["'/", "Applications/", "rlx.app/", "Contents/", "MacOS/"]);
      // Every piece stays whole (it doesn't wrap inside): the words, and the path's pieces.
      const pieces = [...code.querySelectorAll(".copy-command__piece")].map((piece) => piece.textContent);
      expect(pieces).toEqual(["claude", "mcp", "add", "--scope", "user", "rlx-dashboards", "--", "'/", "Applications/", "rlx.app/", "Contents/", "MacOS/", "rlxapp'", "mcp"]);
      await act(async () => {
        fireEvent.click(within(container).getByRole("button", { name: "Copy the command" }));
      });
      expect(writeText).toHaveBeenCalledWith(command);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    }
  });

  it("splits any word the same way, slashes at the ends and in a row too", () => {
    const { container } = render(<CopyCommand command="x / // a/ /b a//b" />);
    const words = [...container.querySelectorAll("code > .copy-command__piece, code > wbr")].map((el) => (el.tagName === "WBR" ? "|" : el.textContent));
    expect(words).toEqual(["x", "/", "/", "|", "/", "a/", "/", "|", "b", "a/", "|", "/", "|", "b"]);
    expect(container.querySelector("code")?.textContent).toBe("x / // a/ /b a//b");
  });
});
