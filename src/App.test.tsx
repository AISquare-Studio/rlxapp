import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { browserPlatform } from "./platform/index.ts";
import { fakeServices } from "./test/fakeServices.ts";
import { RLX_MARK_PATHS } from "./brand/mark.ts";
import { DEFAULT_SETTINGS, type Settings } from "./state/model.ts";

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

async function renderApp(settings?: Partial<Settings>) {
  const services = fakeServices({ settings, stepMs: 50 });
  render(<App platform={browserPlatform} {...services} />);
  return services.engine;
}

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("./test/fakeXterm.ts")).FakeTerminal }));
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("./test/fakeXterm.ts")).FakeAddon }));
vi.mock("@xterm/addon-unicode11", async () => ({ Unicode11Addon: (await import("./test/fakeXterm.ts")).FakeAddon }));

describe("App", () => {
  it("opens on the fleet, with no setup first: the sidebar lists projects and agents, and its foot the dashboards and Settings", async () => {
    await renderApp({ ...DEFAULT_SETTINGS });
    expect(await screen.findByRole("heading", { level: 1, name: "Fleet" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Navigation" });
    const projects = within(nav).getByRole("list", { name: "Projects" });
    expect(await within(projects).findByRole("list", { name: "demo-app's agents" })).toBeTruthy();
    const dashboards = await within(nav).findByRole("list", { name: "Dashboards" });
    expect(await within(dashboards).findByRole("button", { name: "Main" })).toBeTruthy();
    expect(within(dashboards).getByRole("button", { name: "New dashboard" })).toBeTruthy();
    expect(within(dashboards).getByRole("button", { name: "Newly created" })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "Settings" })).toBeTruthy();
    // The preview's runs are the preview's only.
    expect(within(nav).getByRole("button", { name: "Runs (preview)" })).toBeTruthy();
    // No side column, no agents' chat list, no Pending on you.
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(within(nav).queryByRole("list", { name: "Agent channels" })).toBeNull();
    expect(screen.queryByTestId("pending-link")).toBeNull();
  });

  it("shows every screen: the fleet, a project's Manager, Board and Settings, an agent, a dashboard, Newly created and Settings", async () => {
    await renderApp();
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(await within(nav).findByRole("button", { name: /^demo-app:/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "demo-app" })).toBeTruthy();
    for (const label of ["Board", "Settings", "Manager"]) {
      fireEvent.click(screen.getByRole("tab", { name: label }));
      expect(screen.getByRole("tab", { name: label }).getAttribute("aria-selected")).toBe("true");
    }
    fireEvent.click(within(nav).getByRole("button", { name: /^coder-login:/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "coder-login" })).toBeTruthy();
    fireEvent.click(await within(nav).findByRole("button", { name: "Main" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Main" })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Newly created" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Newly created" })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: /Developer mode/ })).toBeNull();
  });

  it("keeps only Appearance (with the terminal font), Developer (where new agents start, the engine home), Agents (the dashboard tools) and About in Settings", async () => {
    await renderApp();
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    const headings = [...document.querySelectorAll(".settings__section h2")].map((h) => h.textContent);
    expect(headings).toEqual(["Appearance", "Developer", "Agents", "About"]);
    expect(screen.getByLabelText(/Engine home/)).toBeTruthy();
    expect(screen.getByLabelText("Terminal font family")).toBeTruthy();
    expect(screen.getByLabelText("Terminal font size")).toBeTruthy();
    expect(screen.getByRole("group", { name: "New agents start in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run setup again" })).toBeNull();
  });

  it("applies the theme and density to the document", async () => {
    await renderApp();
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

  it("streams a run's raw log and cancels it (the preview's Runs)", async () => {
    const engine = await renderApp();
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Runs (preview)" }));
    fireEvent.change(await screen.findByLabelText("New task"), { target: { value: "Draft the launch email" } });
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
    await renderApp();
    await screen.findByRole("heading", { level: 1, name: "Fleet" });
    const header = [...document.querySelectorAll(".titlebar__mark path")].map((p) => p.getAttribute("d"));
    expect(header).toEqual([...RLX_MARK_PATHS]);
    fireEvent.click(screen.getByRole("button", { name: "About rlx" }));
    const about = screen.getByRole("dialog", { name: "About rlx" });
    expect([...about.querySelectorAll("path")].map((p) => p.getAttribute("d"))).toContain(RLX_MARK_PATHS[0]);
    expect(await within(about).findByText(/browser preview/)).toBeTruthy();
  });
});

describe("budget measurement", () => {
  it("opens on the fleet and writes nothing to this device's storage when launched under the startup probe", async () => {
    const platform = { ...browserPlatform, appInfo: () => browserPlatform.appInfo().then((info) => ({ ...info, measuring: true })) };
    render(<App platform={platform} {...fakeServices({ stepMs: 50 })} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Fleet" })).toBeTruthy();
    expect(storageDump()).toBe("");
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
    render(<App platform={browserPlatform} {...fakeServices({ stepMs: 50 })} />);
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    await within(nav).findByRole("button", { name: /^demo-app:/ });
    await within(nav).findByRole("button", { name: "Main" });
    const visit: [string, () => void][] = [
      ["Main", () => fireEvent.click(within(nav).getByRole("button", { name: "Main" }))],
      ["Newly created", () => fireEvent.click(within(nav).getByRole("button", { name: "Newly created" }))],
      ["Settings", () => fireEvent.click(within(nav).getByRole("button", { name: "Settings" }))],
      ["Runs", () => fireEvent.click(within(nav).getByRole("button", { name: "Runs (preview)" }))],
      ["demo-app", () => fireEvent.click(within(nav).getByRole("button", { name: /^demo-app:/ }))],
      ["demo-app", () => fireEvent.click(screen.getByRole("tab", { name: "Board" }))],
      ["coder-login", () => fireEvent.click(within(nav).getByRole("button", { name: /^coder-login:/ }))],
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
  it("keeps the host's theme and this device's engine home across a relaunch", async () => {
    const first = fakeServices({ stepMs: 50 });
    const view = render(<App platform={browserPlatform} {...first} />);
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Navigation" })).getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByLabelText("Light"));
    fireEvent.click(screen.getByLabelText("Catppuccin"));
    const home = screen.getByLabelText(/Engine home/);
    fireEvent.change(home, { target: { value: "~/.rlx-sandbox-2" } });
    fireEvent.click(within(home.closest("form") as HTMLElement).getByRole("button", { name: "Save" }));
    view.unmount();
    first.core.dispose();

    const again = fakeServices({ host: first.host, device: first.device, stepMs: 50 });
    render(<App platform={browserPlatform} {...again} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Fleet" })).toBeTruthy();
    expect(document.documentElement.dataset.theme).toBe("catppuccin-latte");
    expect(again.core.snapshot().settings.engineHome).toBe("~/.rlx-sandbox-2");
  });
});

describe("this device's storage (core seam)", () => {
  it("keeps no product state on the device: only its device-local settings", async () => {
    await renderApp();
    const nav = await screen.findByRole("navigation", { name: "Navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByLabelText("Light"));
    const home = screen.getByLabelText(/Engine home/);
    fireEvent.change(home, { target: { value: "~/.rlx-sandbox-2" } });
    fireEvent.click(within(home.closest("form") as HTMLElement).getByRole("button", { name: "Save" }));

    expect(document.documentElement.dataset.theme).toBe("rlx-light");
    expect(Object.keys(localStorage)).toEqual(["rlx.device.v1"]);
    expect(JSON.parse(localStorage.getItem("rlx.device.v1") ?? "{}")).toEqual({ engineHome: "~/.rlx-sandbox-2", terminalFont: "", terminalFontSize: 13 });
    expect(storageDump()).not.toMatch(/light|widgets|family|mode"/);
  });
});
