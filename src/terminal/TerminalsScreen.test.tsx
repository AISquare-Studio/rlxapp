import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browserPlatform } from "../platform/index.ts";
import { AppProvider } from "../state/AppProvider.tsx";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";
import { PREVIEW_AGENTS, previewTerminalBackend } from "./backend.ts";
import TerminalsScreen from "./TerminalsScreen.tsx";
import type { PaneTarget, TerminalAgent, TerminalBackend, ViewEvent } from "./types.ts";

// The view itself (xterm.js, its input and flow control) is TerminalView.test.tsx's: here it is
// a stand-in that opens its target as the real one does, so the test sees which target, and so
// which backend in the core, each agent opens through.
vi.mock("./TerminalView.tsx", async () => {
  const { useEffect } = await import("react");
  return {
    TerminalView({ label, target, backend }: { label: string; target: PaneTarget; backend: TerminalBackend }) {
      useEffect(() => {
        void backend.open(target, () => undefined);
      }, [backend, target]);
      return <div data-testid="terminal-view" aria-label={`${label} terminal`} />;
    },
  };
});

const PTY = "0123456789abcdef0123456789abcdef";

/** rlx 0.11.0's mixed fleet: one agent in tmux, one on rlxd, one ended. */
const MIXED: TerminalAgent[] = [
  { id: "a1", label: "manager", role: "manager", project: "demo", state: "live", host: "tmux", target: { host: "tmux", socket: "asq", paneId: "%3" }, cols: 80, rows: 24 },
  { id: "a2", label: "coder-pty", role: "coder", project: "demo", state: "live", host: "rlxd", target: { host: "rlxd", ptyId: PTY }, cols: 80, rows: 24 },
  { id: "a3", label: "coder-gone", role: "coder", project: "demo", state: "exited", host: "rlxd", target: null, cols: null, rows: null },
];

function fakeBackend(agents: () => Promise<TerminalAgent[]>) {
  const opened: PaneTarget[] = [];
  const backend: TerminalBackend = {
    status: () => Promise.resolve({ state: "ready" }),
    agents,
    open(target) {
      opened.push(target);
      return Promise.resolve(opened.length);
    },
    write: () => Promise.resolve(),
    resize: () => Promise.resolve(),
    ack: () => undefined,
    close: () => Promise.resolve(),
  };
  return { backend, opened };
}

async function mount(backend: TerminalBackend) {
  render(
    <AppProvider {...fakeServices({ settings: { ...DEFAULT_SETTINGS }, stepMs: 20, seed: false })} platform={browserPlatform}>
      <TerminalsScreen backend={backend} />
    </AppProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
}

function agentButton(name: RegExp) {
  return within(screen.getByRole("region", { name: "Agents" })).getByRole("button", { name });
}

beforeEach(() => localStorage.clear());

describe("Developer › Terminals with a mixed fleet", () => {
  it("marks each agent with where its terminal runs", async () => {
    await mount(fakeBackend(() => Promise.resolve(MIXED)).backend);
    const tmux = agentButton(/^manager/);
    const rlxd = agentButton(/^coder-pty/);
    expect(within(tmux).getByTitle("Runs in tmux").textContent).toBe("tmux");
    expect(within(rlxd).getByTitle("Runs in rlxd").textContent).toBe("rlxd");
    // An agent its host no longer has stays listed, marked, and can't be opened.
    const gone = agentButton(/^coder-gone/);
    expect(within(gone).getByTitle("Runs in rlxd").textContent).toBe("rlxd");
    expect(gone).toHaveProperty("disabled", true);
  });

  it("opens each agent through its own host's target", async () => {
    const { backend, opened } = fakeBackend(() => Promise.resolve(MIXED));
    await mount(backend);
    fireEvent.click(agentButton(/^coder-pty/));
    await act(async () => {
      await Promise.resolve();
    });
    expect(opened).toEqual([{ host: "rlxd", ptyId: PTY }]);
    fireEvent.click(agentButton(/^manager/));
    await act(async () => {
      await Promise.resolve();
    });
    expect(opened).toEqual([
      { host: "rlxd", ptyId: PTY },
      { host: "tmux", socket: "asq", paneId: "%3" },
    ]);
    expect(screen.getAllByTestId("terminal-view")).toHaveLength(2);
  });

  it("says why nothing can be shown when listing finds no tmux and no rlxd agent", async () => {
    const reason = "tmux isn't installed";
    await mount(fakeBackend(() => Promise.reject({ kind: "unavailable", message: reason })).backend);
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
  });

  it("says what went wrong in the list for any other failure", async () => {
    await mount(fakeBackend(() => Promise.reject({ kind: "rlxd", message: "rlxd isn't running" })).backend);
    expect(within(screen.getByRole("region", { name: "Agents" })).getByText("rlxd isn't running")).toBeTruthy();
  });
});

describe("the browser preview's fleet", () => {
  it("has an agent on rlxd, and opens it by its pty id", async () => {
    const rlxd = PREVIEW_AGENTS.filter((a) => a.host === "rlxd");
    expect(rlxd).toHaveLength(1);
    const [agent] = rlxd as [TerminalAgent];
    expect(agent.target).toEqual({ host: "rlxd", ptyId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const preview = previewTerminalBackend();
    const events: ViewEvent[] = [];
    await preview.open(agent.target as PaneTarget, (e) => events.push(e));
    await Promise.resolve();
    expect(events[0]).toMatchObject({ kind: "screen" });
    expect((events[0] as { data: string }).data).toContain(`agent preview: ${agent.label}`);
  });

  it("keeps every tmux agent's target tagged tmux", () => {
    for (const agent of PREVIEW_AGENTS.filter((a) => a.target)) {
      expect(agent.target?.host).toBe(agent.host);
    }
  });
});
