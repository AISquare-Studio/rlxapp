import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RLX_LIGHT_THEME, RLX_THEME } from "../theme/themes.ts";
import { TerminalView } from "./TerminalView.tsx";
import type { TerminalBackend, TerminalInput, ViewEvent } from "./types.ts";
import { xtermTheme } from "./xtermTheme.ts";

/** xterm.js needs a real canvas; this stand-in keeps its seams: the key handler, focus, writes. */
const fake = vi.hoisted(() => {
  const created: FakeTerminal[] = [];
  class FakeTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    written = "";
    unicode = { activeVersion: "6" };
    parser = {
      registerCsiHandler: () => ({ dispose() {} }),
      registerDcsHandler: () => ({ dispose() {} }),
      registerOscHandler: () => ({ dispose() {} }),
    };
    textarea: HTMLTextAreaElement | null = null;
    keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      created.push(this);
    }
    open(element: HTMLElement) {
      const textarea = document.createElement("textarea");
      textarea.setAttribute("aria-label", "Terminal input");
      textarea.addEventListener("keydown", (ev) => this.keyHandler?.(ev));
      element.appendChild(textarea);
      this.textarea = textarea;
    }
    loadAddon() {}
    attachCustomKeyEventHandler(handler: (ev: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    onData() {
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    focus() {
      this.textarea?.focus();
    }
    blur() {
      this.textarea?.blur();
    }
    write(data: string, done?: () => void) {
      this.written += data;
      done?.();
    }
    reset() {
      this.written = "";
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    dispose() {}
  }
  return { created, FakeTerminal };
});

vi.mock("@xterm/xterm", () => ({ Terminal: fake.FakeTerminal }));
const webgl = vi.hoisted(() => ({ live: 0 }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    constructor() {
      webgl.live += 1;
    }
    onContextLoss() {}
    dispose() {
      webgl.live -= 1;
    }
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class { activate() {} dispose() {} } }));

function backend() {
  const writes: TerminalInput[] = [];
  const closed: number[] = [];
  const b: TerminalBackend = {
    status: () => Promise.resolve({ state: "ready" }),
    agents: () => Promise.resolve([]),
    open(_target, onEvent: (e: ViewEvent) => void) {
      onEvent({ kind: "screen", cols: 100, rows: 30, data: "\x1b[31mhello" });
      return Promise.resolve(7);
    },
    write(_view, input) {
      writes.push(input);
      return Promise.resolve();
    },
    resize: () => Promise.resolve(),
    ack: () => undefined,
    close(view) {
      closed.push(view);
      return Promise.resolve();
    },
  };
  return { b, writes, closed };
}

async function mount(theme = RLX_THEME) {
  const io = backend();
  const view = render(<TerminalView label="manager" target={{ host: "tmux", socket: "asq", paneId: "%3" }} backend={io.b} theme={theme} active />);
  await act(async () => {
    await Promise.resolve();
  });
  return { ...io, view, term: fake.created[fake.created.length - 1] };
}

describe("a terminal view", () => {
  it("F12 moves focus back to the app; every other key goes to the agent", async () => {
    const { writes, term } = await mount();
    const input = screen.getByLabelText("Terminal input");
    const frame = screen.getByTestId("terminal-view");
    const appShortcut = vi.fn<(ev: KeyboardEvent) => void>();
    window.addEventListener("keydown", appShortcut);
    act(() => input.focus());

    // Tab and Escape would move focus or close things in the app: here they are the agent's.
    expect(fireEvent.keyDown(input, { key: "Tab", code: "Tab" })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "Escape", code: "Escape" })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "c", code: "KeyC", ctrlKey: true })).toBe(false);
    expect(writes).toEqual([
      { kind: "key", name: "Tab" },
      { kind: "key", name: "Escape" },
      { kind: "key", name: "C-c" },
    ]);
    expect(document.activeElement).toBe(input);
    expect(appShortcut).not.toHaveBeenCalled();

    // F12: not sent; focus goes to the view's frame, in the app's tab order.
    fireEvent.keyDown(input, { key: "F12", code: "F12" });
    expect(writes).toHaveLength(3);
    expect(document.activeElement).toBe(frame);

    // Enter on the frame hands the keys back to the terminal.
    fireEvent.keyDown(frame, { key: "Enter" });
    expect(document.activeElement).toBe(input);
    window.removeEventListener("keydown", appShortcut);
    expect(term?.written).toContain("hello");
  });

  it("sizes the terminal to the pane, never the pane to the view", async () => {
    const { term } = await mount();
    expect([term?.cols, term?.rows]).toEqual([100, 30]);
  });

  it("draws in the current theme's colours, and follows a theme change", async () => {
    const { view, term } = await mount(RLX_THEME);
    expect(term?.options.theme).toEqual(xtermTheme(RLX_THEME));
    view.rerender(<TerminalView label="manager" target={{ host: "tmux", socket: "asq", paneId: "%3" }} backend={backend().b} theme={RLX_LIGHT_THEME} active />);
    expect(term?.options.theme).toEqual(xtermTheme(RLX_LIGHT_THEME));
  });

  it("draws with WebGL only while shown", async () => {
    webgl.live = 0;
    const { view, b } = await mount();
    expect(webgl.live).toBe(1);
    const props = { label: "manager", target: { host: "tmux" as const, socket: "asq", paneId: "%3" }, backend: b, theme: RLX_THEME };
    view.rerender(<TerminalView {...props} active={false} />);
    expect(webgl.live).toBe(0);
    view.rerender(<TerminalView {...props} active />);
    expect(webgl.live).toBe(1);
  });

  it("takes the font from Settings, and a change applies to the open view at once", async () => {
    const io = backend();
    const target = { host: "tmux", socket: "asq", paneId: "%3" } as const;
    const view = render(<TerminalView label="manager" target={target} backend={io.b} theme={RLX_THEME} active />);
    const term = fake.created[fake.created.length - 1]!;
    // No family chosen: the theme's monospace, at the base size.
    expect(term.options.fontSize).toBe(13);
    expect(String(term.options.fontFamily)).not.toMatch(/^"/);
    view.rerender(<TerminalView label="manager" target={target} backend={io.b} theme={RLX_THEME} active font={{ family: "Iosevka Term", size: 16 }} />);
    expect(term.options.fontSize).toBe(16);
    expect(String(term.options.fontFamily)).toMatch(/^"Iosevka Term", /);
    expect(screen.getByTestId("terminal-view").dataset.font).toBe(term.options.fontFamily);
    // A list is taken as written.
    view.rerender(<TerminalView label="manager" target={target} backend={io.b} theme={RLX_THEME} active font={{ family: "Menlo, monospace", size: 12 }} />);
    expect(String(term.options.fontFamily)).toMatch(/^Menlo, monospace, /);
    expect(term.options.fontSize).toBe(12);
  });

  it("closes its view (and only that) when it goes", async () => {
    const { view, closed } = await mount();
    view.unmount();
    expect(closed).toEqual([7]);
  });
});
