/**
 * How the fleet looks: a role's icon and a state's chip, after rlx's TUI (cli/ui/sidebar.py's
 * role marks and state tones), drawn as a native app's icons and quiet chips. Calm colours: green
 * only for working, red only for needs-you and lost, amber for limited.
 */
import { Icon } from "../ui/Icon.tsx";
import { STATE_HELP, STATE_LABEL, roleIcon, stateLabel } from "./model.ts";

export function RoleIcon({ role, size = 14 }: { role: string | null; size?: number }) {
  return (
    <span className="role-icon" title={role ?? "agent"}>
      <Icon name={roleIcon(role)} size={size} />
    </span>
  );
}

export function StateChip({ state, compact = false }: { state: string; compact?: boolean }) {
  const known = state in STATE_LABEL ? state : "unknown";
  return (
    <span className={`fleet-chip fleet-chip--${known}${compact ? " fleet-chip--compact" : ""}`} title={STATE_HELP[known]}>
      {stateLabel(state)}
    </span>
  );
}
