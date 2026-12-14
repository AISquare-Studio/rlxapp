/**
 * The fleet shell's state for the window: one FleetSource (./source.ts: the follow stream, with
 * the polled reads as its fallback) with the window's presence driving it, where new agents
 * start (fleet.host), and the actions with their outcome.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useApp } from "../state/context.ts";
import { failureText } from "../terminal/types.ts";
import { FleetContext, agentKey, currentPresence, failedOutcome, outcomeText, pauseFailureText, type FleetContextValue, type SpawnHost, type StartAgain } from "./context.ts";
import { FollowFleetSource, REFRESH, type FleetSource } from "./source.ts";
import { PAUSE_UNSUPPORTED, TMUX_OWNED, isLive, type FleetAction, type HostSetting } from "./types.ts";

export function FleetProvider({ children, source: given }: { children: ReactNode; source?: FleetSource }) {
  const { fleet: backend, toast, now } = useApp();
  const source = useMemo(() => given ?? new FollowFleetSource(backend), [given, backend]);
  const state = useSyncExternalStore(source.subscribe, source.getState);
  const [hostSetting, setHostSetting] = useState<HostSetting | null>(null);
  const [spawnOpen, setSpawnOpen] = useState<{ projectId?: string } | null>(null);
  const [visible, setVisible] = useState(() => currentPresence() !== "hidden");
  const [allProjects, setAllProjects] = useState(false);
  const asked = useRef(false);
  const [canPause, setCanPause] = useState<boolean | null>(null);
  const pauseAsked = useRef(false);

  useEffect(() => {
    source.start(currentPresence());
    const update = () => {
      const presence = currentPresence();
      source.setPresence(presence);
      setVisible(presence !== "hidden");
    };
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      // Stopped, not disposed: React (StrictMode in development) may start it again.
      source.stop();
    };
  }, [source]);

  // When rlx was last asked for fleet.host, or answered (a set's answer included), on the
  // window's clock: the window coming back asks again only once that is stale.
  const hostAt = useRef(Number.NEGATIVE_INFINITY);
  const readHost = useCallback(async () => {
    hostAt.current = now();
    const setting = await backend.host().catch(() => null);
    hostAt.current = now();
    setHostSetting(setting);
    return setting;
  }, [backend, now]);
  const readHostIfStale = useCallback(() => {
    if (now() - hostAt.current >= REFRESH.focusStaleMs) void readHost();
  }, [now, readHost]);

  // fleet.host from the listing when rlx gives it (0.11.0's spawn_host); else, once the fleet
  // is read, `config get` once.
  const spawnHost = state.projects.find((p) => p.spawnHost)?.spawnHost ?? null;
  useEffect(() => {
    if (spawnHost || state.status === null || asked.current) return;
    asked.current = true;
    void readHost();
  }, [spawnHost, state.status, readHost]);

  const setHost = useCallback(
    async (value: string) => {
      const setting = await backend.setHost(value).catch((error: unknown) => ({ state: "unknown" as const, detail: failureText(error) }));
      hostAt.current = now();
      setHostSetting(setting);
      // The listing's spawn host: read again (the stream doesn't print it again by itself).
      source.reread();
      // A failed set says nothing of the setting: ask rlx again, so the choice isn't stuck.
      if (setting.state === "unknown") void readHost();
      return setting;
    },
    [backend, source, readHost, now],
  );

  // Whether rlx pauses one agent: asked lazily, the first time a live agent's actions show, and
  // once for the window (the core asks rlx once per run). Not asked, or no: no Pause anywhere.
  const askPause = useCallback(() => {
    if (pauseAsked.current) return;
    pauseAsked.current = true;
    backend.canPause().then(setCanPause, () => setCanPause(false));
  }, [backend]);

  // After a start that went with the fleet's tmux server down, the core checks who owns the
  // server on its own: its verdict, asked once the outcome is shown, is a second event.
  const followCheck = useCallback(
    async (check: number) => {
      const notice = await backend.checked(check).catch(() => undefined);
      // Not heard (the core is the judge either way): every project read again, so each gate is
      // the core's word.
      if (notice === undefined) return source.reread();
      if (!notice) return;
      // rlx started the fleet's tmux server and doctor couldn't say it is its own, or rlx didn't
      // answer and may start it yet: the core is strict for the run now. Said until dismissed,
      // and every project read again, so the gates the core lifted come back everywhere.
      toast(`${TMUX_OWNED} ${notice}`, "error");
      source.reread();
    },
    [backend, source, toast],
  );

  const act = useCallback(
    async (action: FleetAction, done: string) => {
      const outcome = await backend.act(action).catch(failedOutcome);
      // rlx read the label as a usage error after all: no Pause for the rest of the run.
      if (action.kind === "pause" && outcome.error === PAUSE_UNSUPPORTED) setCanPause(false);
      if (outcome.ok) toast(done, "success");
      else if (action.kind === "pause") toast(pauseFailureText(outcome), "error");
      else if (action.kind !== "spawn") toast(outcomeText(outcome), "error");
      // The outcome first, as soon as rlx answered: a paused row comes either way (the follow
      // stream prints it, or the polled source reads), then the check's verdict, if one follows.
      source.changed(action.project);
      if (outcome.check != null) void followCheck(outcome.check);
      return outcome;
    },
    [backend, source, toast, followCheck],
  );

  // Each agent's Restart or Resume on its way to rlx: a second click, wherever it is offered,
  // sends nothing until rlx answers the first (a restart rlx is already running would run twice).
  // The ref holds it at once, before React shows it; the state shows it.
  const inFlight = useRef(new Set<string>());
  const [starting, setStarting] = useState<ReadonlySet<string>>(() => new Set());
  const startAgain = useCallback(
    async (action: StartAgain, done: string) => {
      const key = agentKey(action.project, action.label);
      if (inFlight.current.has(key)) return null;
      inFlight.current.add(key);
      setStarting(new Set(inFlight.current));
      try {
        return await act(action, done);
      } finally {
        // Always released: an answer, a refusal or a call that failed.
        inFlight.current.delete(key);
        setStarting(new Set(inFlight.current));
      }
    },
    [act],
  );
  const startingAgain = useCallback((project: string, label: string) => starting.has(agentKey(project, label)), [starting]);

  const host = useMemo<SpawnHost>(() => {
    const setValue = hostSetting?.state === "set" ? hostSetting.value : null;
    const value = (spawnHost ?? setValue) === "rlxd" ? "rlxd" : "tmux";
    const supported = spawnHost ? true : hostSetting === null ? null : hostSetting.state === "set";
    return { value, known: Boolean(spawnHost ?? setValue), supported, running: value === "rlxd" ? true : state.server };
  }, [spawnHost, hostSetting, state.server]);

  const liveCount = useMemo(() => state.projects.reduce((n, p) => n + p.agents.filter(isLive).length, 0), [state.projects]);

  const value = useMemo<FleetContextValue>(
    () => ({
      source,
      state,
      backend,
      host,
      hostSetting,
      readHost,
      readHostIfStale,
      setHost,
      act,
      startAgain,
      startingAgain,
      canPause,
      askPause,
      spawnOpen,
      openSpawn: (projectId?: string) => setSpawnOpen({ projectId }),
      closeSpawn: () => setSpawnOpen(null),
      liveCount,
      visible,
      allProjects,
      setAllProjects,
    }),
    [source, state, backend, host, hostSetting, readHost, readHostIfStale, setHost, act, startAgain, startingAgain, canPause, askPause, spawnOpen, liveCount, visible, allProjects],
  );
  return <FleetContext.Provider value={value}>{children}</FleetContext.Provider>;
}
