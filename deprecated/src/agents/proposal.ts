import type { Agent } from "../state/agents.ts";
import type { Proposal } from "../state/model.ts";

/** An agent's editable definition: what Edit starts from and saves through `core.editAgent`. */
export function proposalOf(agent: Agent): Proposal {
  return {
    role: agent.role,
    purpose: agent.purpose,
    name: agent.name,
    connectors: agent.connectors,
    ...(agent.account ? { account: agent.account } : {}),
    schedule: agent.schedule,
    mode: agent.mode,
    outputs: agent.outputs,
  };
}
