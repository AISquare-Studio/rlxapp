import { createContext, useContext } from "react";
import type { NoticeVariant } from "../core/accounts.ts";
import type { ConnectorId } from "../core/connectors.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
import type { Agent } from "../state/agents.ts";

/** Something on a screen whose runs may be held: a widget or an agent, in reading order. */
export interface HoldSurface {
  /** "widget:<id>" or "agent:<id>". */
  key: string;
  connectors: ConnectorId[];
  choice: AccountChoice;
}

/** The screen's plan: which surface shows each cause's full notice (./noticeScope.tsx). */
export const NoticePlan = createContext<Map<string, NoticeVariant> | null>(null);

/** How this surface shows its hold on this screen; outside a scope, the full notice. */
export function useNoticeVariant(key: string): NoticeVariant {
  return useContext(NoticePlan)?.get(key) ?? "full";
}

/**
 * An agent's part in a screen's notice plan: none while it's paused or running (nothing is held
 * now), so the plan and what's drawn agree.
 */
export function agentSurface(agent: Agent, running: boolean): HoldSurface[] {
  if (agent.state === "paused" || running) return [];
  return [{ key: `agent:${agent.id}`, connectors: agent.connectors, choice: agent.account ?? AUTO_ACCOUNT }];
}
