/**
 * The Engine interface: the UI's only boundary to agentic work.
 *
 * A TypeScript mirror of the `Engine` trait and its types in docs/architecture.md §2. The real
 * `RlxEngine` lives in the Rust core and talks to rlxd; the UI shell runs on `FakeEngine`
 * (./fake/), which implements the same shapes with scripted, mock data.
 */

export type RunId = string;

export type RunKind =
  | "task"
  | "widget_refresh"
  | "watch"
  | "check"
  | "send_executor"
  | "widget_author"
  | "parse_instruction";

export type ConnectorStatus = "connected" | "needs-auth" | "pending" | "failed";

export interface Connector {
  id: string;
  status: ConnectorStatus;
  tools: { name: string; access: "read" | "write" | "unknown" }[];
}

/** Which tools a run mounts: none (`--tools "" --strict-mcp-config`), or named connectors. */
export type Mount = { kind: "no_tools" } | { kind: "connectors"; connectors: string[] };

/**
 * Which Claude account a run uses: Auto (the host picks one where the run's connectors are
 * connected), or one pinned by its account id. Requests carry the choice. The app's own account
 * routing and its "Using account" pickers are deprecated (deprecated/src/core/accounts.ts).
 */
export type AccountChoice = { kind: "auto" } | { kind: "pinned"; account: string };

export const AUTO_ACCOUNT: AccountChoice = { kind: "auto" };

/**
 * One read call with a fixed input (architecture §8.2's WatchJob, ask H): the run makes only
 * this call, and its raw result is the output. A declarative widget's connector refresh.
 */
export interface PinnedCall {
  /**
   * A read tool of the run's one mounted connector. The core checks it is one before every run;
   * the engine (rlxd) must refuse any tool that isn't read-only too (follow-up for rlxd).
   */
  tool: string;
  input: Record<string, unknown>;
}

export interface RunRequest {
  /** Chosen by the core; also Claude Code's `--session-id`. */
  id: RunId;
  kind: RunKind;
  prompt: string;
  mount: Mount;
  /** A pinned read call: no prompt is followed, and no model turn is taken once rlxd can (ask H). */
  call?: PinnedCall;
  /**
   * The run's connectors (the brief's run request `connectors: [...]`, rlxd's `needs_connectors`):
   * the connector ids ("claude.ai Slack") Auto routes on, which must be "connected" in system/init
   * before the first turn.
   */
  needsConnectors: string[];
  outputSchema?: unknown;
  /** false = `--no-session-persistence`; only Tasks persist. */
  persist: boolean;
  /**
   * The job that fired this run: an agent's schedule (rlxd's `job_id`, echoed on `job.fired`).
   * Absent for one-off runs: the owner's tasks, widget refreshes, and chat turns.
   */
  jobId?: string;
  /**
   * The app agent this run is for: its job's runs (with `jobId`) and its channel's chat turns
   * (without). Opaque to rlxd. Agent identity never rides on the prompt.
   */
  agentId?: string;
  /** The job's opaque `loud` flag, echoed on `run.done` / `run.needs_you` (hub decision B.5). */
  loud?: boolean;
  /** Which Claude account runs it; Auto when absent. */
  account?: AccountChoice;
}

export interface ToolCall {
  tool: string;
  input: unknown;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "draft"; draft: string };

/** Sees every tool call; an unreachable gate means deny. Fixed when the engine is built. */
export interface ToolGate {
  decide(run: RunId, call: ToolCall): Promise<Decision>;
}

export interface Seq<T> {
  seq: number;
  event: T;
}

export type RunStatus = "done" | "failed" | "cancelled";

export type RunEvent =
  | { type: "started"; connectors: [string, ConnectorStatus][] }
  | { type: "text"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "tool_result"; tool: string; raw: unknown }
  | { type: "rate_limited"; until?: string }
  | { type: "question"; text: string }
  | { type: "finished"; status: RunStatus; output?: unknown; reason?: string };

/** The UI's view of a run's lifecycle (architecture §6). */
export type RunState = "queued" | "running" | "needs-you" | "done" | "failed";

export interface RunSummary {
  id: RunId;
  kind: RunKind;
  state: RunState;
  /** A display title, the prompt's first line. Only for showing: never parsed for identity. */
  title: string;
  startedAt: number;
  lastSeq: number;
  failureReason?: string;
  /** Echoed from the RunRequest. */
  jobId?: string;
  agentId?: string;
  loud?: boolean;
  account?: AccountChoice;
}

/**
 * One run as `run.get` returns it (hub decision A.1): its summary plus how it ended, durably,
 * so an outcome survives an rlxd restart and a closed app can deliver it later.
 */
export interface RunResult extends RunSummary {
  /** The final status, once it has finished. */
  status?: RunStatus;
  /** Its structured output, once done. */
  output?: unknown;
  finishedAt?: number;
}

/** `run.list`'s filters (hub decision A.1): one job's runs, newest first, at most `limit`. */
export interface RunFilter {
  jobId?: string;
  limit?: number;
}

export type EngineStatus =
  | { kind: "not-installed" }
  | { kind: "installing"; pct: number }
  | { kind: "incompatible"; protocol: number }
  | { kind: "signed-out" }
  | { kind: "ready"; account: string; plan: string };

export type SignInStep =
  | { kind: "open-url"; url: string }
  | { kind: "waiting" }
  | { kind: "signed-in"; account: string }
  | { kind: "error"; message: string };

export interface EngineInfo {
  protocolVersion: number;
  engineVersion: string;
  capabilities: string[];
}

export type Unsubscribe = () => void;

export interface Engine {
  /** The protocol-version handshake. */
  hello(): Promise<EngineInfo>;
  status(): Promise<EngineStatus>;
  /** Installs Claude Code (not-installed → signed-out), reporting progress from 0 to 100. */
  install(onProgress: (pct: number) => void): Promise<void>;
  /** Streams open-url, waiting, then signed-in or error. */
  signIn(onStep: (step: SignInStep) => void): Promise<void>;
  /** The connectors and their tools: the core checks a declarative widget's read tool against them. */
  connectors(): Promise<Connector[]>;
  run(req: RunRequest): Promise<RunId>;
  /** Everything the engine knows, live or ended, newest first; or one job's runs. */
  runs(filter?: RunFilter): Promise<RunSummary[]>;
  /** One run and how it ended (`run.get`); null if the engine doesn't know it. */
  getRun(run: RunId): Promise<RunResult | null>;
  /** Replays a run's events from `fromSeq`, then follows live. */
  attach(run: RunId, fromSeq: number, onEvent: (event: Seq<RunEvent>) => void): Unsubscribe;
  /** Only for runs the engine reports dead or waiting on the owner. */
  resume(run: RunId, reply?: string): Promise<void>;
  cancel(run: RunId): Promise<void>;
  /** Fires when any run's summary changes, so lists can re-read `runs()`. */
  onRunsChanged(listener: () => void): Unsubscribe;
  /**
   * Opens an https link in the owner's browser (the OS opener), after the core has checked it
   * against a widget's data and the owner clicked it. The main webview never opens windows.
   */
  openLink(url: string): Promise<void>;
}

/** Developer mode's reads (architecture §9): rlx's fleet, board and panes, through the engine. */
export type AgentState = "live" | "waiting" | "paused" | "exited" | "lost";

export interface FleetAgent {
  id: string;
  label: string;
  role: "manager" | "coder" | "tester" | "reviewer";
  project: string;
  state: AgentState;
  account: string;
  task?: string;
}

export interface BoardTask {
  id: string;
  title: string;
  status: "todo" | "doing" | "review" | "blocked" | "done";
  owner?: string;
}

export interface DeveloperEngine {
  fleet(): Promise<FleetAgent[]>;
  board(): Promise<BoardTask[]>;
  /** A read-only pane's text; `onFrame` fires with each new screen. */
  watchPane(agentId: string, onFrame: (text: string) => void): Unsubscribe;
  /** Hands off to `rlx ui` in the user's terminal. */
  openInTerminal(): Promise<void>;
}
