import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Splash } from "./brand/Splash.tsx";
import type { HostServices, Sessions, SessionsSnapshot } from "./core/sessions.ts";
import type { Platform } from "./platform/index.ts";
import { Agents } from "./screens/Agents.tsx";
import { Approvals } from "./screens/Approvals.tsx";
import { Channel } from "./screens/Channel.tsx";
import { Board, Fleet, Panes } from "./screens/Developer.tsx";
import { Home } from "./screens/Home.tsx";
import { Onboarding } from "./screens/Onboarding.tsx";
import { Pairing } from "./screens/Pairing.tsx";
import { Pending } from "./screens/Pending.tsx";
import { Runs } from "./screens/Runs.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Shell } from "./shell/Shell.tsx";
import { BareBar, WindowFrame } from "./shell/WindowChrome.tsx";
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
 * - Or one host's services directly (tests): the core (product state, the scheduler's
 *   follow-up, the send gate and storage), the engine (agentic work), the developer engine
 *   (fleet, board, panes) and a fake engine's demo controls.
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
  const [boot, setBoot] = useState<{ measuring: boolean } | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([engine.hello(), platform.appInfo().catch(() => null)])
      .then(([, info]) => active && setBoot({ measuring: info?.measuring ?? false }))
      .catch((error: unknown) => console.error("engine hello failed", error));
    return () => {
      active = false;
    };
  }, [engine, platform]);

  if (!boot) return <Splash />;
  // A session switch is a new host: its own state, so the window starts fresh on its Home.
  return (
    <AppProvider key={snapshot?.current.key ?? "local"} core={core} engine={engine} developer={developer} platform={platform} demo={demo} sessions={sessions ?? undefined}>
      <Root measuring={boot.measuring} />
    </AppProvider>
  );
}

/** `measuring`: a budget measurement opens on Home, past onboarding, and changes nothing (scripts/measure-budgets.sh). */
function Root({ measuring }: { measuring: boolean }) {
  const { state, screen, navigate } = useApp();
  const osDark = useOsDark();
  const { family, mode, accent, density, devMode, onboarded } = state.settings;
  const theme = resolveTheme(family, mode, osDark);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.name;
    root.dataset.density = density;
    root.style.setProperty("--rlx-accent", effectiveAccent(theme, accent));
    root.style.colorScheme = theme.dark ? "dark" : "light";
  }, [theme, accent, density]);

  const devScreen = screen.name === "runs" || screen.name === "fleet" || screen.name === "board" || screen.name === "panes" || screen.name === "terminals";
  useEffect(() => {
    if (devScreen && !devMode) navigate({ name: "home" });
  }, [devScreen, devMode, navigate]);
  // The off switch hides the section on every surface.
  const pendingOn = state.pendingMarker.enabled;
  useEffect(() => {
    if (screen.name === "pending" && !pendingOn) navigate({ name: "home" });
  }, [screen.name, pendingOn, navigate]);

  // When this device isn't paired at launch, or stops being paired (an update changed its
  // binary), the window opens on what's happening and how to confirm it outside the app.
  const pairingState = state.pairing?.state;
  const lastPairing = useRef<string | undefined>(undefined);
  useEffect(() => {
    const before = lastPairing.current;
    lastPairing.current = pairingState;
    if (pairingState && pairingState !== "paired" && (before === undefined || before === "paired")) navigate({ name: "pairing" });
  }, [pairingState, navigate]);

  if (!onboarded && !measuring) {
    return (
      <WindowFrame>
        <BareBar />
        <Onboarding />
      </WindowFrame>
    );
  }

  return (
    <WindowFrame>
      <Shell>
      {screen.name === "home" ? <Home /> : null}
      {screen.name === "agents" ? <Agents /> : null}
      {screen.name === "channel" ? <Channel key={screen.id} id={screen.id} /> : null}
      {screen.name === "approvals" ? <Approvals /> : null}
      {pendingOn && screen.name === "pending" ? <Pending /> : null}
      {screen.name === "pairing" ? <Pairing /> : null}
      {devMode && screen.name === "runs" ? <Runs /> : null}
      {screen.name === "settings" ? <Settings osDark={osDark} /> : null}
      {devMode && screen.name === "fleet" ? <Fleet /> : null}
      {devMode && screen.name === "board" ? <Board /> : null}
      {devMode && screen.name === "panes" ? <Panes /> : null}
      {devMode && screen.name === "terminals" ? (
        <Suspense fallback={null}>
          <Terminals />
        </Suspense>
      ) : null}
      </Shell>
    </WindowFrame>
  );
}
