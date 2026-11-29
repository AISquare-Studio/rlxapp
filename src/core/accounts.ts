/**
 * Connector-aware accounts (task #23; the owner's brief, §2, §3 and §5): which Claude account a
 * widget's or an agent's runs use.
 *
 * - **Auto** (the default) takes an account where ALL the run's connectors are connected, then
 *   the one with the most headroom (ties: rlx's slot order).
 * - **Identity:** when the accounts that qualify sign a connector in to different workspaces,
 *   Auto asks ONCE which to use and saves the answer as a routing preference (a host setting).
 * - **Limits:** when every account that qualifies is usage-limited, nothing moves silently: the
 *   run waits, and the owner is told how to avoid waiting.
 * - **A pin** wins over all of that: the owner chose that account.
 *
 * Pure: the core uses it to hold runs that can't go where they should, and the screens use it to
 * say where a run will go.
 */
import type { AccountChoice, AccountConnector, ClaudeAccount } from "../engine/types.ts";
import { connectorLabel, type ConnectorId } from "./connectors.ts";

/** A routing preference: for this connector, use this account (and the workspace it signs in to). */
export interface ConnectorPreference {
  account: string;
  identity?: string;
}

/** The owner's routing preferences, by connector id. A host setting, so every device follows them. */
export type ConnectorPreferences = Record<ConnectorId, ConnectorPreference>;

/** "Connect <connector> on <account>": a sign-in that would let the run go ahead. */
export interface ConnectFix {
  account: ClaudeAccount;
  connector: ConnectorId;
}

export type Route =
  /** The accounts aren't read yet: the run goes, and the host routes it. */
  | { kind: "unknown" }
  | { kind: "ready"; account: ClaudeAccount; why: "pinned" | "preference" | "only" | "headroom" }
  /** No account has all of them connected. `missing`: the ones connected nowhere. */
  | { kind: "none"; missing: ConnectorId[]; fixes: ConnectFix[] }
  /**
   * Every account that qualifies is usage-limited (or the pinned one is). `account` is the one
   * back first; `blocking`, the connectors only limited accounts have connected (on the
   * workspace the owner chose, where `workspaces` names one).
   */
  | {
      kind: "limited";
      account: ClaudeAccount;
      until: number;
      pinned: boolean;
      only: boolean;
      blocking: ConnectorId[];
      fixes: ConnectFix[];
      /** The workspace a routing preference chose, by connector. */
      workspaces: Record<ConnectorId, string>;
    }
  /** Connected on more than one workspace: Auto asks which, once. */
  | { kind: "ask"; connector: ConnectorId; options: { account: ClaudeAccount; identity: string }[] }
  /** The pinned account can't run it. `account` is null when rlx no longer has that account. */
  | { kind: "pinned-missing"; account: ClaudeAccount | null; missing: ConnectorId[]; fixes: ConnectFix[] };

export function findConnector(account: ClaudeAccount, connector: ConnectorId): AccountConnector | undefined {
  return account.connectors.find((c) => c.id === connector);
}

export function isConnected(account: ClaudeAccount, connector: ConnectorId): boolean {
  return findConnector(account, connector)?.status === "connected";
}

export function isLimited(account: ClaudeAccount, now: number): boolean {
  return account.limitedUntil !== undefined && account.limitedUntil > now;
}

/** The most headroom first; rlx's slot order breaks ties. */
function byHeadroom(accounts: ClaudeAccount[]): ClaudeAccount[] {
  return accounts.map((a, i) => ({ a, i })).sort((x, y) => y.a.headroom - x.a.headroom || x.i - y.i).map(({ a }) => a);
}

/**
 * Sign-ins that would let a run with `connectors` go ahead: on an account (not limited, unless
 * every one is) that lists each connector it lacks, so signing in is all it takes. The fewest
 * sign-ins first, then the most headroom; one fix per account, for its first missing connector.
 */
export function connectFixes(accounts: ClaudeAccount[], connectors: ConnectorId[], now: number, exclude: string[] = []): ConnectFix[] {
  const fixable = accounts.filter((a) => !exclude.includes(a.id)).flatMap((account) => {
    const missing = connectors.filter((c) => !isConnected(account, c));
    if (!missing.length || !missing.every((c) => findConnector(account, c))) return [];
    return [{ account, missing }];
  });
  const open = fixable.filter(({ account }) => !isLimited(account, now));
  const pool = open.length ? open : fixable;
  const order = byHeadroom(pool.map(({ account }) => account));
  return pool
    .sort((x, y) => x.missing.length - y.missing.length || order.indexOf(x.account) - order.indexOf(y.account))
    .map(({ account, missing }) => ({ account, connector: missing[0] as ConnectorId }));
}

/** Which account a run with `connectors` uses under `choice`, or why it can't run now. */
export function route(accounts: ClaudeAccount[] | null, connectors: ConnectorId[], choice: AccountChoice, preferences: ConnectorPreferences, now: number): Route {
  if (!accounts) return { kind: "unknown" };
  if (choice.kind === "pinned") {
    const account = accounts.find((a) => a.id === choice.account) ?? null;
    if (!account) return { kind: "pinned-missing", account: null, missing: connectors, fixes: [] };
    const missing = connectors.filter((c) => !isConnected(account, c));
    if (missing.length) {
      return { kind: "pinned-missing", account, missing, fixes: missing.filter((c) => findConnector(account, c)).map((connector) => ({ account, connector })) };
    }
    if (isLimited(account, now)) {
      return { kind: "limited", account, until: account.limitedUntil ?? now, pinned: true, only: false, blocking: [], fixes: [], workspaces: {} };
    }
    return { kind: "ready", account, why: "pinned" };
  }

  let candidates = accounts.filter((a) => connectors.every((c) => isConnected(a, c)));
  if (!candidates.length) {
    const missing = connectors.filter((c) => !accounts.some((a) => isConnected(a, c)));
    return { kind: "none", missing, fixes: connectFixes(accounts, connectors, now) };
  }

  // Identity: the same connector on different workspaces. A saved preference picks one;
  // without one (or with one that no longer matches), Auto asks.
  let preferred = false;
  const workspaces: Record<ConnectorId, string> = {};
  for (const connector of connectors) {
    const identities = new Set(candidates.map((a) => findConnector(a, connector)?.identity).filter((x): x is string => x !== undefined));
    if (identities.size < 2) continue;
    const preference = preferences[connector];
    const matching = preference
      ? candidates.filter((a) => (preference.identity !== undefined ? findConnector(a, connector)?.identity === preference.identity : a.id === preference.account))
      : [];
    if (!matching.length) {
      const options = candidates.flatMap((account) => {
        const identity = findConnector(account, connector)?.identity;
        return identity === undefined ? [] : [{ account, identity }];
      });
      return { kind: "ask", connector, options };
    }
    candidates = matching;
    preferred = true;
    const chosen = preference?.identity ?? (matching[0] ? findConnector(matching[0], connector)?.identity : undefined);
    if (chosen !== undefined) workspaces[connector] = chosen;
  }

  const usable = candidates.filter((a) => !isLimited(a, now));
  if (!usable.length) {
    const first = [...candidates].sort((x, y) => (x.limitedUntil ?? 0) - (y.limitedUntil ?? 0))[0] as ClaudeAccount;
    const open = accounts.filter((a) => !isLimited(a, now));
    // Connected on an open account counts only on the workspace the owner chose.
    const usableOn = (a: ClaudeAccount, c: ConnectorId) => isConnected(a, c) && (workspaces[c] === undefined || findConnector(a, c)?.identity === workspaces[c]);
    const blocking = connectors.filter((c) => !open.some((a) => usableOn(a, c)));
    const limitedIds = candidates.map((a) => a.id);
    return {
      kind: "limited",
      account: first,
      until: first.limitedUntil ?? now,
      pinned: false,
      only: candidates.length === 1,
      blocking,
      fixes: connectFixes(open, connectors, now, limitedIds).filter((f) => !isConnected(f.account, f.connector)),
      workspaces,
    };
  }
  const best = byHeadroom(usable)[0] as ClaudeAccount;
  return { kind: "ready", account: best, why: preferred ? "preference" : candidates.length === 1 ? "only" : "headroom" };
}

/** Connectors whose qualifying accounts sign in to more than one workspace: their lines name it. */
export function ambiguous(accounts: ClaudeAccount[], connectors: ConnectorId[]): Set<ConnectorId> {
  const out = new Set<ConnectorId>();
  for (const connector of connectors) {
    const identities = new Set(accounts.filter((a) => isConnected(a, connector)).map((a) => findConnector(a, connector)?.identity).filter(Boolean));
    if (identities.size > 1) out.add(connector);
  }
  return out;
}

/** "Slack", or "Slack (Team workspace)" when it matters which workspace. */
export function connectorOn(account: ClaudeAccount, connector: ConnectorId, named: boolean): string {
  const identity = findConnector(account, connector)?.identity;
  return named && identity ? `${connectorLabel(connector)} (${identity})` : connectorLabel(connector);
}

/** One connector's status on one account: "Slack ✓", "Slack needs sign-in", "no Slack". */
export function connectorStatus(account: ClaudeAccount, connector: ConnectorId, named = false): string {
  const found = findConnector(account, connector);
  const label = connectorOn(account, connector, named);
  if (!found) return `no ${connectorLabel(connector)}`;
  if (found.status === "connected") return `${label} ✓`;
  if (found.status === "needs-auth") return `${label} needs sign-in`;
  return `${label} sign-in failed`;
}

/** "17:00": a limit's reset, on the 24-hour clock the limit messages use. */
export function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

/** "17:00" today, "tomorrow 17:00", or "Mon 17:00": when a limit resets, seen from `now`. */
export function untilLabel(at: number, now: number): string {
  const day = (t: number) => new Date(t).toDateString();
  if (day(at) === day(now)) return clock(at);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (day(at) === tomorrow.toDateString()) return `tomorrow ${clock(at)}`;
  return `${new Date(at).toLocaleDateString([], { weekday: "short" })} ${clock(at)}`;
}

/** A limited route's stuck connectors as people read them: "Slack (Team workspace)" when a workspace was chosen. */
export function blockingNames(r: Extract<Route, { kind: "limited" }>): string {
  return listOf(r.blocking.map((c) => (r.workspaces[c] ? `${connectorLabel(c)} (${r.workspaces[c]})` : connectorLabel(c))));
}

/** "A", "A and B", "A, B and C". */
export function listOf(items: string[]): string {
  if (items.length < 2) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** What the "Using account" picker's Auto line says: where Auto sends it now. */
export function autoSummary(r: Route): string {
  switch (r.kind) {
    case "unknown":
      return "checking accounts…";
    case "ready":
      return `uses ${r.account.name}`;
    case "none":
      return "no account ready";
    case "limited":
      return `waits for ${r.account.name}`;
    case "ask":
      return `asks which ${connectorLabel(r.connector)}`;
    case "pinned-missing":
      return "";
  }
}

/** The account a choice names in one line: "Auto (slot 2)", "slot 1". */
export function choiceSummary(choice: AccountChoice, r: Route, accounts: ClaudeAccount[] | null): string {
  if (choice.kind === "pinned") return accounts?.find((a) => a.id === choice.account)?.name ?? "an account rlx no longer has";
  return r.kind === "ready" ? `Auto (${r.account.name})` : "Auto";
}

/** Whether a route lets the run go now. */
export function canRun(r: Route): boolean {
  return r.kind === "ready" || r.kind === "unknown";
}

/** Why a run can't go now, in one clause: what an agent's channel says when it holds a wake. */
export function holdReason(r: Route, now: number = Date.now()): string {
  const names = (ids: ConnectorId[]) => listOf(ids.map(connectorLabel));
  switch (r.kind) {
    case "none":
      return r.missing.length ? `no account has ${names(r.missing)} connected` : "no one account has all its connectors connected";
    case "limited":
      return r.pinned || !r.blocking.length
        ? `${r.account.name} is usage-limited until ${untilLabel(r.until, now)}`
        : `${blockingNames(r)} is only connected on ${r.only ? r.account.name : "limited accounts"}, limited until ${untilLabel(r.until, now)}`;
    case "ask":
      return `${connectorLabel(r.connector)} is connected on more than one workspace, and Auto needs to know which to use`;
    case "pinned-missing":
      return r.account ? `${names(r.missing)} isn't connected on ${r.account.name}` : "its pinned account is gone";
    default:
      return "";
  }
}

/**
 * What holds a run, as a key: holds with the same cause share one notice per screen. A limit is
 * its account; a question, its connector; a missing connector, the connectors; a pin, the pin.
 */
export function causeOf(r: Route): string | null {
  switch (r.kind) {
    case "limited":
      return `limited:${r.account.id}`;
    case "ask":
      return `ask:${r.connector}`;
    case "none":
      return `none:${[...r.missing].sort().join(",")}:${r.fixes.map((f) => `${f.account.id}/${f.connector}`).join(",")}`;
    case "pinned-missing":
      return `pinned:${r.account?.id ?? "gone"}:${[...r.missing].sort().join(",")}`;
    default:
      return null;
  }
}

/** How a surface shows its hold: the full notice with its actions, or one quiet line. */
export type NoticeVariant = "full" | "quiet";

/**
 * One cause, one notice per screen (calm): the first surface in reading order held by a cause
 * shows the full notice and its actions; every later one held by the same cause shows a quiet
 * line. `surfaces` are in reading order.
 */
export function planNotices(surfaces: { key: string; route: Route }[]): Map<string, NoticeVariant> {
  const seen = new Set<string>();
  const plan = new Map<string, NoticeVariant>();
  for (const { key, route: r } of surfaces) {
    const cause = causeOf(r);
    if (cause === null) continue;
    plan.set(key, seen.has(cause) ? "quiet" : "full");
    seen.add(cause);
  }
  return plan;
}

/** The quiet line a later surface shows for a cause whose full notice is elsewhere on the screen. */
export function quietLine(r: Route, now: number): string {
  switch (r.kind) {
    case "limited":
      return `Waiting for ${r.account.name} · back at ${untilLabel(r.until, now)}`;
    case "ask":
      return `Waiting for your ${connectorLabel(r.connector)} choice`;
    case "none":
      return r.missing.length ? `Waiting for ${listOf(r.missing.map(connectorLabel))} to be connected` : "Waiting for its connectors";
    case "pinned-missing":
      return r.account ? `Waiting: ${listOf(r.missing.map(connectorLabel))} isn't connected on ${r.account.name}` : "Waiting: its pinned account is gone";
    default:
      return "";
  }
}
