import { useMemo, type ReactNode } from "react";
import { planNotices, route } from "../core/accounts.ts";
import { useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";
import { NoticePlan, type HoldSurface } from "./noticePlan.ts";

/**
 * One cause, one notice per screen (calm): the screen lists what it shows that may be held, in
 * reading order; the first surface held by a cause gets the full notice and its actions, and the
 * others a quiet line. Outside a scope, a surface shows the full notice.
 */
export function NoticeScope({ surfaces, children }: { surfaces: HoldSurface[]; children: ReactNode }) {
  const { state } = useApp();
  const now = useNow(60_000);
  const list = state.accounts.list;
  const preferences = state.settings.connectorAccounts;
  const key = JSON.stringify(surfaces);
  const plan = useMemo(
    () => planNotices((JSON.parse(key) as HoldSurface[]).map((s) => ({ key: s.key, route: route(list, s.connectors, s.choice, preferences, now) }))),
    [key, list, preferences, now],
  );
  return <NoticePlan.Provider value={plan}>{children}</NoticePlan.Provider>;
}
