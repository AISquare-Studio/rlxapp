import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { Splash } from "./brand/Splash.tsx";
import type { HostServices, Sessions, SessionsSnapshot } from "./core/sessions.ts";
import type { Platform } from "./platform/index.ts";
import { Board, Fleet, Panes } from "./screens/Developer.tsx";
import { Home } from "./screens/Home.tsx";
import { Runs } from "./screens/Runs.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Shell } from "./shell/Shell.tsx";
import { WindowFrame } from "./shell/WindowChrome.tsx";
import { AppProvider } from "./state/AppProvider.tsx";
import { useApp } from "./state/context.ts";
import { effectiveAccent, resolveTheme } from "./theme/themes.ts";
import { useOsDark } from "./theme/useOsDark.ts";
import "./App.css";

/** Terminals load on first use: xterm.js stays out of the start-up bundle. */
const Terminals = lazy(() => import("./terminal/TerminalsScreen.tsx"));

/**
 * The UI's seams, all interfaces: the composition root (main.tsx) chooses what implements them.
 * Until rlxd ships, those are fakes with mock data.
 *
 * - `sessions`: which host this window shows (Local or SSH); each host brings its services.
 * - Or one host's services directly (tests): the core (the kept settings and the Dashboard),
 *   the engine (agentic work), the developer engine (fleet, board, panes) and a fake engine's
 *   demo controls.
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
  const { core, engine, developer, demo } = services;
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
  // A session switch is a new host: its own state, so the window starts fresh on Developer.
  return (
    <AppProvider key={snapshot?.current.key ?? "local"} core={core} engine={engine} developer={developer} platform={platform} demo={demo} sessions={sessions ?? undefined}>
      <Root />
    </AppProvider>
  );
}

/** The window: Developer (where it opens), the Dashboard and Settings. */
function Root() {
  const { state, screen } = useApp();
  const osDark = useOsDark();
  const { family, mode, accent, density } = state.settings;
  const theme = resolveTheme(family, mode, osDark);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.name;
    root.dataset.density = density;
    root.style.setProperty("--rlx-accent", effectiveAccent(theme, accent));
    root.style.colorScheme = theme.dark ? "dark" : "light";
  }, [theme, accent, density]);

  return (
    <WindowFrame>
      <Shell>
      {screen.name === "runs" ? <Runs /> : null}
      {screen.name === "fleet" ? <Fleet /> : null}
      {screen.name === "board" ? <Board /> : null}
      {screen.name === "panes" ? <Panes /> : null}
      {screen.name === "terminals" ? (
        <Suspense fallback={null}>
          <Terminals />
        </Suspense>
      ) : null}
      {screen.name === "home" ? <Home /> : null}
      {screen.name === "settings" ? <Settings osDark={osDark} /> : null}
      </Shell>
    </WindowFrame>
  );
}
