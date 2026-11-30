/**
 * Routing preferences, as the app shows their changes (rlx #691 5.4, and the three conditions for
 * letting the CLI and the TUI, so the manager agent too, write `routing.*`):
 * 1. every change says who set it (rlxd's settings events: role, client, device);
 * 2. the app shows a change made elsewhere, in one quiet line, and lets the person revert it, or
 *    any recent one from a short history;
 * 3. every send's approval card names the account it goes out on, and can't be approved while
 *    that account can't be named.
 * Routing never sends anything by itself: every send stays the gate's.
 */
import { findConnector, route, type ConnectorPreference, type ConnectorPreferences } from "./accounts.ts";
import { connectorLabel, type ConnectorId } from "./connectors.ts";
import type { SendAccountRef } from "./pending.ts";
import { AUTO_ACCOUNT, type ClaudeAccount, type RoutingChange, type RoutingValue, type SettingsActor, type SpacePreference } from "../engine/types.ts";

/** The manager agent's verb (`rlx accounts prefer`) names this client. // align to rlxd settings events */
export const MANAGER_CLIENT = "rlx-manager";

/** This app's own connection made it: nothing to tell the person. */
export function isOwnChange(by: SettingsActor, self: SettingsActor | null): boolean {
  return self !== null && by.role === self.role && by.client === self.client && by.device === self.device;
}

/** Who made a change, in words: "you", "your manager agent", "the terminal", "the command line", "Desk PC", "Remote". */
export function routingWho(by: SettingsActor, self: SettingsActor | null): string {
  if (isOwnChange(by, self)) return "you";
  switch (by.role) {
    case "app":
      return by.device ?? "another device";
    case "tui":
      return "the terminal";
    case "cli":
      return by.client === MANAGER_CLIENT ? "your manager agent" : "the command line";
    case "remote":
      return "Remote";
  }
}

/** "Changed by your manager agent", "Changed on Desk PC". */
export function changedBy(by: SettingsActor, self: SettingsActor | null): string {
  return by.role === "app" && !isOwnChange(by, self) ? `Changed on ${routingWho(by, self)}` : `Changed by ${routingWho(by, self)}`;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The entries (connectors, or spaces) a change touched. */
export function touched(change: Pick<RoutingChange, "value" | "previous">): string[] {
  const ids = new Set([...Object.keys(change.previous), ...Object.keys(change.value)]);
  return [...ids].filter((id) => !same(change.previous[id], change.value[id])).sort();
}

/** The newest change to `connector`'s preference (`routing.connectors`), from the history (newest first). */
export function latestChangeFor(changes: RoutingChange[], connector: ConnectorId): RoutingChange | undefined {
  return changes.find((change) => change.key === "routing.connectors" && touched(change).includes(connector));
}

/**
 * The newest change to `connector`'s preference, when someone other than this app made it: the
 * picker shows it in one quiet line, with Undo. Once this app changes it (an Undo too), it goes.
 */
export function externalChangeFor(changes: RoutingChange[], connector: ConnectorId, self: SettingsActor | null): RoutingChange | undefined {
  const latest = latestChangeFor(changes, connector);
  return latest && !isOwnChange(latest.by, self) ? latest : undefined;
}

const accountName = (account: string | undefined, accounts: ClaudeAccount[] | null) => (account ? (accounts?.find((a) => a.id === account)?.name ?? account) : undefined);

/** A connector's choice, in words: "slot 2", "Team workspace (slot 2)", "ask each time" (none). */
export function preferenceText(preference: ConnectorPreference | undefined, accounts: ClaudeAccount[] | null): string {
  if (!preference) return "ask each time";
  const name = accountName(preference.account, accounts);
  if (preference.identity) return name ? `${preference.identity} (${name})` : preference.identity;
  return name ?? "an account";
}

/** A space's choice, in words: "slot 1", "slot 1, Slack on slot 2", "no choice" (none). */
export function spaceText(space: SpacePreference | undefined, accounts: ClaudeAccount[] | null): string {
  if (!space) return "no choice";
  const parts = [accountName(space.account, accounts), ...Object.entries(space.connectors ?? {}).map(([c, p]) => `${connectorLabel(c)} on ${preferenceText(p, accounts)}`)];
  return parts.filter(Boolean).join(", ") || "no choice";
}

/** A change's from → to, one line per entry: "Slack: slot 1 → slot 2", "Space acme: no choice → slot 1". */
export function changeLines(change: RoutingChange, accounts: ClaudeAccount[] | null): string[] {
  return touched(change).map((id) =>
    change.key === "routing.connectors"
      ? `${connectorLabel(id)}: ${preferenceText(change.previous[id] as ConnectorPreference | undefined, accounts)} → ${preferenceText(change.value[id] as ConnectorPreference | undefined, accounts)}`
      : `Space ${id}: ${spaceText(change.previous[id] as SpacePreference | undefined, accounts)} → ${spaceText(change.value[id] as SpacePreference | undefined, accounts)}`,
  );
}

/**
 * The value a revert sets: the key as it is now, with the entries that change touched put back as
 * they were before it. Other entries, and later changes to them, stay as they are.
 */
export function revertedValue(current: RoutingValue, change: RoutingChange): RoutingValue {
  const next: RoutingValue = { ...current };
  for (const id of touched(change)) {
    const before = change.previous[id];
    if (before) next[id] = before;
    else delete next[id];
  }
  return next;
}

/** The account a send goes out on, and the connector's identity there. */
export interface SendAccount {
  account: ClaudeAccount;
  identity?: string;
}

/**
 * The account a send goes out on: the run's own (a write rlx held for approval: `account`), or
 * the one Auto routes the draft's connector to now. Null when it can't be named (no accounts read
 * yet, an account rlx no longer has, or Auto can't pick one): the card says so, and Approve waits.
 */
export function sendAccount(accounts: ClaudeAccount[] | null, connector: ConnectorId, preferences: ConnectorPreferences, now: number, account?: string): SendAccount | null {
  if (!accounts) return null;
  let chosen: ClaudeAccount | undefined;
  if (account) chosen = accounts.find((a) => a.id === account);
  else {
    const r = route(accounts, [connector], AUTO_ACCOUNT, preferences, now);
    // Limited, it waits for that account's reset, and still goes out on it.
    chosen = r.kind === "ready" || r.kind === "limited" ? r.account : undefined;
  }
  if (!chosen) return null;
  const identity = findConnector(chosen, connector)?.identity;
  return identity ? { account: chosen, identity } : { account: chosen };
}

/** The account a send goes out on, as a decision records it: the slot, and the identity when known. */
export function accountRef(sent: SendAccount): SendAccountRef {
  return sent.identity ? { account: sent.account.id, identity: sent.identity } : { account: sent.account.id };
}

/** What a sent item's record says it went out on: "From slot 2 · Slack (Team workspace)". */
export function sentFromLine(from: { name: string; identity?: string }, connector: ConnectorId): string {
  return `From ${from.name} · ${connectorLabel(connector)}${from.identity ? ` (${from.identity})` : ""}`;
}

/** A send card's account line: "From slot 2 · Slack (Team workspace)", or that it can't say yet. */
export function sendAccountLine(sent: SendAccount | null, connector: ConnectorId): string {
  if (!sent) return "Account unknown · it can be approved once rlx can say which account sends it";
  return sentFromLine({ name: sent.account.name, ...(sent.identity ? { identity: sent.identity } : {}) }, connector);
}

/** The newest change to `routing.spaces`, when someone other than this app made it: one quiet line, with Undo. */
export function externalSpacesChange(changes: RoutingChange[], self: SettingsActor | null): RoutingChange | undefined {
  const latest = changes.find((change) => change.key === "routing.spaces" && touched(change).length > 0);
  return latest && !isOwnChange(latest.by, self) ? latest : undefined;
}

/** "Space acme changed by your manager agent", "Spaces acme, beta changed on Desk PC". */
export function spacesChangedBy(change: RoutingChange, self: SettingsActor | null): string {
  const spaces = touched(change);
  const by = changedBy(change.by, self);
  return `${spaces.length === 1 ? "Space" : "Spaces"} ${spaces.join(", ")} ${by.charAt(0).toLowerCase()}${by.slice(1)}`;
}

/**
 * The newer changes to the same entries as `change` (the history is newest first): a revert of
 * `change` would put its entries back over them, so the history asks first.
 */
export function changedSince(changes: RoutingChange[], change: RoutingChange): RoutingChange[] {
  const mine = new Set(touched(change));
  return changes.filter((other) => other.key === change.key && other.version > change.version && touched(other).some((id) => mine.has(id)));
}
