/**
 * The app's engine until rlxd runs its work: none. rlx's agentic runs aren't real in the app
 * yet, so it shows none and refuses to start one, in words; it never makes anything up (the
 * browser preview's FakeEngine does, and the native build never builds one). The fleet itself
 * is rlx's, through src/fleet/backend.ts.
 */
import type { Connector, Engine, EngineInfo, EngineStatus, RunId, RunResult, RunSummary, Unsubscribe } from "../types.ts";

/** Why the app starts no run yet. */
export const NO_RUNS = "Runs aren't in this build yet: rlxd will run them.";

export class NativeEngine implements Engine {
  hello(): Promise<EngineInfo> {
    return Promise.resolve({ protocolVersion: 1, engineVersion: "none", capabilities: [] });
  }

  status(): Promise<EngineStatus> {
    return Promise.resolve({ kind: "not-installed" });
  }

  install(): Promise<void> {
    return Promise.reject(new Error(NO_RUNS));
  }

  signIn(): Promise<void> {
    return Promise.reject(new Error(NO_RUNS));
  }

  connectors(): Promise<Connector[]> {
    return Promise.resolve([]);
  }

  run(): Promise<RunId> {
    return Promise.reject(new Error(NO_RUNS));
  }

  runs(): Promise<RunSummary[]> {
    return Promise.resolve([]);
  }

  getRun(): Promise<RunResult | null> {
    return Promise.resolve(null);
  }

  attach(): Unsubscribe {
    return () => undefined;
  }

  resume(): Promise<void> {
    return Promise.reject(new Error(NO_RUNS));
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }

  onRunsChanged(): Unsubscribe {
    return () => undefined;
  }

  openLink(): Promise<void> {
    return Promise.reject(new Error(NO_RUNS));
  }
}
