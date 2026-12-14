import { useContext } from "react";
import { actorName } from "../core/dashboards/select.ts";
import type { Actor } from "../core/dashboards/types.ts";
import { FleetContext } from "../fleet/context.ts";

/**
 * Names who made a change: the person ("You") or an agent by its label, with its project's
 * codename when the fleet lists that project (`actorName`).
 */
export function useActorName(): (actor: Actor) => string {
  const projects = useContext(FleetContext)?.state.projects;
  return (actor) => actorName(actor, projects);
}
