/**
 * Terminals: a fleet agent's real pane in the app (docs/architecture.md "Terminals").
 * These mirror the Rust core's types (src-tauri/src/terminal/backend.rs, fleet.rs).
 */

export type TerminalStatus = { state: "ready" } | { state: "no-fleet" } | { state: "unavailable"; reason: string };

/** Where a pane is: a tmux socket (a name, or an absolute path) and tmux's pane id. */
export interface PaneTarget {
  socket: string;
  paneId: string;
}

/** One agent row: rlx's word for it, joined with its pane. */
export interface TerminalAgent {
  id: string;
  label: string;
  role: string | null;
  project: string;
  /** rlx's state (live, waiting, exited, …), or "unknown". */
  state: string;
  /** Which backend shows it: "tmux" today. */
  host: string;
  /** Absent when it has no pane to show (ended, or on another host). */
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
export type TerminalFailure = { kind: "no-fleet" } | { kind: "unavailable" | "not-found" | "refused" | "tmux"; message: string };

/**
 * A terminal host: tmux now, rlxd later. Closing a view never ends a pane or its server, and
 * `resize` sizes the agent's window, so it is only ever the user's explicit action.
 */
export interface TerminalBackend {
  status(): Promise<TerminalStatus>;
  agents(): Promise<TerminalAgent[]>;
  open(target: PaneTarget, onEvent: (event: ViewEvent) => void): Promise<number>;
  write(view: number, input: TerminalInput): Promise<void>;
  resize(view: number, cols: number, rows: number): Promise<void>;
  /** Flow control: the view has written `units` more UTF-16 code units of output. */
  ack(view: number, units: number): void;
  close(view: number): Promise<void>;
}

export const NO_FLEET = "No rlx fleet is running";

/** A failure's words for the user. */
export function failureText(error: unknown): string {
  if (error && typeof error === "object" && "kind" in error) {
    const failure = error as TerminalFailure;
    if (failure.kind === "no-fleet") return NO_FLEET;
    return failure.message;
  }
  return error instanceof Error ? error.message : String(error);
}
