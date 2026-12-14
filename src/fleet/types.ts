/**
 * The fleet shell's data: rlx's fleet, board and settings as the Rust core reads them through
 * rlx's JSON CLI (src-tauri/src/rlx/). These mirror its types. Projects are keyed on
 * `project.id`, never on the codename.
 */
import type { PaneTarget, TerminalBackend, TerminalHost, TerminalStatus } from "../terminal/types.ts";

export type Unsubscribe = () => void;

/** One agent row (src-tauri/src/rlx/listing.rs `FleetAgent`). */
export interface FleetAgent {
  id: string;
  label: string;
  role: string | null;
  /** rlx's state: working, waiting, attention, limited, paused, exited, lost, unknown, … */
  state: string;
  detail: string | null;
  accountSlot: number | null;
  taskId: string | null;
  branch: string | null;
  cwd: string | null;
  worktree: boolean;
  persona: string | null;
  model: string | null;
  effort: string | null;
  createdAt: string | null;
  endedAt: string | null;
  exitStatus: number | null;
  pausedAt: string | null;
  limitResetsAt: string | null;
  held: boolean;
  /** Which backend shows its terminal: tmux or rlxd (fleet ls's `host`; none means tmux). */
  host: TerminalHost;
  /** Its tmux pane or rlxd PTY, when it has one to show: the only kind a view may open. */
  target: PaneTarget | null;
  cols: number | null;
  rows: number | null;
}

/** One project (src-tauri/src/rlx/listing.rs `FleetProject`). */
export interface FleetProject {
  id: string;
  name: string;
  codename: string | null;
  root: string | null;
  group: string | null;
  pinned: boolean;
  captured: boolean;
  tmuxSession: string | null;
  /** Where new agents start (rlx 0.11.0); null on older rlx. */
  spawnHost: string | null;
  /**
   * The core's word: the relaxed tmux rule applies, so a tmux start (Spawn on tmux, a tmux agent's
   * Restart or Resume) may go while the fleet's tmux server is down, since this rlx starts the
   * server disclaimed from the app. macOS only; false once the run is strict.
   */
  startsTmux: boolean;
  /** rlx answered `fleet ls` for it; when false its agents are unknown, not none. */
  listed: boolean;
  agents: FleetAgent[];
  /** Ended agents rlx lists but the sidebar leaves out. */
  ended: number;
}

/**
 * One line of the fleet, as `rlx --json fleet ls --all --every-project [--follow]` prints them
 * (rlx 0.11.0, rlx fdd9fbcee): a project's snapshot, a removed project, or `synced` after a full
 * batch. The polled reads answer in the same lines, so both sources merge alike.
 */
export type FleetLine = { kind: "project"; project: FleetProject } | { kind: "removed"; id: string } | { kind: "synced"; projects: number };

export interface FleetRead {
  status: TerminalStatus;
  /** The fleet's tmux server is running. */
  server: boolean;
  problem: string | null;
  lines: FleetLine[];
}

/** Which projects a read asks rlx about. */
export interface ReadRequest {
  /** Only these (by id); every project, after a fresh `project list`, when absent. */
  projects?: string[];
  /** Also every project whose panes changed on the server since the last read. */
  changed?: boolean;
  /**
   * Of `projects`, only those whose panes printed since their last read (the core reads tmux's
   * window_activity), or not read for 5 minutes: a timed read of a quiet fleet asks rlx nothing.
   */
  ifActive?: boolean;
}

/** What the fleet server's watcher heard. */
export type WatchNotice = { kind: "windows" } | { kind: "sessions" } | { kind: "ended" };

/** What asking to follow did (src-tauri/src/rlx/follow.rs `FollowStart`). */
export type FollowStart =
  /** The stream runs: its events come to the listener. */
  | { state: "following" }
  /** No follow here (rlx before 0.11.0, no rlx, a private server): read instead. */
  | { state: "unsupported"; reason: string }
  /** The stream died lately, or this start failed (its spawn): ask again after `ms`. */
  | { state: "wait"; ms: number };

/** One event of the follow stream (src-tauri/src/rlx/follow.rs `FollowEvent`). */
export type FollowEvent =
  /** Lines, built as a read builds them; the start batch comes whole, ending in `synced`. */
  | { kind: "lines"; status: TerminalStatus; server: boolean; problem: string | null; lines: FleetLine[]; skipped: number }
  /**
   * The stream ended. `window`: the core ended it (the window was closed to hidden or
   * minimised), so follow again when it shows. `unsupported` (exit 2 before any line: rlx has no
   * follow): read instead for the app's run. Otherwise a death, or a start that failed for now
   * (`worked` false; `stalled`: no `synced` within a read's 15 s): read now, and follow again
   * after `retryMs`.
   */
  | { kind: "ended"; why: "exited" | "cap" | "stalled" | "window"; worked: boolean; unsupported: boolean; code: number | null; retryMs: number | null; detail: string | null };

/** What the app asks rlx to do (src-tauri/src/rlx/actions.rs `Action`). */
export type FleetAction =
  | { kind: "stop"; project: string; label: string; force?: boolean }
  | { kind: "restart"; project: string; label: string }
  /** A paused agent back: `fleet restart <label>`, as the TUI's Resume does. */
  | { kind: "resume"; project: string; label: string }
  /**
   * ONE running agent paused: `fleet pause <label> -P <project id>` (rlx cdf875981). Offered only
   * where `canPause` said yes; the core refuses it otherwise, and never sends it without its label.
   */
  | { kind: "pause"; project: string; label: string }
  | { kind: "tell"; project: string; label: string; text: string }
  | { kind: "spawn"; project: string; role: string; label?: string; task?: string; account?: string; prompt?: string };

/** rlx's answer to an action. */
export interface ActionOutcome {
  ok: boolean;
  error: string | null;
  ref: string | null;
  /** Shown as rlx wrote it. */
  hint: string | null;
  detail: string | null;
  data: unknown;
  /**
   * After a start that went while the fleet's tmux server was down: the id of the check that
   * follows it on its own (who owns the server rlx started, src-tauri/src/rlx/check.rs). Its
   * verdict is asked of `FleetBackend.checked` once this outcome is shown. Absent or null: no check.
   */
  check?: number | null;
}

/** `fleet.host` (rlx 0.11.0): where new agents start. */
export type HostSetting = { state: "set"; value: string } | { state: "unsupported" } | { state: "unknown"; detail: string };

export interface BoardTask {
  id: string;
  number: number | null;
  title: string;
  status: string;
  role: string | null;
  claimedBy: string | null;
  updatedAt: string | null;
  detail: string | null;
}

export interface BoardEvent {
  kind: string;
  ts: string | null;
  text: string | null;
}

export interface Board {
  tasks: BoardTask[];
  events: BoardEvent[];
}

/**
 * The fleet shell's backend: the Rust core in the app, made-up data in the browser preview.
 * Every read and action is one or more rlx processes, so callers ask only on cause.
 */
export interface FleetBackend {
  read(request: ReadRequest): Promise<FleetRead>;
  /** Starts listening to the fleet server's window changes; `onNotice` gets each one. */
  watch(onNotice: (notice: WatchNotice) => void): Promise<void>;
  /** Stops listening (the window is hidden). */
  unwatch(): Promise<void>;
  /**
   * Starts the one follow stream (`rlx --json fleet ls --all --every-project --follow`), ending
   * any there is; its events go to `onEvent`. `retry`: the user asked, so an rlx found without
   * follow, or a death's backoff, doesn't hold it back. A backend without it reads only.
   */
  follow?(onEvent: (event: FollowEvent) => void, retry: boolean): Promise<FollowStart>;
  /** Ends the follow stream (the window is hidden). */
  unfollow?(): Promise<void>;
  act(action: FleetAction): Promise<ActionOutcome>;
  /**
   * The verdict of the check that followed an action (its outcome's `check`), once it is in (it
   * waits while the check runs, at most rlx doctor's 15 s): why the server rlx started may not be
   * its own, a whole sentence (rlx doctor's 'fleet host tmux' row after "rlx doctor: ", why there
   * is no row, that rlx didn't answer with the server still down, or that the window was hidden
   * first). The run's tmux rule is strict from then on; the app tells the person, after
   * TMUX_OWNED. null: nothing to tell.
   */
  checked(check: number): Promise<string | null>;
  /**
   * Whether this rlx pauses ONE agent: its `fleet pause --help` names a label. The core asks rlx
   * once per run and keeps the answer; a pause that exits 2 turns it to no.
   */
  canPause(): Promise<boolean>;
  board(project: string): Promise<Board>;
  host(): Promise<HostSetting>;
  setHost(value: string): Promise<HostSetting>;
  /** The agents' terminals. */
  readonly terminals: TerminalBackend;
}

/** What the app says instead of starting a fleet (mirrors START_FLEET in src-tauri/src/rlx/mod.rs). */
export const START_FLEET = "Start the fleet from a terminal first (rlx fleet spawn …)";

/** What the app tells the person, before the check's own words, when a check's verdict is a notice. */
export const TMUX_OWNED = "The fleet's tmux server may stop when rlx.app quits: restart the fleet from a terminal (rlx fleet spawn …).";

/** A tmux start with the server down while a check is pending (mirrors CHECK_PENDING_CODE and CHECK_PENDING in src-tauri/src/rlx/check.rs). */
export const CHECK_PENDING_CODE = "check_pending";
export const CHECK_PENDING = "rlx.app is still checking who owns the fleet's tmux server after an earlier start. Try again in a moment.";

/** A pause rlx couldn't read as one agent's (mirrors PAUSE_UNSUPPORTED and PAUSE_NEEDS in src-tauri/src/rlx/actions.rs). */
export const PAUSE_UNSUPPORTED = "pause_unsupported";
export const PAUSE_NEEDS = "This rlx can't pause one agent; it needs rlx 0.11.0.";

/** States in which an agent has a process (the TUI's PROCESS_STATES). */
export const PROCESS_STATES = new Set(["working", "waiting", "attention", "limited", "unknown"]);

export function isLive(agent: FleetAgent): boolean {
  return PROCESS_STATES.has(agent.state);
}

/** A new agent's label: rlx's `^[a-z][a-z0-9-]{1,23}$`. */
export const LABEL_MAX = 24;
export const LABEL_RULE = /^[a-z][a-z0-9-]{1,23}$/;

/** The roles the Spawn dialog offers (the TUI's, `agent` being none). */
export const ROLES = ["coder", "tester", "reviewer", "validator", "ui-tester", "manager", "agent"] as const;
