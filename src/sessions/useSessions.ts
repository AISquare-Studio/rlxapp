import { useSyncExternalStore } from "react";
import type { Sessions, SessionsSnapshot } from "../core/sessions.ts";
import { useApp } from "../state/context.ts";

const none = () => () => undefined;
const nothing = () => null;

/** The window's sessions and their snapshot; null when the window shows one host only (tests). */
export function useSessions(): { sessions: Sessions; snapshot: SessionsSnapshot } | null {
  const { sessions } = useApp();
  const snapshot = useSyncExternalStore(sessions?.subscribe ?? none, sessions?.snapshot ?? nothing);
  return sessions && snapshot ? { sessions, snapshot } : null;
}
