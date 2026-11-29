/**
 * "Using account" on widgets and agents (task #23), through the whole app on the fakes: the
 * picker, each account's status line, Connect, the limit message and the two-workspace question.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { SLACK } from "../core/connectors.ts";
import { browserPlatform } from "../platform/index.ts";
import { DEFAULT_SETTINGS, type Settings } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";

const onboarded: Settings = { ...DEFAULT_SETTINGS, onboarded: true };

beforeEach(() => localStorage.clear());

function renderApp(settings: Settings = onboarded) {
  const services = fakeServices({ settings, stepMs: 20, seed: false });
  render(<App platform={browserPlatform} {...services} />);
  return services;
}

/** Opens a widget's settings; returns its tile and its "Using account" picker. */
async function widgetPicker(title: string) {
  const tile = await screen.findByRole("region", { name: title });
  fireEvent.click(within(tile).getByRole("button", { name: `${title} settings` }));
  const picker = within(tile).getByRole("group", { name: "Using account" });
  await within(picker).findByRole("radio", { name: /^slot 1/ });
  return { tile, picker };
}

const radio = (scope: HTMLElement, name: RegExp) => within(scope).getByRole<HTMLInputElement>("radio", { name });

function pick(menu: string, item: string, scope: HTMLElement = document.body) {
  fireEvent.click(within(scope).getByRole("button", { name: menu }));
  fireEvent.click(within(scope).getByRole("menuitem", { name: item }));
}

describe("Using account on widgets", () => {
  it("gives every widget that runs anything a picker, defaulting to Auto; the clock, timer and pomodoro run nothing", async () => {
    renderApp();
    for (const title of ["Slack digest", "Gmail", "Linear", "Open pull requests", "Ask Nova"]) {
      const { tile, picker } = await widgetPicker(title);
      expect(radio(picker, /^Auto/).checked).toBe(true);
      fireEvent.click(within(tile).getByRole("button", { name: `${title} settings` }));
    }
    for (const title of ["Clock", "Pomodoro", "Timer"]) {
      expect(within(screen.getByRole("region", { name: title })).queryByRole("button", { name: `${title} settings` })).toBeNull();
    }
  });

  it("shows each account's status for the widget's connectors; Auto uses slot 1 for Slack and slot 2 for Gmail", async () => {
    renderApp();
    const { picker: slack } = await widgetPicker("Slack digest");
    expect(radio(slack, /^Auto · uses slot 1$/)).toBeTruthy();
    expect(radio(slack, /^slot 1 · Slack ✓/)).toBeTruthy();
    expect(radio(slack, /^slot 2 · Slack needs sign-in/)).toBeTruthy();
    expect(radio(slack, /^slot 3 · Slack needs sign-in/)).toBeTruthy();
    // Slot 4 doesn't list Slack: pinning it could only wait.
    expect(radio(slack, /^slot 4 · no Slack/).disabled).toBe(true);
    expect(within(slack).getByRole("button", { name: "Connect Slack on slot 2" })).toBeTruthy();
    expect(within(slack).queryByRole("button", { name: "Connect Slack on slot 1" })).toBeNull();
    expect(within(slack).getByTestId("accounts-checked").textContent).toBe("Checked 12 min ago");

    const { picker: gmail } = await widgetPicker("Gmail");
    expect(radio(gmail, /^Auto · uses slot 2$/)).toBeTruthy();
    expect(radio(gmail, /^slot 3 · Gmail ✓/)).toBeTruthy();
  });

  it("Connect Slack on slot 2 flips slot 2 to ✓, and Auto can then use it", async () => {
    renderApp();
    const { picker } = await widgetPicker("Slack digest");
    fireEvent.click(within(picker).getByRole("button", { name: "Connect Slack on slot 2" }));
    expect(within(picker).getByRole("button", { name: "Connect Slack on slot 2" }).textContent).toBe("Signing in…");
    expect(await within(picker).findByRole("radio", { name: /^slot 2 · Slack ✓/ })).toBeTruthy();
    // Slot 2 has more headroom than slot 1.
    expect(radio(picker, /^Auto · uses slot 2$/)).toBeTruthy();
  });

  it("pins an account, and its refreshes run there", async () => {
    const { engine } = renderApp();
    const { picker } = await widgetPicker("Gmail");
    fireEvent.click(radio(picker, /^slot 3 · Gmail ✓/));
    expect(radio(picker, /^slot 3 · Gmail ✓/).checked).toBe(true);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    const latest = (await engine.runs()).find((r) => r.kind === "widget_refresh" && r.agentId === "gmail-agent");
    expect(latest?.account).toEqual({ kind: "pinned", account: "slot-3" });
  });

  it("says no account has Linear connected, with a Connect action for each account that lists it", async () => {
    renderApp();
    const tile = await screen.findByRole("region", { name: "Linear" });
    const notice = await within(tile).findByTestId("account-notice");
    expect(notice.textContent).toContain("No account has Linear connected.");
    expect(within(notice).getByRole("button", { name: "Connect Linear on slot 2" })).toBeTruthy();
    fireEvent.click(within(notice).getByRole("button", { name: "More ways to run Linear" }));
    expect(within(notice).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Connect Linear on slot 3", "Connect Linear on slot 1"]);
  });

  it("shows the limit message with Wait and Connect when Slack's only account is limited; nothing moves silently", async () => {
    const { engine } = renderApp();
    const { tile, picker } = await widgetPicker("Slack digest");
    await within(tile).findByTestId("slack-meta");
    const before = (await engine.runs()).filter((r) => r.kind === "widget_refresh" && r.agentId === "slack-agent").length;
    pick("Account demos", "Slot 1 reaches its limit (demo)", picker);
    const notice = await within(tile).findByTestId("account-notice");
    expect(notice.textContent).toMatch(/Slack is only connected on slot 1, limited until (tomorrow )?17:00\. Connect Slack on another account to avoid waiting\./);
    expect(radio(picker, /^Auto · waits for slot 1$/)).toBeTruthy();
    fireEvent.click(within(notice).getByRole("button", { name: "Wait" }));
    expect((await within(tile).findByTestId("account-notice")).textContent).toMatch(/^Waiting for slot 1 · back at (tomorrow )?17:00\.$/);
    // No Slack refresh ran on another account.
    expect((await engine.runs()).filter((r) => r.kind === "widget_refresh" && r.agentId === "slack-agent")).toHaveLength(before);

    pick("More ways to run Slack digest", "Connect Slack on slot 2", tile);
    expect(await within(tile).findByTestId("slack-meta")).toBeTruthy();
    expect(within(tile).queryByTestId("account-notice")).toBeNull();
  });

  it("asks once which workspace when Slack is on two, and shows the saved answer in the picker", async () => {
    const { engine, core } = renderApp();
    act(() => engine.setAccountScenario("two-workspaces"));
    const tile = await screen.findByRole("region", { name: "Slack digest" });
    const notice = await within(tile).findByTestId("account-notice");
    expect(notice.textContent).toContain("Slack is connected on two workspaces. Which should Auto use for Slack digest?");
    fireEvent.click(within(notice).getByRole("button", { name: "Other workspace (slot 3)" }));
    expect(await within(tile).findByTestId("slack-meta")).toBeTruthy();
    expect(core.snapshot().settings.connectorAccounts[SLACK]).toEqual({ account: "slot-3", identity: "Other workspace" });

    const { picker } = await widgetPicker("Slack digest");
    expect(radio(picker, /^Auto · uses slot 3, as you chose$/)).toBeTruthy();
    expect(radio(picker, /^slot 1 · Slack \(Team workspace\) ✓/)).toBeTruthy();
    expect(radio(picker, /^slot 3 · Slack \(Other workspace\) ✓/)).toBeTruthy();
    expect(within(picker).getByText(/For Slack, Auto uses Slack \(Other workspace\) on slot 3\./)).toBeTruthy();
    // Every Slack agent follows the one answer: none of them asks.
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(screen.queryByTestId("account-notice")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    const again = await widgetPicker("Slack digest");
    fireEvent.click(within(again.picker).getByRole("button", { name: "Ask again" }));
    expect((await within(again.tile).findByTestId("account-notice")).textContent).toContain("Which should Auto use");
  });

  it("checks the accounts again on Refresh", async () => {
    renderApp();
    const { picker } = await widgetPicker("Slack digest");
    fireEvent.click(within(picker).getByRole("button", { name: "Refresh" }));
    expect(within(picker).getByTestId("accounts-checked").textContent).toBe("Checking accounts…");
    await within(picker).findByText("Checked just now");
  });
});

/** Start of day, made with the manager, as the owner would. */
async function createStartOfDay() {
  fireEvent.click(await screen.findByRole("button", { name: "Manager, setup assistant" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Message Manager" }), { target: { value: "Every weekday at 9 give me a start of day briefing" } });
  fireEvent.click(screen.getByRole("button", { name: /Send/ }));
  fireEvent.click(within(await screen.findByTestId("proposal-card")).getByRole("button", { name: "Confirm" }));
  await within(screen.getByTestId("messages")).findByText(/Start of day is scheduled/);
}

describe("a saved workspace choice is honoured", () => {
  it("waits for the chosen workspace when its account loses its Slack sign-in, and never runs on the other one", async () => {
    const { engine, core } = renderApp();
    act(() => engine.setAccountScenario("two-workspaces"));
    const tile = await screen.findByRole("region", { name: "Slack digest" });
    fireEvent.click(within(await within(tile).findByTestId("account-notice")).getByRole("button", { name: "Other workspace (slot 3)" }));
    await within(tile).findByTestId("slack-meta");
    // Slot 3's Slack needs sign-in again; slot 1 (the other workspace) still has Slack.
    act(() => engine.setAccountScenario("measured"));
    const notice = await within(tile).findByTestId("account-notice");
    expect(notice.textContent).toContain("Slack needs sign-in on slot 3, the account you chose for Slack (Other workspace).");
    const before = (await engine.runs()).filter((r) => r.kind === "widget_refresh" && r.agentId === "slack-agent").length;
    const { picker } = await widgetPicker("Slack digest");
    expect(radio(picker, /^Auto · waits for Slack \(Other workspace\)$/)).toBeTruthy();
    expect(within(picker).getByText(/For Slack, Auto uses Slack \(Other workspace\) on slot 3\./)).toBeTruthy();
    expect((await engine.runs()).filter((r) => r.kind === "widget_refresh" && r.agentId === "slack-agent")).toHaveLength(before);

    fireEvent.click(within(notice).getByRole("button", { name: "Connect Slack on slot 3" }));
    await within(tile).findByTestId("slack-meta");
    expect(core.snapshot().accounts.list?.[2]?.connectors.find((c) => c.id === SLACK)).toMatchObject({ status: "connected", identity: "Other workspace" });
  });
});

describe("one cause, one notice per screen", () => {
  it("Home, slot 1 limited: Start of day has the full notice; the Slack digest a quiet line with no actions", async () => {
    const { engine } = renderApp();
    await createStartOfDay();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    act(() => engine.setAccountScenario("limited"));
    const briefing = await screen.findByRole("region", { name: "Start of day" });
    const notice = await within(briefing).findByTestId("account-notice");
    expect(notice.textContent).toMatch(/Slack is only connected on slot 1/);
    // One notice per cause: one for slot 1's limit, one for Linear.
    expect(screen.getAllByTestId("account-notice").map((n) => (/slot 1/.test(n.textContent ?? "") ? "limit" : /Linear/.test(n.textContent ?? "") ? "linear" : "other"))).toEqual(["limit", "linear"]);
    expect(screen.getAllByRole("button", { name: "Wait" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Connect Slack on slot 2" })).toHaveLength(1);
    const tile = screen.getByRole("region", { name: "Slack digest" });
    expect(within(tile).getByTestId("account-hold").textContent).toMatch(/^Waiting for slot 1 · back at (tomorrow )?17:00$/);
    expect(within(tile).queryAllByRole("button", { name: /Wait|Connect/ })).toHaveLength(0);
    // Linear is another cause: its own one notice.
    expect(within(screen.getByRole("region", { name: "Linear" })).getByTestId("account-notice").textContent).toContain("No account has Linear connected.");
  });

  it("Agents, two workspaces: the question is asked once; the other Slack agents wait quietly", async () => {
    const { engine } = renderApp();
    await createStartOfDay();
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    act(() => engine.setAccountScenario("two-workspaces"));
    const slack = await screen.findByRole("listitem", { name: "Slack agent" });
    expect((await within(slack).findByTestId("account-notice")).textContent).toContain("Which should Auto use for Slack agent?");
    expect(screen.getAllByText(/Which should Auto use/)).toHaveLength(1);
    for (const name of ["GTM agent", "Start of day"]) {
      const row = screen.getByRole("listitem", { name });
      expect(within(row).getByTestId("account-hold").textContent).toBe("Waiting for your Slack choice");
    }
    fireEvent.click(within(slack).getByRole("button", { name: "Team workspace (slot 1)" }));
    expect(screen.queryByTestId("account-notice")).toBeNull();
    expect(screen.queryByTestId("account-hold")).toBeNull();
  });
});

describe("Using account on agents", () => {
  it("shows one line per account with only what differs, and every connector on focus", async () => {
    renderApp();
    await createStartOfDay();
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    const dialog = await editAgent("Start of day");
    expect(radio(dialog, /^slot 1 · all 4 ✓$/)).toBeTruthy();
    expect(radio(dialog, /^slot 2 · Slack needs sign-in$/)).toBeTruthy();
    expect(radio(dialog, /^slot 4 · none of these$/)).toBeTruthy();
    expect(radio(dialog, /^slot 2 · Slack needs sign-in$/).getAttribute("aria-describedby")).toBeTruthy();
    const detail = document.getElementById(radio(dialog, /^slot 2/).getAttribute("aria-describedby") ?? "");
    expect(detail?.textContent).toContain("Google Calendar ✓ · Meet transcripts (Google Drive) ✓ · Gmail ✓ · Slack needs sign-in");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  async function editAgent(name: string) {
    const row = await screen.findByRole("listitem", { name });
    pick(`More actions for ${name}`, "Edit", row);
    const dialog = screen.getByRole("dialog", { name: `Edit ${name}` });
    return dialog;
  }

  it("gives every agent, Start of day included, a Using account picker in Edit, defaulting to Auto", async () => {
    renderApp();
    // Start of day, made with the manager.
    fireEvent.click(await screen.findByRole("button", { name: "Manager, setup assistant" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message Manager" }), { target: { value: "Every weekday at 9 give me a start of day briefing" } });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    const card = await screen.findByTestId("proposal-card");
    expect(within(card).getByText("Using account · Auto (slot 1)")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Confirm" }));
    await within(screen.getByTestId("messages")).findByText(/Start of day is scheduled/);

    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    const expected: [string, string][] = [
      ["Slack agent", "slot 1"],
      ["Gmail agent", "slot 2"],
      ["Meetings agent", "slot 2"],
      ["GTM agent", "slot 1"],
      ["Start of day", "slot 1"],
    ];
    for (const [name, slot] of expected) {
      const dialog = await editAgent(name);
      expect(within(dialog).getByText(`Using account · Auto (${slot})`)).toBeTruthy();
      expect(radio(dialog, /^Auto/).checked).toBe(true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    }
  });

  it("saves a pinned account with the agent, and shows it in its details", async () => {
    const { core } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Agents" }));
    const dialog = await editAgent("Meetings agent");
    fireEvent.click(radio(dialog, /^slot 3 · both ✓$/));
    expect(within(dialog).getByText("Using account · slot 3")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(core.snapshot().agents.find((a) => a.id === "meetings-agent")?.account).toEqual({ kind: "pinned", account: "slot-3" });
  });

  it("holds a wake while the agent's only Slack account is limited, and says why under the agent", async () => {
    const { engine } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Agents" }));
    act(() => engine.setAccountScenario("limited"));
    const row = await screen.findByRole("listitem", { name: "Slack agent" });
    const notice = await within(row).findByTestId("account-notice");
    expect(notice.textContent).toMatch(/Slack is only connected on slot 1, limited until (tomorrow )?17:00\./);
    expect(within(screen.getByRole("listitem", { name: "Gmail agent" })).queryByTestId("account-notice")).toBeNull();
  });
});
