/**
 * The browser preview's fleet (`npm run dev`, the UI tests): made-up projects and agents whose
 * states follow the actions, over the preview's terminals. The app never uses it: inside the
 * app every fleet view comes from rlx (./backend.ts).
 *
 * The browser checks pick its situation through `window.rlxPreviewFleet` (e2e/web/helpers.ts):
 * no fleet server, a `fleet.host` setting, a spawn that rlx refuses with host_unavailable, an rlx
 * that can't pause one agent, or the core's relaxed tmux rule (with the check after a start, and its
 * notice).
 */
import { PREVIEW_PTY, previewTerminalBackend } from "../terminal/backend.ts";
import { CHECK_PENDING, CHECK_PENDING_CODE, PAUSE_NEEDS, PAUSE_UNSUPPORTED, PROCESS_STATES, type ActionOutcome, type Board, type FleetAction, type FleetAgent, type FleetBackend, type FleetLine, type FleetProject, type HostSetting, type WatchNotice } from "./types.ts";

export interface PreviewFleetOptions {
  /** The fleet's tmux server runs (default true). */
  server?: boolean;
  /** `fleet.host` as rlx says it; unsupported (rlx 0.10.2.1) by default. */
  host?: HostSetting;
  /** rlx refuses spawns with host_unavailable and this hint. */
  spawnHint?: string;
  /** rlx refuses Restart and Resume with host_unavailable and this hint (the agent's own host can't start). */
  restartHint?: string;
  /** No projects at all. */
  empty?: boolean;
  /** rlx pauses one agent (`fleet pause <label>`, rlx 0.11.0); default true. */
  pause?: boolean;
  /** Its help names a label, yet the pause exits 2 (the core's answer to that). */
  pauseExit2?: boolean;
  /** rlx refuses a pause with this error (shown as rlx wrote it). */
  pauseRefusal?: { error: string; detail: string; hint?: string };
  /**
   * The core says the relaxed tmux rule applies (macOS, an rlx that starts the tmux server
   * disclaimed, tmux 3.2 or newer): every project's `startsTmux`, until the run is strict.
   */
  startsTmux?: boolean;
  /**
   * After a start that went with the server down, the core couldn't tell the server is its own:
   * the check that follows the outcome answers this notice (a whole sentence, as the core words
   * it), and the run is strict from then on (no project starts tmux).
   */
  tmuxNotice?: string;
}

/** The hint the preview's refused spawn shows (as rlx would word one). */
export const PREVIEW_HOST_HINT = "rlxd isn't running. Start it with `rlx service start`, then spawn again.";

const T0 = "2026-12-07T09:00:00Z";

function agent(id: string, label: string, role: string, state: string, slot: number, pane: string | null, extra: Partial<FleetAgent> = {}): FleetAgent {
  return {
    id,
    label,
    role,
    state,
    detail: null,
    accountSlot: slot,
    taskId: null,
    branch: null,
    cwd: "/work/demo-app",
    worktree: false,
    persona: null,
    model: "claude-opus-5-5",
    effort: null,
    createdAt: T0,
    endedAt: null,
    exitStatus: null,
    pausedAt: null,
    limitResetsAt: null,
    held: false,
    host: "tmux",
    target: pane ? { host: "tmux", socket: "preview", paneId: pane } : null,
    cols: pane ? 100 : null,
    rows: pane ? 30 : null,
    ...extra,
  };
}

function seed(): FleetProject[] {
  const project = (id: string, name: string, codename: string, agents: FleetAgent[], extra: Partial<FleetProject> = {}): FleetProject => ({
    id,
    name,
    codename,
    root: `/work/${name}`,
    group: null,
    pinned: false,
    captured: false,
    tmuxSession: `asq-${codename}`,
    spawnHost: null,
    startsTmux: false,
    listed: true,
    agents,
    ended: 3,
    ...extra,
  });
  return [
    project("prj_preview_app", "demo-app", "amber-otter", [
      agent("agt_p1", "manager", "manager", "waiting", 1, "%1"),
      agent("agt_p2", "coder-login", "coder", "working", 2, "%2", {
        taskId: "tsk_login",
        branch: "fleet/amber-otter/login",
        worktree: true,
        cwd: "/work/demo-app/.worktrees/coder-login",
        createdAt: "2026-12-07T09:05:00Z",
      }),
      agent("agt_p3", "tester-login", "tester", "attention", 3, "%3", { detail: "asks: run the e2e suite?", createdAt: "2026-12-07T09:10:00Z" }),
      agent("agt_p4", "reviewer-pricing", "reviewer", "paused", 1, null, { pausedAt: "2026-12-07T09:40:00Z", createdAt: "2026-12-07T09:12:00Z" }),
      // On rlxd (rlx 0.11.0's mixed fleet): its terminal is a PTY, opened by its id.
      agent("agt_p7", "reviewer", "reviewer", "working", 2, null, {
        host: "rlxd",
        target: { host: "rlxd", ptyId: PREVIEW_PTY },
        cols: 100,
        rows: 30,
        createdAt: "2026-12-07T09:14:00Z",
      }),
    ]),
    project("prj_preview_api", "demo-api", "blue-heron", [
      agent("agt_p5", "manager", "manager", "limited", 2, "%4", { limitResetsAt: "2026-12-07T14:00:00Z", detail: "limit resets 14:00" }),
      agent("agt_p6", "coder-rate-limit", "coder", "exited", 4, null, { endedAt: "2026-12-07T09:50:00Z", exitStatus: 0, detail: "exit 0", createdAt: "2026-12-07T09:20:00Z" }),
    ]),
    project("prj_preview_site", "demo-site", "quiet-lynx", [], { ended: 12 }),
  ];
}

const BOARD: Board = {
  tasks: [
    { id: "tsk_login", number: 12, title: "Fix the flaky login test", status: "doing", role: "coder", claimedBy: "coder-login", updatedAt: "2026-12-07T09:30:00Z", detail: "objective: the login e2e test passes ten runs in a row.\nwhy: it fails one run in five on CI." },
    { id: "tsk_e2e", number: 13, title: "Run the e2e suite on the login fix", status: "todo", role: "tester", claimedBy: null, updatedAt: "2026-12-07T09:31:00Z", detail: null },
    { id: "tsk_price", number: 11, title: "Review the pricing table", status: "review", role: "reviewer", claimedBy: "reviewer-pricing", updatedAt: "2026-12-07T09:20:00Z", detail: null },
    { id: "tsk_docs", number: 9, title: "Write the setup guide", status: "blocked", role: "coder", claimedBy: null, updatedAt: "2026-12-07T08:00:00Z", detail: "Waits on the installer." },
    { id: "tsk_old", number: 4, title: "Set up CI", status: "done", role: "coder", claimedBy: null, updatedAt: "2026-12-06T08:00:00Z", detail: null },
  ],
  events: [
    { kind: "team.task_claimed", ts: "2026-12-07T09:05:00Z", text: "Fix the flaky login test" },
    { kind: "team.note", ts: "2026-12-07T09:30:00Z", text: "The retry races the session cookie." },
  ],
};

const ok = (data: unknown = {}): ActionOutcome => ({ ok: true, error: null, ref: null, hint: null, detail: null, data });
const failed = (error: string, detail: string, hint: string | null = null, ref: string | null = null): ActionOutcome => ({ ok: false, error, ref, hint, detail, data: { error, detail, hint, ref } });

/** The preview's fleet: made-up, in memory, following its own actions. */
export function previewFleetBackend(options: PreviewFleetOptions = {}): FleetBackend {
  const server = options.server ?? true;
  let host: HostSetting = options.host ?? { state: "unsupported" };
  let projects = options.empty ? [] : seed();
  let next = 10;
  let canPause = options.pause ?? true;
  const listeners = new Set<(notice: WatchNotice) => void>();
  // As the core gates them: a spawn by fleet.host, a restart or resume by the agent's own host;
  // a tmux start with the server down only where the relaxed rule applies, until the run is strict.
  const spawnHostRunning = () => server || (host.state === "set" && host.value === "rlxd");
  let strict = false;
  const relaxed = () => Boolean(options.startsTmux) && !strict;
  // The check after such a start, as the core runs it: pending until its verdict is asked for,
  // and meanwhile no other tmux start goes with the server down.
  let checks = 0;
  let pending: number | null = null;
  const find = (project: string, label: string) => projects.find((p) => p.id === project)?.agents.find((a) => a.label === label);
  const set = (project: string, label: string, patch: Partial<FleetAgent>) => {
    projects = projects.map((p) => (p.id === project ? { ...p, agents: p.agents.map((a) => (a.label === label ? { ...a, ...patch } : a)) } : p));
  };
  const notify = () => queueMicrotask(() => listeners.forEach((l) => l({ kind: "windows" })));
  // What rlx does for each action, once the gates let it go.
  const run = (action: FleetAction): Promise<ActionOutcome> => {
    switch (action.kind) {
      case "stop": {
        const a = find(action.project, action.label);
        if (!a) return Promise.resolve(failed("no_such_agent", `no live agent '${action.label}'`));
        if (a.state === "exited" || a.state === "paused") {
          projects = projects.map((p) => (p.id === action.project ? { ...p, agents: p.agents.filter((x) => x.label !== action.label), ended: p.ended + 1 } : p));
        } else set(action.project, action.label, { state: "exited", target: null, endedAt: new Date().toISOString(), exitStatus: 0, detail: "exit 0" });
        notify();
        return Promise.resolve(ok({ killed: true }));
      }
      case "pause": {
        // As the core does: never without a label, never where rlx can't pause one agent.
        if (!action.label || !action.project) return Promise.resolve(failed("refused", "That label can't be sent to rlx."));
        if (!canPause || options.pauseExit2) {
          canPause = false;
          return Promise.resolve(failed(PAUSE_UNSUPPORTED, PAUSE_NEEDS));
        }
        if (options.pauseRefusal) {
          const { error, detail, hint } = options.pauseRefusal;
          return Promise.resolve(failed(error, detail, hint ?? null));
        }
        const a = find(action.project, action.label);
        if (!a || !PROCESS_STATES.has(a.state)) return Promise.resolve(failed("no_such_agent", `no running agent '${action.label}'`));
        const pausedAt = new Date().toISOString();
        set(action.project, action.label, { state: "paused", target: null, pausedAt, detail: null });
        notify();
        return Promise.resolve(ok({ agent: { label: action.label, paused_at: pausedAt }, claims_released: [], release_failed: [], killed: false, marked_only: false }));
      }
      case "restart":
      case "resume":
        set(action.project, action.label, { state: "working", pausedAt: null, endedAt: null, exitStatus: null, detail: null });
        notify();
        return Promise.resolve(ok({ started: true }));
      case "tell": {
        const a = find(action.project, action.label);
        return Promise.resolve(ok({ label: action.label, delivered: true, typed: a?.state === "waiting" ? "yes" : "no", how: a?.state === "waiting" ? "typed" : "board note" }));
      }
      case "spawn": {
        if (options.spawnHint) return Promise.resolve(failed("host_unavailable", "no rlxd socket", options.spawnHint, "fleet.host"));
        next += 1;
        const label = action.label || `${action.role}-${next}`;
        projects = projects.map((p) =>
          p.id === action.project ? { ...p, agents: [...p.agents, agent(`agt_p${next}`, label, action.role, "working", Number(action.account) || 1, null, { createdAt: new Date().toISOString(), taskId: action.task ?? null })] } : p,
        );
        notify();
        return Promise.resolve(ok({ agent: { label } }));
      }
    }
  };

  return {
    read(request) {
      const asked = request.projects ? projects.filter((p) => request.projects!.includes(p.id)) : projects;
      const lines: FleetLine[] = asked.map((project) => ({ kind: "project", project: { ...structuredClone(project), startsTmux: relaxed() } }));
      if (!request.projects) lines.push({ kind: "synced", projects: asked.length });
      const any = projects.some((p) => p.agents.length > 0);
      return Promise.resolve({ status: server || any ? { state: "ready" } : { state: "no-fleet" }, server, problem: null, lines });
    },
    watch(onNotice) {
      listeners.add(onNotice);
      return Promise.resolve();
    },
    unwatch() {
      listeners.clear();
      return Promise.resolve();
    },
    async act(action) {
      const down = () => failed("host_not_running", "Start the fleet from a terminal first (rlx fleet spawn …)");
      const busy = () => failed(CHECK_PENDING_CODE, CHECK_PENDING);
      // A start rlx makes with the fleet's tmux server down: the relaxed rule's, checked after.
      let startsTmux = false;
      if (action.kind === "spawn" && !spawnHostRunning()) {
        if (!relaxed()) return down();
        if (pending !== null) return busy();
        startsTmux = true;
      }
      if (action.kind === "restart" || action.kind === "resume") {
        const a = find(action.project, action.label);
        if (!a) return failed("not_listed", "rlx didn't list that agent at the last read. Refresh, then try again.");
        if (a.host === "tmux" && !server) {
          if (!relaxed()) return down();
          if (pending !== null) return busy();
          startsTmux = true;
        }
        if (options.restartHint) return failed("host_unavailable", "no tmux on PATH", options.restartHint, action.label);
      }
      if (startsTmux) pending = ++checks;
      const outcome = await run(action);
      return startsTmux ? { ...outcome, check: pending } : outcome;
    },
    checked(check) {
      if (check !== pending) return Promise.resolve(null);
      pending = null;
      if (!options.tmuxNotice) return Promise.resolve(null);
      strict = true;
      return Promise.resolve(options.tmuxNotice);
    },
    canPause: () => Promise.resolve(canPause),
    board: () => Promise.resolve(structuredClone(BOARD)),
    host: () => Promise.resolve(host),
    setHost(value) {
      if (host.state === "unsupported") return Promise.resolve(host);
      host = { state: "set", value };
      return Promise.resolve(host);
    },
    terminals: previewTerminalBackend(),
  };
}
