import { proposalOf } from "../agents/proposal.ts";
import { useRunningAgents } from "../agents/useAgents.ts";
import { canRun, choiceSummary } from "../core/accounts.ts";
import type { ConnectorId } from "../core/connectors.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
import type { Agent } from "../state/agents.ts";
import { useApp } from "../state/context.ts";
import { AccountNotice } from "./AccountNotice.tsx";
import { AccountPicker } from "./AccountPicker.tsx";
import { agentSurface, useNoticeVariant } from "./noticePlan.ts";
import { useRoute } from "./useRoute.ts";

/** An agent's "Using account" in its editor: one summary line, the picker behind it (calm: less by default). */
export function AccountFold({ connectors, value, onChange, name }: { connectors: ConnectorId[]; value: AccountChoice | undefined; onChange: (next: AccountChoice) => void; name: string }) {
  const { state } = useApp();
  const choice = value ?? AUTO_ACCOUNT;
  const r = useRoute(connectors, choice);
  return (
    <details className="fold account-fold">
      <summary>Using account · {choiceSummary(choice, r, state.accounts.list)}</summary>
      <AccountPicker connectors={connectors} value={choice} onChange={onChange} name={name} legend={false} />
    </details>
  );
}

/** The account an agent's runs use, in one line: "Auto (slot 1)", "slot 3". */
export function AgentAccountLine({ agent }: { agent: Agent }) {
  const { state } = useApp();
  const choice = agent.account ?? AUTO_ACCOUNT;
  const r = useRoute(agent.connectors, choice);
  return <>{choiceSummary(choice, r, state.accounts.list)}</>;
}

/** Why an agent's wakes wait, and how to stop waiting; nothing while it can run, runs, or is paused. */
export function AgentHold({ agent }: { agent: Agent }) {
  const { core } = useApp();
  const running = useRunningAgents().has(agent.id);
  const choice = agent.account ?? AUTO_ACCOUNT;
  const r = useRoute(agent.connectors, choice);
  const variant = useNoticeVariant(`agent:${agent.id}`);
  if (!agentSurface(agent, running).length || canRun(r)) return null;
  const useAuto = choice.kind === "pinned" ? () => void core.editAgent(agent.id, { ...proposalOf(agent), account: AUTO_ACCOUNT }) : undefined;
  return <AccountNotice r={r} subject={agent.name} variant={variant} onUseAuto={useAuto} />;
}
