import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { browserPlatform } from "./platform/index.ts";
import { fakeServices } from "./test/fakeServices.ts";
import { RLX_MARK_PATHS } from "./brand/mark.ts";
import { DEFAULT_SETTINGS, type Settings } from "./state/model.ts";

const onboarded: Settings = { ...DEFAULT_SETTINGS, onboarded: true };

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Everything this device has in its storage, as one string. */
function storageDump(): string {
  return Object.keys(localStorage)
    .map((key) => `${key}=${localStorage.getItem(key)}`)
    .join("\n");
}

async function renderApp(settings?: Settings) {
  const services = fakeServices({ settings, stepMs: 50 });
  render(<App platform={browserPlatform} {...services} />);
  return services.engine;
}

describe("App", () => {
  it("starts with onboarding, and finishing it with a custom name shows that name in the sign-off", async () => {
    await renderApp({ ...DEFAULT_SETTINGS });
    fireEvent.click(await screen.findByRole("button", { name: "Get started" }));
    expect(await screen.findByText("Signed in")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const name = screen.getByLabelText("Agent name");
    fireEvent.change(name, { target: { value: "Atlas" } });
    expect(screen.getByTestId("sign-off").textContent).toBe("— Atlas, Sam Rivera's AI Agent");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Home" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
    expect(screen.getAllByText(/Atlas/).length).toBeGreaterThan(0);
  });

  it("switches the mock Claude Code state between not installed, signed out and signed in", async () => {
    await renderApp({ ...DEFAULT_SETTINGS });
    fireEvent.click(await screen.findByRole("button", { name: "Get started" }));
    fireEvent.click(await screen.findByLabelText("Not installed"));
    expect(await screen.findByText("Claude Code isn't installed")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Signed out"));
    expect(await screen.findByRole("button", { name: "Sign in with Claude" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Signed in"));
    expect(await screen.findByText("Signed in", { selector: "strong" })).toBeTruthy();
  });

  it("lays out like a chat app in two panes: navigation and the agents list, then the conversation", async () => {
    await renderApp(onboarded);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    const channels = within(nav).getByRole("list", { name: "Agent channels" });
    // The Manager comes first, then each agent with its status.
    const names = within(channels).getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(names[0]).toBe("Manager, setup assistant");
    expect(within(channels).getByRole("button", { name: "Slack agent, Asleep" })).toBeTruthy();
    expect(within(channels).getByRole("button", { name: "Meetings agent, Scheduled 08:45" })).toBeTruthy();
    expect(await within(channels).findByRole("button", { name: "GTM agent, Running" })).toBeTruthy();
    // No side column: what waits on you is one quiet line on Home, pointing at Pending on you.
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(within(await screen.findByTestId("needs-you")).getByRole("button", { name: /waiting on you$/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Pending on you" })).toBeTruthy();
    fireEvent.click(within(channels).getByRole("button", { name: "Slack agent, Asleep" }));
    expect(await screen.findByRole("heading", { level: 1, name: "# slack-agent" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message Slack agent" })).toBeTruthy();
    // The agent's details open in place, under the navigation line.
    expect(within(screen.getByTestId("agent-details")).getByText("Every 15 min")).toBeTruthy();
    expect(screen.getByText("About Slack agent")).toBeTruthy();
  });

  it("shows every screen, with Developer (runs, fleet, board, panes) only while it is on", async () => {
    await renderApp(onboarded);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    for (const [label, heading] of [
      ["Agents", "Agents"],
      [/^Approvals/, "Approvals"],
      ["Dashboard", "Home"],
    ] as const) {
      fireEvent.click(within(nav).getByRole("button", { name: label }));
      expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeTruthy();
    }
    fireEvent.click(within(nav).getByRole("button", { name: "Create an agent with the manager" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Manager" })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(within(nav).queryByRole("button", { name: "Developer" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /Developer mode/ }));
    fireEvent.click(within(nav).getByRole("button", { name: "Developer" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Runs" })).toBeTruthy();
    for (const label of ["Fleet", "Board", "Panes"]) {
      fireEvent.click(screen.getByRole("tab", { name: label }));
      expect(await screen.findByRole("heading", { level: 1, name: label })).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: /Open in terminal/ })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("switch", { name: /Developer mode/ }));
    expect(within(nav).queryByRole("button", { name: "Developer" })).toBeNull();
  });

  it("moves an approved draft to the activity log with the sign-off", async () => {
    await renderApp(onboarded);
    fireEvent.click(await screen.findByRole("button", { name: /^Approvals/ }));
    const drafts = await screen.findByTestId("drafts");
    fireEvent.click(within(drafts).getAllByRole("button", { name: /Approve and send/ })[0]!);
    fireEvent.click(screen.getByRole("tab", { name: /Activity/ }));
    const activity = await screen.findByTestId("activity");
    expect(within(activity).getByText(/I can own the press kit/)).toBeTruthy();
    expect(within(activity).getAllByTestId("activity-sign-off")[0]?.textContent).toBe("— Nova, Sam Rivera's AI Agent");
  });

  it("asks for a typed risk confirmation before turning Auto on", async () => {
    await renderApp(onboarded);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const slack = screen.getByRole("group", { name: "Slack" });
    fireEvent.click(within(slack).getByLabelText("Auto"));
    const dialog = screen.getByRole("dialog", { name: "Turn on Auto for Slack?" });
    expect(within(dialog).getByText("This is risky.")).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Turn on Auto" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Type AUTO to confirm"), { target: { value: "AUTO" } });
    fireEvent.click(confirm);
    expect(screen.getByText(/Auto is on: messages to Slack/)).toBeTruthy();
  });

  it("applies the theme and density to the document", async () => {
    await renderApp(onboarded);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByLabelText("Light"));
    expect(document.documentElement.dataset.theme).toBe("rlx-light");
    fireEvent.click(screen.getByLabelText("Solarized"));
    expect(document.documentElement.dataset.theme).toBe("solarized-light");
    fireEvent.click(screen.getByLabelText("Compact"));
    expect(document.documentElement.dataset.density).toBe("compact");
    fireEvent.click(screen.getByLabelText("Violet"));
    expect(document.documentElement.style.getPropertyValue("--rlx-accent")).toBe("#6A3FC8");
  });

  it("streams a run's raw log and cancels it, in Developer mode only", async () => {
    const engine = await renderApp({ ...onboarded, devMode: true });
    fireEvent.click(await screen.findByRole("button", { name: "Developer" }));
    fireEvent.change(screen.getByLabelText("New task"), { target: { value: "Draft the launch email" } });
    fireEvent.click(screen.getByRole("button", { name: /New task/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Draft the launch email" })).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Finished: cancelled")).toBeTruthy();
    const runs = await engine.runs();
    expect(runs.find((r) => r.title === "Draft the launch email")?.state).toBe("failed");
  });

  it("draws the title bar's and the About box's mark from rlx-logo.svg's paths", async () => {
    await renderApp(onboarded);
    await screen.findByRole("heading", { level: 1, name: "Home" });
    const header = [...document.querySelectorAll(".titlebar__mark path")].map((p) => p.getAttribute("d"));
    expect(header).toEqual([...RLX_MARK_PATHS]);
    fireEvent.click(screen.getByRole("button", { name: "About rlx" }));
    const about = screen.getByRole("dialog", { name: "About rlx" });
    expect([...about.querySelectorAll("path")].map((p) => p.getAttribute("d"))).toContain(RLX_MARK_PATHS[0]);
    expect(await within(about).findByText(/browser preview/)).toBeTruthy();
  });
});

describe("budget measurement", () => {
  it("opens on Home and saves nothing when launched under the startup probe", async () => {
    const platform = { ...browserPlatform, appInfo: () => browserPlatform.appInfo().then((info) => ({ ...info, measuring: true })) };
    render(<App platform={platform} {...fakeServices({ stepMs: 50 })} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
    expect(storageDump()).toBe("");
  });
});

describe("rlx service settings", () => {
  it("toggles Start rlx at login and the menu-bar icon through the engine, on by default", async () => {
    const services = fakeServices({ settings: onboarded, stepMs: 50 });
    const { engine } = services;
    render(<App platform={browserPlatform} {...services} />);
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    const login = (await screen.findByRole("switch", { name: "Start rlx at login" })) as HTMLInputElement;
    await vi.waitFor(() => expect(login.checked).toBe(true));
    fireEvent.click(login);
    await vi.waitFor(() => expect(login.checked).toBe(false));
    await expect(engine.hostSettings()).resolves.toMatchObject({ startAtLogin: false });
    fireEvent.click(screen.getByLabelText("Template"));
    await vi.waitFor(async () => expect(await engine.hostSettings()).toMatchObject({ serviceTrayIcon: "template" }));
    // Another client of the same host changes it: the switch follows.
    await engine.updateHostSettings({ startAtLogin: true });
    await vi.waitFor(() => expect(login.checked).toBe(true));
    // Nothing about the service is stored on this device.
    expect(storageDump()).not.toMatch(/startAtLogin|serviceTrayIcon/);
  });
});

describe("2-way split (owner amendment 4)", () => {
  /** The panes beside each other in the window, and its vertical dividers. */
  function columns() {
    const body = screen.getByTestId("shell-body");
    const panes = [...body.children].filter((el) => el.getAttribute("role") !== "separator");
    const dividers = document.querySelectorAll("[role='separator'][aria-orientation='vertical']");
    return { panes: panes.map((el) => el.getAttribute("data-pane")), dividers: dividers.length };
  }

  it("shows exactly the left pane and the centre, with one vertical divider, on every screen", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings: { ...onboarded, devMode: true }, stepMs: 50 })} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    const visit: [string, () => void][] = [
      ["Home", () => fireEvent.click(within(nav).getByRole("button", { name: "Dashboard" }))],
      ["Agents", () => fireEvent.click(within(nav).getByRole("button", { name: "Agents" }))],
      ["Approvals", () => fireEvent.click(within(nav).getByRole("button", { name: /^Approvals/ }))],
      ["Settings", () => fireEvent.click(within(nav).getByRole("button", { name: "Settings" }))],
      ["Runs", () => fireEvent.click(within(nav).getByRole("button", { name: "Developer" }))],
      ["Fleet", () => fireEvent.click(screen.getByRole("tab", { name: "Fleet" }))],
      ["Board", () => fireEvent.click(screen.getByRole("tab", { name: "Board" }))],
      ["Panes", () => fireEvent.click(screen.getByRole("tab", { name: "Panes" }))],
      ["Manager", () => fireEvent.click(within(nav).getByRole("button", { name: "Manager, setup assistant" }))],
      ["# slack-agent", () => fireEvent.click(within(nav).getByRole("button", { name: /^Slack agent/ }))],
    ];
    for (const [heading, go] of visit) {
      go();
      expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeTruthy();
      expect({ heading, ...columns() }).toEqual({ heading, panes: ["left", "centre"], dividers: 1 });
      expect(screen.queryByRole("complementary")).toBeNull();
      expect(document.querySelector(".rail, .right-panel")).toBeNull();
      expect(screen.getByTestId("center-nav")).toBeTruthy();
    }
  });
});

describe("relaunch (core seam)", () => {
  it("keeps the host's names, theme and agents, and this device's onboarding, across a relaunch", async () => {
    const first = fakeServices({ settings: { ...DEFAULT_SETTINGS }, stepMs: 50 });
    const view = render(<App platform={browserPlatform} {...first} />);
    fireEvent.click(await screen.findByRole("button", { name: "Get started" }));
    await screen.findByText("Signed in");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "Atlas" } });
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Ada Park" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Home" }));
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByLabelText("Light"));
    view.unmount();
    first.core.dispose();

    const again = fakeServices({ host: first.host, device: first.device, stepMs: 50 });
    render(<App platform={browserPlatform} {...again} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
    expect(document.documentElement.dataset.theme).toBe("rlx-light");
    expect(screen.getByText("Ada's space")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Navigation" })).getByRole("button", { name: /^Approvals/ }));
    expect(within(await screen.findByTestId("drafts")).getAllByTestId("sign-off")[0]?.textContent).toBe("— Atlas, Ada Park's AI Agent");
  });
});

describe("this device's storage (core seam)", () => {
  it("keeps no product state on the device: only its device-local settings", async () => {
    await renderApp({ ...DEFAULT_SETTINGS });
    // Onboard, naming the agent; then use the app: a sent draft, the theme, Developer mode and its engine home.
    fireEvent.click(await screen.findByRole("button", { name: "Get started" }));
    await screen.findByText("Signed in");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "Atlas" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Home" }));
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Approvals/ }));
    fireEvent.click(within(await screen.findByTestId("drafts")).getAllByRole("button", { name: /Approve and send/ })[0]!);
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByLabelText("Light"));
    fireEvent.click(screen.getByRole("switch", { name: /Developer mode/ }));
    const home = screen.getByLabelText(/Engine home/);
    fireEvent.change(home, { target: { value: "~/.rlx-sandbox-2" } });
    fireEvent.click(within(home.closest("form") as HTMLElement).getByRole("button", { name: "Save" }));

    expect(document.documentElement.dataset.theme).toBe("rlx-light");
    expect(Object.keys(localStorage)).toEqual(["rlx.device.v1"]);
    expect(JSON.parse(localStorage.getItem("rlx.device.v1") ?? "{}")).toEqual({ onboarded: true, devMode: true, engineHome: "~/.rlx-sandbox-2", notifications: true });
    expect(storageDump()).not.toMatch(/Atlas|light|press kit|agentName|agents|sendModes|widgets|family|mode"/);
  });
});

