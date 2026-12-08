/**
 * The terminal backend the screen uses: the Rust core inside the app (which picks tmux or rlxd
 * per agent by its target's host), a preview stand-in in a plain browser (`npm run dev`, UI
 * tests), where there is no tmux or rlxd to read.
 */
import { isTauri } from "@tauri-apps/api/core";
import {
  nativeTerminalAck,
  nativeTerminalAgents,
  nativeTerminalClose,
  nativeTerminalOpen,
  nativeTerminalResize,
  nativeTerminalStatus,
  nativeTerminalWrite,
} from "../engine/adapter/native.ts";
import { sameTarget, type PaneTarget, type TerminalAgent, type TerminalBackend, type TerminalInput, type ViewEvent } from "./types.ts";

export const nativeTerminalBackend: TerminalBackend = {
  status: nativeTerminalStatus,
  agents: nativeTerminalAgents,
  open: nativeTerminalOpen,
  write: nativeTerminalWrite,
  resize: nativeTerminalResize,
  ack(view, units) {
    void nativeTerminalAck(view, units).catch(() => undefined);
  },
  close: nativeTerminalClose,
};

/** The preview's one agent on rlxd's PTY host: its PTY's id (the fleet preview's, src/fleet/preview.ts, too). */
export const PREVIEW_PTY = "0123456789abcdef0123456789abcdef";

/** The preview's fleet: tmux agents and one on rlxd's PTY host, as a mixed rlx 0.11.0 fleet lists them. */
export const PREVIEW_AGENTS: TerminalAgent[] = [
  { id: "preview-manager", label: "manager", role: "manager", project: "demo-app", state: "live", host: "tmux", target: { host: "tmux", socket: "preview", paneId: "%1" }, cols: 100, rows: 30 },
  { id: "preview-coder", label: "coder-login", role: "coder", project: "demo-app", state: "waiting", host: "tmux", target: { host: "tmux", socket: "preview", paneId: "%2" }, cols: 100, rows: 30 },
  { id: "preview-reviewer", label: "reviewer", role: "reviewer", project: "demo-app", state: "live", host: "rlxd", target: { host: "rlxd", ptyId: PREVIEW_PTY }, cols: 100, rows: 30 },
  { id: "preview-old", label: "coder-old", role: "coder", project: "demo-app", state: "exited", host: "tmux", target: null, cols: null, rows: null },
];

const ESC = "\x1b";
const dim = (s: string) => `${ESC}[2m${s}${ESC}[22m`;
const bold = (s: string) => `${ESC}[1m${s}${ESC}[22m`;
const fg = (n: number, s: string) => `${ESC}[38;5;${n}m${s}${ESC}[39m`;
/** 24-bit colours, as agents draw their diffs. */
const rgb = (fore: string, back: string, s: string) => `${ESC}[38;2;${fore}m${ESC}[48;2;${back}m${s}${ESC}[0m`;

/** A made-up agent screen for the preview: colours, box drawing, wide characters, a prompt. */
function previewScreen(label: string, cols: number): string {
  const line = "─".repeat(cols - 2);
  const pad = (s: string, visible: number) => s + " ".repeat(Math.max(0, cols - 4 - visible));
  const rows = [
    fg(173, `╭${line}╮`),
    `${fg(173, "│")} ${pad(`${fg(173, "✻")} ${bold(`agent preview: ${label}`)}`, 17 + label.length)} ${fg(173, "│")}`,
    `${fg(173, "│")} ${pad(dim("A stand-in screen: the app shows the real pane."), 48)} ${fg(173, "│")}`,
    fg(173, `╰${line}╯`),
    "",
    `${dim(">")} Fix the flaky login test`,
    "",
    `${fg(114, "●")} I'll read the test first.`,
    `  ${dim("⎿")}  Read ${bold("tests/login.test.ts")} ${dim("(42 lines)")}`,
    "",
    `${fg(114, "●")} The retry races the session cookie. ${fg(81, "漢字")} and emoji 🙂 keep their width.`,
    "",
    `${fg(214, "●")} Update(${bold("src/login.ts")})`,
    `  ${dim("⎿")}  ${rgb("190;255;200", "20;60;34", "+ await session.ready();")}`,
    `     ${rgb("255;190;190", "80;24;30", "- setTimeout(retry, 10);")}`,
    "",
    `${dim(`╭${line}╮`)}`,
    `${dim("│")} > ${" ".repeat(cols - 5)}${dim("│")}`,
    `${dim(`╰${line}╯`)}`,
    `  ${dim("? for shortcuts")}`,
  ];
  return `${rows.join("\r\n")}${ESC}[18;5H`;
}

/** The preview: made-up agents whose screens echo what is typed. */
export function previewTerminalBackend(): TerminalBackend {
  const views = new Map<number, { onEvent: (event: ViewEvent) => void; target: PaneTarget; line: string }>();
  let next = 1;
  return {
    status: () => Promise.resolve({ state: "ready" }),
    agents: () => Promise.resolve(PREVIEW_AGENTS),
    open(target, onEvent) {
      const view = next++;
      const agent = PREVIEW_AGENTS.find((a) => sameTarget(a.target, target));
      views.set(view, { onEvent, target, line: "" });
      queueMicrotask(() => onEvent({ kind: "screen", cols: 100, rows: 30, data: previewScreen(agent?.label ?? "agent", 100) }));
      return Promise.resolve(view);
    },
    write(view, input: TerminalInput) {
      const v = views.get(view);
      if (!v) return Promise.resolve();
      let echo = "";
      if (input.kind === "text" || input.kind === "paste") echo = input.data.replace(/\n/g, " ");
      if (input.kind === "key" && input.name === "BSpace" && v.line) echo = "\b \b";
      if (input.kind === "key" && input.name === "Enter") echo = `${ESC}[2K\r${dim("│")} > `;
      v.line = input.kind === "key" && input.name === "Enter" ? "" : v.line + echo;
      if (echo) v.onEvent({ kind: "output", data: echo });
      return Promise.resolve();
    },
    resize: () => Promise.resolve(),
    ack: () => undefined,
    close(view) {
      views.delete(view);
      return Promise.resolve();
    },
  };
}

let chosen: TerminalBackend | null = null;

/** The core's backend inside the app, the preview's elsewhere. */
export function terminalBackend(): TerminalBackend {
  chosen ??= isTauri() ? nativeTerminalBackend : previewTerminalBackend();
  return chosen;
}
