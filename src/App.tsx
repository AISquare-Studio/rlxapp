import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { Splash } from "./brand/Splash.tsx";
import type { HostServices, Sessions, SessionsSnapshot } from "./core/sessions.ts";
import { AgentView } from "./fleet/AgentView.tsx";
import { useFleet } from "./fleet/context.ts";
import { FleetProvider } from "./fleet/FleetProvider.tsx";
import { showsTerminal } from "./fleet/model.ts";
import { FleetScreen } from "./fleet/FleetScreen.tsx";
import { ProjectView } from "./fleet/ProjectView.tsx";
import { SpawnDialog } from "./fleet/SpawnDialog.tsx";
import type { Platform } from "./platform/index.ts";
import { Home } from "./screens/Home.tsx";
import { NewlyCreated } from "./screens/NewlyCreated.tsx";
import { Runs } from "./screens/Runs.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Shell } from "./shell/Shell.tsx";
import { WindowFrame } from "./shell/WindowChrome.tsx";
import { AppProvider } from "./state/AppProvider.tsx";
import { useApp } from "./state/context.ts";
import { effectiveAccent, resolveTheme } from "./theme/themes.ts";
import { useOsDark } from "./theme/useOsDark.ts";
import "./App.css";
import "./fleet/fleet.css";

/** Terminals load on first use: xterm.js stays out of the start-up bundle. */
const TerminalDeck = lazy(() => import("./fleet/TerminalDeck.tsx").then((m) => ({ default: m.TerminalDeck })));

/**
 * The UI's seams, all interfaces: the composition root (main.tsx) chooses what implements them:
 * rlx's own (the fleet through its JSON CLI) in the app, fakes in tests and the browser preview.
 *
 * - `sessions`: which host this window shows (Local or SSH); each host brings its services.
 * - Or one host's services directly (tests): the core (the kept settings and the Dashboard),
 *   the engine, the fleet (rlx's fleet, board and actions) and, in the preview only, a fake
 *   engine's demo controls.
 */
export type AppProps = { platform: Platform } & ({ sessions: Sessions } | (HostServices & { sessions?: undefined }));

const noSessions = (): (() => void) => () => undefined;
const noSnapshot = (): null => null;

function useSessionsSnapshot(sessions: Sessions | null): SessionsSnapshot | null {
  return useSyncExternalStore(sessions?.subscribe ?? noSessions, sessions?.snapshot ?? noSnapshot);
}

export function App(props: AppProps) {
  const { platform } = props;
  const sessions = props.sessions ?? null;
  const snapshot = useSessionsSnapshot(sessions);
  const services: HostServices = snapshot ? snapshot.current.services : (props as HostServices);
  const { core, engine, fleet, demo } = services;
  const [booted, setBooted] = useState(false);

  useEffect(() => {
    let active = true;
    engine
      .hello()
      .then(() => active && setBooted(true))
      .catch((error: unknown) => console.error("engine hello failed", error));
    return () => {
      active = false;
    };
  }, [engine]);

  if (!booted) return <Splash />;
  // A session switch is a new host: its own state, so the window starts fresh on the fleet.
  return (
    <AppProvider key={snapshot?.current.key ?? "local"} core={core} engine={engine} fleet={fleet} platform={platform} demo={demo} sessions={sessions ?? undefined}>
      <FleetProvider>
        <Root />
      </FleetProvider>
    </AppProvider>
  );
}

/** The window: the fleet (where it opens: projects, agents and their terminals), the dashboards and Settings. */
function Root() {
  const { state, screen, demo } = useApp();
  const { spawnOpen, closeSpawn } = useFleet();
  const osDark = useOsDark();
  const { family, mode, accent, density } = state.settings;
  const theme = resolveTheme(family, mode, osDark);
  const terminal = showsTerminal(screen);
  // The deck mounts on the first terminal shown and stays: its views outlive a screen change.
  const [deck, setDeck] = useState(false);
  if (terminal && !deck) setDeck(true);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.name;
    root.dataset.density = density;
    root.style.setProperty("--rlx-accent", effectiveAccent(theme, accent));
    root.style.colorScheme = theme.dark ? "dark" : "light";
  }, [theme, accent, density]);

  return (
    <WindowFrame>
      <Shell fill={terminal}>
        {screen.name === "fleet" || (screen.name === "runs" && !demo) ? <FleetScreen /> : null}
        {screen.name === "project" ? <ProjectView key={screen.projectId} projectId={screen.projectId} tab={screen.tab} /> : null}
        {screen.name === "agent" ? <AgentView key={`${screen.projectId}/${screen.label}`} projectId={screen.projectId} label={screen.label} /> : null}
        {deck ? (
          <Suspense fallback={null}>
            <TerminalDeck />
          </Suspense>
        ) : null}
        {screen.name === "runs" && demo ? <Runs /> : null}
        {screen.name === "home" ? <Home key={screen.dashboardId ?? "first"} /> : null}
        {screen.name === "newly" ? <NewlyCreated /> : null}
        {screen.name === "settings" ? <Settings osDark={osDark} /> : null}
      </Shell>
      {spawnOpen ? <SpawnDialog projectId={spawnOpen.projectId} onClose={closeSpawn} /> : null}
    </WindowFrame>
  );
}
