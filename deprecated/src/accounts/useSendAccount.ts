import type { ConnectorId } from "../core/connectors.ts";
import { sendAccount, type SendAccount } from "../core/routing.ts";
import { useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";

/**
 * The account a send goes out on (the third condition for letting the CLI and the TUI write
 * routing preferences): the run's own when rlx held its write, or the one Auto routes the
 * connector to now. Null when it can't be named: then the card says so and Approve waits.
 */
export function useSendAccount(connector: ConnectorId | undefined, account?: string): SendAccount | null {
  const { state } = useApp();
  const now = useNow(30_000);
  if (!connector) return null;
  return sendAccount(state.accounts.list, connector, state.settings.connectorAccounts, now, account);
}

