import { useMemo } from "react";
import { route, type Route } from "../core/accounts.ts";
import type { ConnectorId } from "../core/connectors.ts";
import { useNow } from "../engine/hooks.ts";
import type { AccountChoice } from "../engine/types.ts";
import { useApp } from "../state/context.ts";

/** Where a run with `connectors` goes under `choice` now: the rule the core holds runs by. */
export function useRoute(connectors: ConnectorId[], choice: AccountChoice): Route {
  const { state } = useApp();
  // A limit's reset is a time: re-check each minute.
  const now = useNow(60_000);
  const list = state.accounts.list;
  const preferences = state.settings.connectorAccounts;
  const key = JSON.stringify([connectors, choice]);
  return useMemo(() => {
    const [c, a] = JSON.parse(key) as [ConnectorId[], AccountChoice];
    return route(list, c, a, preferences, now);
  }, [list, preferences, now, key]);
}
