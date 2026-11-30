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
      /**
       * The connectors whose saved choice names this account. The run waits for it: a sign-in on
       * another account wouldn't move it, so `blocking` and `fixes` are empty.
       */
      chosen: ConnectorId[];
    }
  /** Connected on more than one workspace: Auto asks which, once. */
  | { kind: "ask"; connector: ConnectorId; options: { account: ClaudeAccount; identity: string }[] }
  /**
   * The owner chose an account (a workspace) for `connector`, and it can't run this now: it needs
   * a sign-in (`fixes`), lacks a connector (`missing`), or the workspace is gone. Auto never moves
   * to another workspace silently.
   */
  | {
      kind: "preference-missing";
      connector: ConnectorId;
      identity?: string;
      account: ClaudeAccount | null;
      fixes: ConnectFix[];
      /** The run's connectors `account` doesn't have connected; empty when what's missing is the chosen workspace. */
      missing: ConnectorId[];
      /** `account` is the one the choice names; false when it's where the chosen workspace is (identity first). */
      chosen: boolean;
    }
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
      return { kind: "limited", account, until: account.limitedUntil ?? now, pinned: true, only: false, blocking: [], fixes: [], workspaces: {}, chosen: [] };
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
  // The connectors whose saved choice took the run to its account by the account, not the workspace.
  const byAccount: ConnectorId[] = [];
  for (const connector of connectors) {
    const identityOn = (a: ClaudeAccount) => findConnector(a, connector)?.identity;
    const identities = new Set(candidates.map(identityOn).filter((x): x is string => x !== undefined));
    const preference = preferences[connector];
    if (preference) {
      // By workspace first, on any account; a choice with no workspace, by its account.
      const chosen = (a: ClaudeAccount) => (preference.identity !== undefined ? identityOn(a) === preference.identity : a.id === preference.account);
      let matching = candidates.filter(chosen);
      let workspace = preference.identity ?? (matching.length ? identityOn(matching[0] as ClaudeAccount) : undefined);
      let onAccount = preference.identity === undefined;
      if (!matching.length && preference.identity !== undefined) {
        // The workspace is known on an account connected to this connector that can't run the
        // whole run (it lacks another of its connectors): wait for that account, never fall back.
        const known = accounts.find((a) => isConnected(a, connector) && identityOn(a) === preference.identity);
        if (known) {
          const missing = connectors.filter((c) => !isConnected(known, c));
          const fixes = missing.filter((c) => findConnector(known, c)).map((c) => ({ account: known, connector: c }));
          return { kind: "preference-missing", connector, identity: preference.identity, account: known, fixes, missing, chosen: known.id === preference.account };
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
          onAccount = true;
        }
      }
      if (matching.length) {
        candidates = matching;
        preferred = true;
        if (workspace !== undefined) workspaces[connector] = workspace;
        if (onAccount) byAccount.push(connector);
        continue;
      }
      const account = accounts.find((a) => a.id === preference.account) ?? null;
      const listed = account ? findConnector(account, connector) : undefined;
      // Its account still has that workspace: signing in again is the fix.
      const sameWorkspace = listed !== undefined && (preference.identity === undefined || listed.identity === undefined || listed.identity === preference.identity);
      const lacks = account ? connectors.filter((c) => !isConnected(account, c)) : [];
      if (account && sameWorkspace) {
        const fixes = lacks.filter((c) => findConnector(account, c)).map((c) => ({ account, connector: c }));
        return { kind: "preference-missing", connector, identity: preference.identity, account, fixes, missing: lacks, chosen: true };
      }
      // The workspace is gone: ask again if there's a choice, else wait for the owner to say. A
      // choice of an account alone lacks its connectors there; one of a workspace lacks the workspace.
      if (identities.size >= 2) return askFor(connector, candidates);
      const missing = preference.identity === undefined ? lacks : [];
      return { kind: "preference-missing", connector, identity: preference.identity, account, fixes: [], missing, chosen: account !== null };
    }
    if (identities.size >= 2) return askFor(connector, candidates);
  }

  const usable = candidates.filter((a) => !isLimited(a, now));
  if (!usable.length) {
    const first = [...candidates].sort((x, y) => (x.limitedUntil ?? 0) - (y.limitedUntil ?? 0))[0] as ClaudeAccount;
    // A saved choice holds the run on its account: it waits there, and connecting elsewhere won't move it.
    if (byAccount.length) {
      return { kind: "limited", account: first, until: first.limitedUntil ?? now, pinned: false, only: candidates.length === 1, blocking: [], fixes: [], workspaces, chosen: byAccount };
    }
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
      chosen: [],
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

/**
 * Why a saved choice holds a run, as one clause that is true whatever is or isn't read yet: the
 * account it names needs a sign-in or lacks a connector, the account where its workspace is does,
 * or no connected account is known as that workspace (an unread one may be it). `sentence`
 * capitalises a clause that opens with a common word; an account's name is never capitalised.
 */
export function preferenceReason(r: Extract<Route, { kind: "preference-missing" }>, sentence = false): string {
  const label = chosenLabel(r);
  const names = (ids: ConnectorId[]) => listOf(ids.map(connectorLabel));
  if (r.account && r.fixes.length) {
    const which = r.chosen ? `the account you chose for ${label}` : `where ${label} is connected`;
    return `${names(r.fixes.map((f) => f.connector))} needs sign-in on ${r.account.name}, ${which}`;
  }
  if (r.account && r.missing.length) {
    return r.chosen ? `${r.account.name}, the account you chose for ${label}, has no ${names(r.missing)}` : `${label} is connected on ${r.account.name}, which has no ${names(r.missing)}`;
  }
  if (r.identity !== undefined) return `${sentence ? "No" : "no"} connected account is known as ${label} yet`;
  return `${sentence ? "The" : "the"} account you chose for ${label} is gone`;
}

/** "slot 3, the account you chose for Slack": a limit a saved choice holds the run on. */
function chosenAccount(r: Extract<Route, { kind: "limited" }>): string {
  return `${r.account.name}, the account you chose for ${listOf(r.chosen.map(connectorLabel))}`;
}

/**
 * An Auto surface's limit notice: what waits, and how to stop waiting where a sign-in would. A
 * saved choice's account is named as the one chosen: another account's connectors don't matter.
 */
export function limitNotice(r: Extract<Route, { kind: "limited" }>, now: number): string {
  const until = untilLabel(r.until, now);
  if (r.chosen.length) return `${chosenAccount(r)}, is limited until ${until}.`;
  return r.blocking.length
    ? `${blockingNames(r)} is only connected on ${r.only ? r.account.name : "limited accounts"}, limited until ${until}. Connect ${blockingNames(r)} on another account to avoid waiting.`
    : `${r.account.name} is the only account with all of its connectors connected, and it's limited until ${until}.`;
}

/** "A", "A and B", "A, B and C". */
export function listOf(items: string[]): string {
  if (items.length < 2) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The picker's Auto line. A saved choice's run says so; when the choice's workspace took it to
 * another account than the one the choice names (identity first), it says where that workspace is.
 */
export function autoLine(r: Route, connectors: ConnectorId[], preferences: ConnectorPreferences): string {
  if (r.kind !== "ready" || r.why !== "preference") return autoSummary(r);
  const elsewhere = connectors.find((c) => preferences[c]?.identity !== undefined && preferences[c]?.account !== r.account.id);
  return elsewhere ? `uses ${r.account.name}, where ${connectorLabel(elsewhere)} (${preferences[elsewhere]?.identity}) is connected` : `uses ${r.account.name}, as you chose`;
}

/**
 * The picker's line for a saved choice: the choice itself, as it was made ("Team workspace
 * (slot 2)", as Auto's question offered it; a workspace alone; or an account alone), never what
 * that account signs in to now, and never where Auto sends the run (the Auto line says that).
 * `chooser` is who made it (routingWho of its newest change): "you" unless another surface did.
 */
export function savedLine(connector: ConnectorId, preference: ConnectorPreference, accounts: ClaudeAccount[] | null, chooser = "you"): string {
  const name = preference.account === undefined ? undefined : accounts?.find((a) => a.id === preference.account)?.name;
  const what =
    preference.identity === undefined
      ? (name ?? (accounts && preference.account !== undefined ? "an account rlx no longer has" : "an account"))
      : name
        ? `${preference.identity} (${name})`
        : preference.identity;
  // Who chose it, when that was this person here or their manager agent; another surface's choice
  // reads plainly, and the "Changed by" line under it says who.
  if (chooser === "you" || chooser === "your manager agent") return `For ${connectorLabel(connector)}, ${chooser} chose ${what}.`;
  return `For ${connectorLabel(connector)}: ${what}.`;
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
      if (r.chosen.length) return `${chosenAccount(r)}, is usage-limited until ${untilLabel(r.until, now)}`;
      return r.pinned || !r.blocking.length
        ? `${r.account.name} is usage-limited until ${untilLabel(r.until, now)}`
        : `${blockingNames(r)} is only connected on ${r.only ? r.account.name : "limited accounts"}, limited until ${untilLabel(r.until, now)}`;
    case "ask":
      return `${connectorLabel(r.connector)} is connected on more than one workspace, and Auto needs to know which to use`;
    case "preference-missing":
      return preferenceReason(r);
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
      if (r.pinned) return `limited:${r.account.id}:pinned`;
      // A saved choice's way out is Ask again, not a sign-in.
      if (r.chosen.length) return `limited:${r.account.id}:chosen:${[...r.chosen].sort().join(",")}`;
      return `limited:${r.account.id}:${r.blocking.map((c) => `${c}@${r.workspaces[c] ?? ""}`).sort().join(",")}`;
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
      if (!r.account || !r.fixes.length) return `Waiting for ${chosenLabel(r)}`;
      // On the account where the chosen workspace is, it waits for that account's sign-in.
      return r.chosen ? `Waiting for ${chosenLabel(r)} on ${r.account.name}` : `Waiting for ${listOf(r.fixes.map((f) => connectorLabel(f.connector)))} on ${r.account.name}`;
    case "none":
      return r.missing.length ? `Waiting for ${listOf(r.missing.map(connectorLabel))} to be connected` : "Waiting for its connectors";
    case "pinned-missing":
      return r.account ? `Waiting: ${listOf(r.missing.map(connectorLabel))} isn't connected on ${r.account.name}` : "Waiting: its pinned account is gone";
    default:
      return "";
  }
}
