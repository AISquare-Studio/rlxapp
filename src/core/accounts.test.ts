import { describe, expect, it } from "vitest";
import { mockAccounts } from "../engine/fake/data.ts";
import { AUTO_ACCOUNT, type ClaudeAccount } from "../engine/types.ts";
import { connectorStatus, holdReason, route, type ConnectorPreferences, type Route } from "./accounts.ts";
import { CHROME_DEVTOOLS, GMAIL, GOOGLE_CALENDAR, GOOGLE_DRIVE, LINEAR, SLACK, TICKTICK } from "./connectors.ts";

const NOW = new Date(2026, 10, 29, 10, 0).getTime();
const FIVE_PM = new Date(2026, 10, 29, 17, 0).getTime();
const measured = mockAccounts("measured", NOW, FIVE_PM);
const none: ConnectorPreferences = {};

const picked = (r: Route) => (r.kind === "ready" ? r.account.id : r.kind);
const account = (accounts: ClaudeAccount[], id: string) => accounts.find((a) => a.id === id) as ClaudeAccount;
/** The measured accounts, with one account's headroom changed. */
const withHeadroom = (id: string, headroom: number) => measured.map((a) => (a.id === id ? { ...a, headroom } : a));

describe("Auto: an account where ALL the connectors are connected, then the most headroom", () => {
  it("picks slot 1 for Slack: the only account with it connected", () => {
    const r = route(measured, [SLACK], AUTO_ACCOUNT, none, NOW);
    expect(picked(r)).toBe("slot-1");
    expect(r.kind === "ready" && r.why).toBe("only");
  });

  it("picks among slots 1-3 for Gmail by headroom, and follows the headroom when it moves", () => {
    // Measured headroom: slot 1 58%, slot 2 86%, slot 3 71%. Slot 4 has no Gmail.
    expect(picked(route(measured, [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
    expect(picked(route(withHeadroom("slot-3", 0.95), [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-3");
    expect(picked(route(withHeadroom("slot-1", 0.99), [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-1");
    // Slot 4 has the most headroom of all, but no Gmail: never picked for it.
    expect(picked(route(withHeadroom("slot-4", 1), [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
  });

  it("needs every connector on the same account: Slack and Gmail together are slot 1 only", () => {
    expect(picked(route(measured, [SLACK, GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-1");
    expect(picked(route(measured, [GOOGLE_CALENDAR, GOOGLE_DRIVE], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
    // A local MCP server is in one home only.
    expect(picked(route(measured, [CHROME_DEVTOOLS, GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-1");
  });

  it("breaks a headroom tie by slot order", () => {
    const tied = measured.map((a) => ({ ...a, headroom: 0.5 }));
    expect(picked(route(tied, [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-1");
  });

  it("takes the most headroom of all when the run needs no connectors", () => {
    expect(picked(route(measured, [], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
  });

  it("says no account has Linear connected, and offers sign-ins on the accounts that list it, most headroom first", () => {
    const r = route(measured, [LINEAR], AUTO_ACCOUNT, none, NOW);
    expect(r).toMatchObject({ kind: "none", missing: [LINEAR] });
    expect(r.kind === "none" && r.fixes.map((f) => `${f.connector} on ${f.account.id}`)).toEqual([`${LINEAR} on slot-2`, `${LINEAR} on slot-3`, `${LINEAR} on slot-1`]);
    expect(holdReason(r)).toBe("no account has Linear connected");
  });

  it("can use slot 2 for Slack once Slack is connected there, by headroom", () => {
    const connected = measured.map((a) => (a.id === "slot-2" ? { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { ...c, status: "connected" as const, identity: "Team workspace" } : c)) } : a));
    expect(picked(route(connected, [SLACK], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
  });

  it("is unknown until the accounts are read: the host routes it", () => {
    expect(route(null, [SLACK], AUTO_ACCOUNT, none, NOW)).toEqual({ kind: "unknown" });
  });
});

describe("a pin overrides Auto", () => {
  it("uses the pinned account even when Auto would pick another", () => {
    const r = route(measured, [GMAIL], { kind: "pinned", account: "slot-3" }, none, NOW);
    expect(r).toMatchObject({ kind: "ready", why: "pinned" });
    expect(picked(r)).toBe("slot-3");
  });

  it("never falls back to Auto when the pinned account can't run it: it says why", () => {
    const needsSignIn = route(measured, [SLACK], { kind: "pinned", account: "slot-2" }, none, NOW);
    expect(needsSignIn).toMatchObject({ kind: "pinned-missing", missing: [SLACK] });
    expect(needsSignIn.kind === "pinned-missing" && needsSignIn.fixes.map((f) => f.account.id)).toEqual(["slot-2"]);
    const absent = route(measured, [SLACK], { kind: "pinned", account: "slot-4" }, none, NOW);
    expect(absent).toMatchObject({ kind: "pinned-missing", fixes: [] });
    expect(route(measured, [SLACK], { kind: "pinned", account: "slot-9" }, none, NOW)).toMatchObject({ kind: "pinned-missing", account: null });
  });

  it("waits for a pinned account that is limited", () => {
    const limited = mockAccounts("limited", NOW, FIVE_PM);
    expect(route(limited, [GMAIL], { kind: "pinned", account: "slot-1" }, none, NOW)).toMatchObject({ kind: "limited", pinned: true, until: FIVE_PM });
  });
});

describe("limits: nothing moves silently", () => {
  const limited = mockAccounts("limited", NOW, FIVE_PM);

  it("holds Slack when its only account is limited, says until when, and offers Connect on another account", () => {
    const r = route(limited, [SLACK], AUTO_ACCOUNT, none, NOW);
    expect(r).toMatchObject({ kind: "limited", pinned: false, only: true, until: FIVE_PM, blocking: [SLACK] });
    expect(r.kind === "limited" && r.account.id).toBe("slot-1");
    expect(r.kind === "limited" && r.fixes[0]?.account.id).toBe("slot-2");
    expect(holdReason(r)).toBe("Slack is only connected on slot 1, limited until 17:00");
  });

  it("still routes Gmail around the limited account: other accounts have it connected", () => {
    expect(picked(route(limited, [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
    expect(picked(route(withHeadroom("slot-1", 1).map((a) => (a.id === "slot-1" ? { ...a, limitedUntil: FIVE_PM } : a)), [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
  });

  it("names only the connectors that are stuck: Slack and Gmail wait on Slack", () => {
    expect(route(limited, [SLACK, GMAIL], AUTO_ACCOUNT, none, NOW)).toMatchObject({ kind: "limited", blocking: [SLACK] });
  });

  it("runs again once the limit has reset", () => {
    expect(picked(route(limited, [SLACK], AUTO_ACCOUNT, none, FIVE_PM + 1))).toBe("slot-1");
  });
});

describe("identity: two workspaces, asked once", () => {
  const two = mockAccounts("two-workspaces", NOW, FIVE_PM);

  it("labels each account's Slack by its workspace", () => {
    expect(connectorStatus(account(two, "slot-1"), SLACK, true)).toBe("Slack (Team workspace) ✓");
    expect(connectorStatus(account(two, "slot-3"), SLACK, true)).toBe("Slack (Other workspace) ✓");
    expect(connectorStatus(account(two, "slot-4"), SLACK)).toBe("no Slack");
  });

  it("asks which workspace when there is no preference, and never guesses by headroom", () => {
    const r = route(two, [SLACK], AUTO_ACCOUNT, none, NOW);
    expect(r.kind).toBe("ask");
    expect(r.kind === "ask" && r.options.map((o) => `${o.identity} on ${o.account.id}`)).toEqual(["Team workspace on slot-1", "Other workspace on slot-3"]);
  });

  it("follows the saved answer, by workspace: another account on the same workspace can share the load", () => {
    const preference: ConnectorPreferences = { [SLACK]: { account: "slot-3", identity: "Other workspace" } };
    expect(route(two, [SLACK], AUTO_ACCOUNT, preference, NOW)).toMatchObject({ kind: "ready", why: "preference" });
    expect(picked(route(two, [SLACK], AUTO_ACCOUNT, preference, NOW))).toBe("slot-3");
    const team: ConnectorPreferences = { [SLACK]: { account: "slot-1", identity: "Team workspace" } };
    expect(picked(route(two, [SLACK], AUTO_ACCOUNT, team, NOW))).toBe("slot-1");
  });

  it("asks again when the saved workspace is no longer connected anywhere", () => {
    const stale: ConnectorPreferences = { [SLACK]: { account: "slot-2", identity: "Gone workspace" } };
    expect(route(two, [SLACK], AUTO_ACCOUNT, stale, NOW).kind).toBe("ask");
  });

  it("doesn't ask about a connector on one workspace only", () => {
    expect(picked(route(measured, [TICKTICK], AUTO_ACCOUNT, none, NOW))).toBe("slot-4");
    expect(picked(route(two, [GMAIL], AUTO_ACCOUNT, none, NOW))).toBe("slot-2");
  });
});
