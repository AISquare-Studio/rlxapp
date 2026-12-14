/**
 * Terminals: a fleet agent's real pane in the app (docs/architecture.md "Terminals").
 * These mirror the Rust core's types (src-tauri/src/terminal/backend.rs, fleet.rs).
 */

export type TerminalStatus = { state: "ready" } | { state: "no-fleet" } | { state: "unavailable"; reason: string };

/** Which backend holds an agent's terminal: rlx fleet ls's `host` (none means tmux). */
export type TerminalHost = "tmux" | "rlxd";

/** A tmux pane: its socket (a name, or an absolute path) and tmux's pane id. */
export interface TmuxTarget {
  host: "tmux";
  socket: string;
  paneId: string;
}

/** An rlxd PTY, by its id (32 lowercase hex digits). */
export interface RlxdTarget {
  host: "rlxd";
  ptyId: string;
}

/** What a view opens: the agent's tmux pane or rlxd PTY. Its host picks the backend in the core. */
export type PaneTarget = TmuxTarget | RlxdTarget;

/** Whether two targets are the same pane or PTY. */
export function sameTarget(a: PaneTarget | null, b: PaneTarget | null): boolean {
  if (!a || !b || a.host !== b.host) return false;
  if (a.host === "tmux" && b.host === "tmux") return a.socket === b.socket && a.paneId === b.paneId;
  return a.host === "rlxd" && b.host === "rlxd" && a.ptyId === b.ptyId;
}

/** An agent of the browser preview's terminals (backend.ts): what its stand-in screen is named for. */
export interface TerminalAgent {
  id: string;
  label: string;
  role: string | null;
  project: string;
  /** rlx's state (live, waiting, exited, …), or "unknown". */
  state: string;
  /** Which backend shows it: tmux or rlxd. */
  host: TerminalHost;
  /** Absent when it has no pane (or PTY) to show: it ended, or its host no longer has it. */
  target: PaneTarget | null;
  cols: number | null;
  rows: number | null;
}

/** What the user typed: text and bytes go as bytes, keys by tmux key name, pastes as pastes. */
export type TerminalInput = { kind: "text"; data: string } | { kind: "bytes"; data: number[] } | { kind: "key"; name: string } | { kind: "paste"; data: string };

export type ViewEvent =
  /** The whole screen: reset, size to cols x rows, write data. */
  | { kind: "screen"; cols: number; rows: number; data: string }
  | { kind: "output"; data: string }
  | { kind: "ended"; reason: string };

/** What the core says went wrong (TerminalError in backend.rs). */
export type TerminalFailure = { kind: "no-fleet" } | { kind: "unavailable" | "not-found" | "refused" | "tmux" | "rlxd"; message: string };

/**
 * The terminals the core shows: tmux panes and rlxd PTYs, the backend picked per agent by its
 * target's host. Closing a view never ends a pane, a PTY or its server, and `resize` sizes the
 * agent's window (or PTY), so it is only ever the user's explicit action.
 */
export interface TerminalBackend {
  status(): Promise<TerminalStatus>;
  open(target: PaneTarget, onEvent: (event: ViewEvent) => void): Promise<number>;
  write(view: number, input: TerminalInput): Promise<void>;
  resize(view: number, cols: number, rows: number): Promise<void>;
  /** Flow control: the view has written `units` more UTF-16 code units of output. */
  ack(view: number, units: number): void;
  close(view: number): Promise<void>;
}

export const NO_FLEET = "No rlx fleet is running";

/** Whether a failure says nothing can be shown here at all (no tmux and no rlxd agents). */
export function unavailableReason(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("kind" in error)) return null;
  const failure = error as TerminalFailure;
  return failure.kind === "unavailable" ? failure.message : null;
}

/** A failure's words for the user. */
export function failureText(error: unknown): string {
  if (error && typeof error === "object" && "kind" in error) {
    const failure = error as TerminalFailure;
    if (failure.kind === "no-fleet") return NO_FLEET;
    return failure.message;
  }
  return error instanceof Error ? error.message : String(error);
}
