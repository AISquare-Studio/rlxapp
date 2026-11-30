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

/**
 * A routing preference: for this connector, use this account (and the workspace it signs in to).
 * At least one of the two. The host's store may hold a workspace alone (rlx #691, 5.4).
 */
export interface ConnectorPreference {
  account?: string;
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
  /**
   * The owner chose an account (a workspace) for `connector`, and it can't run this now: it needs
   * a sign-in (`fixes`), or the workspace is gone. Auto never moves to another workspace silently.
   */
  | { kind: "preference-missing"; connector: ConnectorId; identity?: string; account: ClaudeAccount | null; fixes: ConnectFix[] }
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

function askFor(connector: ConnectorId, candidates: ClaudeAccount[]): Route {
  const options = candidates.flatMap((account) => {
    const identity = findConnector(account, connector)?.identity;
    return identity === undefined ? [] : [{ account, identity }];
  });
  return { kind: "ask", connector, options };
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

  // Identity: the same connector on different workspaces. A saved choice is honoured whenever
  // one exists: if its account can't run this now, the run waits for it (never the other
  // workspace). Without one, two or more workspaces make Auto ask.
  let preferred = false;
  const workspaces: Record<ConnectorId, string> = {};
  for (const connector of connectors) {
    const identityOn = (a: ClaudeAccount) => findConnector(a, connector)?.identity;
    const identities = new Set(candidates.map(identityOn).filter((x): x is string => x !== undefined));
    const preference = preferences[connector];
    if (preference) {
      // By workspace first, on any account; a choice with no workspace, by its account.
      const chosen = (a: ClaudeAccount) => (preference.identity !== undefined ? identityOn(a) === preference.identity : a.id === preference.account);
      let matching = candidates.filter(chosen);
      let workspace = preference.identity ?? (matching.length ? identityOn(matching[0] as ClaudeAccount) : undefined);
      if (!matching.length && preference.identity !== undefined) {
        // The workspace is known on an account connected to this connector that can't run the
        // whole run (it lacks another of its connectors): wait for that account, never fall back.
        const known = accounts.find((a) => isConnected(a, connector) && identityOn(a) === preference.identity);
        if (known) {
          const fixes = connectors.filter((c) => !isConnected(known, c) && findConnector(known, c)).map((c) => ({ account: known, connector: c }));
          return { kind: "preference-missing", connector, identity: preference.identity, account: known, fixes };
        }
        // No connected account is known as it: the chosen account runs it while its own
        // workspace isn't read yet (the host reads none today), as rlxd routes it (rlx #691,
        // 5.4; rlxd #707). Its workspace is unknown, so none is recorded for the notices. A
        // workspace that is read and different still waits below, as does a choice with no
        // account.
        const slot = candidates.find((a) => a.id === preference.account);
        if (slot && identityOn(slot) === undefined) {
          matching = [slot];
          workspace = undefined;
        }
      }
      if (matching.length) {
        candidates = matching;
        preferred = true;
        if (workspace !== undefined) workspaces[connector] = workspace;
        continue;
      }
      const account = accounts.find((a) => a.id === preference.account) ?? null;
      const listed = account ? findConnector(account, connector) : undefined;
      // Its account still has that workspace: signing in again is the fix.
      const sameWorkspace = listed !== undefined && (preference.identity === undefined || listed.identity === undefined || listed.identity === preference.identity);
      if (account && sameWorkspace) {
        const fixes = connectors.filter((c) => !isConnected(account, c) && findConnector(account, c)).map((c) => ({ account, connector: c }));
        return { kind: "preference-missing", connector, identity: preference.identity, account, fixes };
      }
      // The workspace is gone: ask again if there's a choice, else wait for the owner to say.
      if (identities.size >= 2) return askFor(connector, candidates);
      return { kind: "preference-missing", connector, identity: preference.identity, account, fixes: [] };
    }
    if (identities.size >= 2) return askFor(connector, candidates);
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

/**
 * An account's line in a picker, as segments, showing only what differs (calm): one connector
 * reads "Slack ✓", "Slack needs sign-in" or "no Slack"; several read "all 4 ✓" (or "both ✓"),
 * only the ones that aren't connected ("Slack needs sign-in", "+ 2 more"), or "none of these".
 * A connector on more than one workspace adds which one this account signs in to.
 */
export function accountSummary(account: ClaudeAccount, connectors: ConnectorId[], named: Set<ConnectorId>): string[] {
  if (connectors.length < 2) return connectors.map((c) => connectorStatus(account, c, named.has(c)));
  if (!connectors.some((c) => findConnector(account, c))) return ["none of these"];
  const workspaces = connectors.filter((c) => named.has(c) && isConnected(account, c)).map((c) => connectorOn(account, c, true));
  const problems = connectors.filter((c) => !isConnected(account, c)).map((c) => connectorStatus(account, c, named.has(c)));
  if (!problems.length) return [connectors.length === 2 ? "both ✓" : `all ${connectors.length} ✓`, ...workspaces];
  return [...(problems.length > 2 ? [problems[0] as string, `${problems.length - 1} more`] : problems), ...workspaces];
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

/** "Slack (Other workspace)": the connector and the workspace the owner chose for it. */
export function chosenLabel(r: Extract<Route, { kind: "preference-missing" }>): string {
  return r.identity ? `${connectorLabel(r.connector)} (${r.identity})` : connectorLabel(r.connector);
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
    case "preference-missing":
      return `waits for ${chosenLabel(r)}`;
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
    case "preference-missing":
      return r.fixes.length && r.account
        ? `${names(r.fixes.map((f) => f.connector))} needs sign-in on ${r.account.name}, the account you chose for ${chosenLabel(r)}`
        : `${chosenLabel(r)}, which you chose, isn't connected on any account`;
    case "pinned-missing":
      return r.account ? `${names(r.missing)} isn't connected on ${r.account.name}` : "its pinned account is gone";
    default:
      return "";
  }
}

/**
 * What holds a run, keyed by what fixes it: holds with the same cause share one notice per
 * screen. A limit is its account and its way out (a pin's Use Auto, or the sign-in for what's
 * stuck); a question, its connector; a saved choice, that choice; a missing connector, the
 * connectors and their sign-ins; a pin, the pin.
 */
export function causeOf(r: Route): string | null {
  switch (r.kind) {
    case "limited":
      // What fixes it differs: a pin's way out is Use Auto; Auto's is a sign-in for what's stuck.
      return r.pinned ? `limited:${r.account.id}:pinned` : `limited:${r.account.id}:${r.blocking.map((c) => `${c}@${r.workspaces[c] ?? ""}`).sort().join(",")}`;
    case "ask":
      return `ask:${r.connector}`;
    case "preference-missing":
      return `preference:${r.connector}:${r.identity ?? r.account?.id ?? ""}`;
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
    case "preference-missing":
      return r.account && r.fixes.length ? `Waiting for ${chosenLabel(r)} on ${r.account.name}` : `Waiting for ${chosenLabel(r)}`;
    case "none":
      return r.missing.length ? `Waiting for ${listOf(r.missing.map(connectorLabel))} to be connected` : "Waiting for its connectors";
    case "pinned-missing":
      return r.account ? `Waiting: ${listOf(r.missing.map(connectorLabel))} isn't connected on ${r.account.name}` : "Waiting: its pinned account is gone";
    default:
      return "";
  }
}
