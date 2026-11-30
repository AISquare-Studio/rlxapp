import { describe, expect, it } from "vitest";
import { mockAccounts } from "../engine/fake/data.ts";
import { AUTO_ACCOUNT, type AccountChoice, type AccountConnector, type ClaudeAccount } from "../engine/types.ts";
import {
  accountSummary,
  ambiguous,
  autoLine,
  causeOf,
  connectorStatus,
  holdReason,
  limitNotice,
  planNotices,
  preferenceReason,
  quietLine,
  route,
  savedLine,
  untilLabel,
  type ConnectorPreferences,
  type Route,
} from "./accounts.ts";
import { CHROME_DEVTOOLS, GMAIL, GOOGLE_CALENDAR, GOOGLE_DRIVE, LINEAR, MONDAY, SLACK, TICKTICK, connectorLabel } from "./connectors.ts";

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
    expect(holdReason(r, NOW)).toBe("no account has Linear connected");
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
    expect(holdReason(r, NOW)).toBe("Slack is only connected on slot 1, limited until 17:00");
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

describe("a limit on the workspace the owner chose", () => {
  const two = mockAccounts("two-workspaces", NOW, FIVE_PM);
  const teamLimited = two.map((a) => (a.id === "slot-1" ? { ...a, limitedUntil: FIVE_PM } : a));
  const team: ConnectorPreferences = { [SLACK]: { account: "slot-1", identity: "Team workspace" } };

  it("names the workspace, and never counts the other workspace's account as a way around it", () => {
    const r = route(teamLimited, [SLACK], AUTO_ACCOUNT, team, NOW);
    expect(r).toMatchObject({ kind: "limited", only: true, blocking: [SLACK], workspaces: { [SLACK]: "Team workspace" } });
    // Slot 3 has Slack connected, on the other workspace: not a fix. Slot 2 can sign in.
    expect(r.kind === "limited" && r.fixes.map((f) => f.account.id)).toEqual(["slot-2"]);
    expect(holdReason(r, NOW)).toBe("Slack (Team workspace) is only connected on slot 1, limited until 17:00");
  });
});

describe("one cause, one notice per screen", () => {
  const limited = mockAccounts("limited", NOW, FIVE_PM);
  const two = mockAccounts("two-workspaces", NOW, FIVE_PM);

  it("gives the first surface held by a cause the full notice, and later ones a quiet line", () => {
    const at = (accounts: ClaudeAccount[], connectors: string[]) => route(accounts, connectors, AUTO_ACCOUNT, none, NOW);
    const plan = planNotices([
      { key: "agent:start-of-day", route: at(limited, [GOOGLE_CALENDAR, GOOGLE_DRIVE, GMAIL, SLACK]) },
      { key: "widget:w-slack", route: at(limited, [SLACK]) },
      { key: "widget:w-gmail", route: at(limited, [GMAIL]) },
      { key: "widget:w-linear", route: at(limited, [LINEAR]) },
      { key: "widget:w-linear-2", route: at(limited, [LINEAR]) },
    ]);
    expect([...plan]).toEqual([
      ["agent:start-of-day", "full"],
      ["widget:w-slack", "quiet"],
      ["widget:w-linear", "full"],
      ["widget:w-linear-2", "quiet"],
    ]);
  });

  it("asks about one connector once, whichever surfaces need it", () => {
    const plan = planNotices(["slack-agent", "gtm-agent", "start-of-day"].map((id) => ({ key: `agent:${id}`, route: route(two, id === "gtm-agent" ? [SLACK, GMAIL] : [SLACK], AUTO_ACCOUNT, none, NOW) })));
    expect([...plan.values()]).toEqual(["full", "quiet", "quiet"]);
    expect(causeOf(route(two, [SLACK], AUTO_ACCOUNT, none, NOW))).toBe(`ask:${SLACK}`);
  });

  it("says the quiet line in a few words, with no actions", () => {
    expect(quietLine(route(limited, [SLACK], AUTO_ACCOUNT, none, NOW), NOW)).toBe("Waiting for slot 1 · back at 17:00");
    expect(quietLine(route(two, [SLACK], AUTO_ACCOUNT, none, NOW), NOW)).toBe("Waiting for your Slack choice");
    expect(quietLine(route(measured, [LINEAR], AUTO_ACCOUNT, none, NOW), NOW)).toBe("Waiting for Linear to be connected");
  });
});

describe("labels", () => {
  it("says when a limit resets: today's time, or tomorrow's", () => {
    expect(untilLabel(FIVE_PM, NOW)).toBe("17:00");
    expect(untilLabel(FIVE_PM + 24 * 3_600_000, NOW)).toBe("tomorrow 17:00");
  });

  it("spells monday.com as Claude Code names its server (tools mcp__claude_ai_monday_com__*)", () => {
    expect(MONDAY).toBe("claude.ai monday.com");
    expect(connectorLabel(MONDAY)).toBe("monday.com");
  });
});

describe("a saved workspace choice is honoured, never moved silently", () => {
  const other: ConnectorPreferences = { [SLACK]: { account: "slot-3", identity: "Other workspace" } };

  it("waits for the chosen workspace's account to sign in again, even with only one workspace left", () => {
    // The measured map: slot 3's Slack needs sign-in again; slot 1's (the team's) is connected.
    const r = route(measured, [SLACK], AUTO_ACCOUNT, other, NOW);
    expect(r).toMatchObject({ kind: "preference-missing", connector: SLACK, identity: "Other workspace" });
    expect(r.kind === "preference-missing" && r.fixes.map((f) => `${f.connector} on ${f.account.id}`)).toEqual([`${SLACK} on slot-3`]);
    expect(holdReason(r, NOW)).toBe("Slack needs sign-in on slot 3, the account you chose for Slack (Other workspace)");
    expect(quietLine(r, NOW)).toBe("Waiting for Slack (Other workspace) on slot 3");
    // Every Slack run waits for it, not just Slack alone.
    expect(route(measured, [SLACK, GMAIL], AUTO_ACCOUNT, other, NOW).kind).toBe("preference-missing");
  });

  it("waits for the owner when the chosen workspace is gone and only one other is left", () => {
    const gone: ConnectorPreferences = { [SLACK]: { account: "slot-9", identity: "Gone workspace" } };
    const r = route(measured, [SLACK], AUTO_ACCOUNT, gone, NOW);
    expect(r).toMatchObject({ kind: "preference-missing", fixes: [], missing: [] });
    expect(holdReason(r, NOW)).toBe("no connected account is known as Slack (Gone workspace) yet");
  });

  it("uses the chosen workspace again once its account is signed in", () => {
    const back = measured.map((a) => (a.id === "slot-3" ? { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { ...c, status: "connected" as const } : c)) } : a));
    expect(route(back, [SLACK], AUTO_ACCOUNT, other, NOW)).toMatchObject({ kind: "ready", why: "preference" });
    expect(picked(route(back, [SLACK], AUTO_ACCOUNT, other, NOW))).toBe("slot-3");
  });
});

describe("a saved choice while the workspace isn't read yet: its account runs it, as rlxd routes it", () => {
  // Today's host reads no identities: each account's Slack is listed with no workspace.
  const withoutWorkspace = ({ identity: _unread, ...connector }: AccountConnector) => connector;
  const unread = (accounts: ClaudeAccount[], ids: string[]) =>
    accounts.map((a) => (ids.includes(a.id) ? { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? withoutWorkspace(c) : c)) } : a));
  const two = mockAccounts("two-workspaces", NOW, FIVE_PM);
  const blind = unread(two, ["slot-1", "slot-3"]);
  const team: ConnectorPreferences = { [SLACK]: { account: "slot-1", identity: "Team workspace" } };

  it("(a) runs on the chosen account, by preference, not where the headroom is", () => {
    expect(picked(route(blind, [SLACK], AUTO_ACCOUNT, none, NOW))).toBe("slot-3"); // headroom 0.71 over 0.58
    expect(route(blind, [SLACK], AUTO_ACCOUNT, team, NOW)).toMatchObject({ kind: "ready", why: "preference" });
    expect(picked(route(blind, [SLACK], AUTO_ACCOUNT, team, NOW))).toBe("slot-1");
  });

  it("matches the workspace first: another account where it is read takes the run", () => {
    // Slot 1 reads the team's workspace; slot 3, the chosen account, reads none yet.
    const chosenUnread: ConnectorPreferences = { [SLACK]: { account: "slot-3", identity: "Team workspace" } };
    expect(picked(route(unread(two, ["slot-3"]), [SLACK], AUTO_ACCOUNT, chosenUnread, NOW))).toBe("slot-1");
  });

  it("falls back to the chosen account even when another account's workspace is read (rlxd #707, case d)", () => {
    // Slot 1 is read as another workspace; slot 2, the chosen account, is connected and unread.
    const d = measured.map((a) => {
      if (a.id === "slot-1") return { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { ...c, identity: "Other workspace" } : c)) };
      if (a.id === "slot-2") return { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { id: c.id, kind: c.kind, status: "connected" as const } : c)) };
      return a;
    });
    const chosen: ConnectorPreferences = { [SLACK]: { account: "slot-2", identity: "Team workspace" } };
    expect(route(d, [SLACK], AUTO_ACCOUNT, chosen, NOW)).toMatchObject({ kind: "ready", why: "preference" });
    expect(picked(route(d, [SLACK], AUTO_ACCOUNT, chosen, NOW))).toBe("slot-2");
    // Without the choice, slot 2 would only be picked by headroom.
    expect(route(d, [SLACK], AUTO_ACCOUNT, none, NOW)).toMatchObject({ kind: "ready", why: "headroom" });
  });

  it("waits for a connected account known as the workspace that lacks another of the run's connectors (E7)", () => {
    // A Slack and Gmail run. Slot 1 is Slack-connected and read as the team's workspace, with
    // Gmail needing sign-in; slot 2, the chosen account, is unread and has both connected.
    const e7 = measured.map((a) => {
      if (a.id === "slot-1") return { ...a, connectors: a.connectors.map((c) => (c.id === GMAIL ? { ...c, status: "needs-auth" as const } : c)) };
      if (a.id === "slot-2") return { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { id: c.id, kind: c.kind, status: "connected" as const } : c)) };
      return a;
    });
    const chosen: ConnectorPreferences = { [SLACK]: { account: "slot-2", identity: "Team workspace" } };
    const r = route(e7, [SLACK, GMAIL], AUTO_ACCOUNT, chosen, NOW);
    expect(r).toMatchObject({ kind: "preference-missing", connector: SLACK, identity: "Team workspace" });
    expect(r.kind === "preference-missing" && r.account?.id).toBe("slot-1");
    expect(r.kind === "preference-missing" && r.fixes.map((f) => `${f.connector} on ${f.account.id}`)).toEqual([`${GMAIL} on slot-1`]);
    // Slot 2 is the account the choice names; slot 1 is only where its workspace is.
    expect(r).toMatchObject({ chosen: false, missing: [GMAIL] });
    expect(holdReason(r, NOW)).toBe("Gmail needs sign-in on slot 1, where Slack (Team workspace) is connected");
    expect(quietLine(r, NOW)).toBe("Waiting for Gmail on slot 1");
    // Slack alone goes to slot 1, by its workspace.
    expect(picked(route(e7, [SLACK], AUTO_ACCOUNT, chosen, NOW))).toBe("slot-1");
    // With Gmail not even listed on slot 1, it still waits for slot 1: never slot 2.
    const unlisted = e7.map((a) => (a.id === "slot-1" ? { ...a, connectors: a.connectors.filter((c) => c.id !== GMAIL) } : a));
    const still = route(unlisted, [SLACK, GMAIL], AUTO_ACCOUNT, chosen, NOW);
    expect(still).toMatchObject({ kind: "preference-missing", fixes: [], missing: [GMAIL], chosen: false });
    expect(still.kind === "preference-missing" && still.account?.id).toBe("slot-1");
    // Slack (Team workspace) IS connected there: the notice says what slot 1 lacks.
    expect(holdReason(still, NOW)).toBe("Slack (Team workspace) is connected on slot 1, which has no Gmail");
  });

  it("(b) waits when the chosen account's workspace is read and is another one: never another account", () => {
    // Slot 3 reads the other workspace; slot 1, unread, is connected and would be free.
    const r = route(unread(two, ["slot-1"]), [SLACK], AUTO_ACCOUNT, { [SLACK]: { account: "slot-3", identity: "Team workspace" } }, NOW);
    expect(r).toMatchObject({ kind: "preference-missing", connector: SLACK, identity: "Team workspace", fixes: [], missing: [] });
    expect(r.kind === "preference-missing" && r.account?.id).toBe("slot-3");
    // Slot 1 has Slack connected, unread: it may be the team's, so the notice never says "isn't connected".
    expect(holdReason(r, NOW)).toBe("no connected account is known as Slack (Team workspace) yet");
  });

  it("(c) waits on a workspace chosen with no account while no workspace is read", () => {
    const r = route(blind, [SLACK], AUTO_ACCOUNT, { [SLACK]: { identity: "Team workspace" } }, NOW);
    expect(r).toMatchObject({ kind: "preference-missing", connector: SLACK, identity: "Team workspace", account: null, fixes: [] });
    expect(holdReason(r, NOW)).toBe("no connected account is known as Slack (Team workspace) yet");
    // Once a workspace is read, the choice finds it, on whichever account has it.
    expect(picked(route(unread(two, ["slot-3"]), [SLACK], AUTO_ACCOUNT, { [SLACK]: { identity: "Team workspace" } }, NOW))).toBe("slot-1");
  });

  it("(d) waits for the chosen account when it needs sign-in or is limited: never another account", () => {
    // The measured map, read as today's host reads it: Slack connected on slot 1 only.
    const other: ConnectorPreferences = { [SLACK]: { account: "slot-3", identity: "Other workspace" } };
    const signIn = route(unread(measured, ["slot-1", "slot-2", "slot-3"]), [SLACK], AUTO_ACCOUNT, other, NOW);
    expect(signIn).toMatchObject({ kind: "preference-missing", connector: SLACK });
    expect(signIn.kind === "preference-missing" && signIn.fixes.map((f) => `${f.connector} on ${f.account.id}`)).toEqual([`${SLACK} on slot-3`]);
    expect(holdReason(signIn, NOW)).toBe("Slack needs sign-in on slot 3, the account you chose for Slack (Other workspace)");

    const limited = blind.map((a) => (a.id === "slot-3" ? { ...a, limitedUntil: FIVE_PM } : a));
    const held = route(limited, [SLACK], AUTO_ACCOUNT, other, NOW);
    // Slot 3's workspace isn't read, so the notice claims none: slot 1 has Slack connected too.
    // The choice holds the run on slot 3, so a sign-in elsewhere is no way out: none is offered.
    expect(held).toMatchObject({ kind: "limited", only: true, blocking: [], fixes: [], workspaces: {}, chosen: [SLACK] });
    expect(held.kind === "limited" && held.account.id).toBe("slot-3");
    expect(holdReason(held, NOW)).toBe("slot 3, the account you chose for Slack, is usage-limited until 17:00");
  });
});

describe("the copy says only what is true, whatever is read yet (UI test #5506)", () => {
  /** The measured accounts with one account's Slack replaced: its status, and its workspace if read. */
  const withSlack = (accounts: ClaudeAccount[], id: string, status: AccountConnector["status"], identity?: string) =>
    accounts.map((a) =>
      a.id === id ? { ...a, connectors: a.connectors.map((c) => (c.id === SLACK ? { id: SLACK, kind: c.kind, status, ...(identity ? { identity } : {}) } : c)) } : a,
    );
  const missingOf = (r: Route) => {
    if (r.kind !== "preference-missing") throw new Error(`expected preference-missing, got ${r.kind}`);
    return r;
  };
  const limitOf = (r: Route) => {
    if (r.kind !== "limited") throw new Error(`expected limited, got ${r.kind}`);
    return r;
  };
  const team: ConnectorPreferences = { [SLACK]: { account: "slot-3", identity: "Team workspace" } };
  // Slack connected on slots 1 and 3, neither read; slot 2's needs sign-in.
  const unreadOn13 = withSlack(withSlack(withSlack(measured, "slot-1", "connected"), "slot-2", "needs-auth"), "slot-3", "connected");

  it("(1) a limit a saved choice holds the run on names the chosen account, and offers no sign-in elsewhere", () => {
    // D2: slot 3, the chosen account, is limited; slot 1 has Slack connected and isn't.
    const d2 = limitOf(route(unreadOn13.map((a) => (a.id === "slot-3" ? { ...a, limitedUntil: FIVE_PM } : a)), [SLACK], AUTO_ACCOUNT, team, NOW));
    expect(d2).toMatchObject({ account: { id: "slot-3" }, chosen: [SLACK], blocking: [], fixes: [] });
    expect(limitNotice(d2, NOW)).toBe("slot 3, the account you chose for Slack, is limited until 17:00.");
    expect(holdReason(d2, NOW)).toBe("slot 3, the account you chose for Slack, is usage-limited until 17:00");
    expect(quietLine(d2, NOW)).toBe("Waiting for slot 3 · back at 17:00");
    expect(causeOf(d2)).toBe(`limited:slot-3:chosen:${SLACK}`);
    // D3: no other account has Slack connected. Connecting it on slot 2 wouldn't move the run
    // (the choice still names slot 3), so the notice doesn't say it would.
    const alone = withSlack(unreadOn13, "slot-1", "needs-auth").map((a) => (a.id === "slot-3" ? { ...a, limitedUntil: FIVE_PM } : a));
    const d3 = limitOf(route(alone, [SLACK], AUTO_ACCOUNT, team, NOW));
    expect(d3).toMatchObject({ chosen: [SLACK], fixes: [] });
    expect(limitNotice(d3, NOW)).toBe("slot 3, the account you chose for Slack, is limited until 17:00.");
    // With no choice, connecting Slack elsewhere is the way out, and the notice says so.
    const free = limitOf(route(alone, [SLACK], AUTO_ACCOUNT, none, NOW));
    expect(free.chosen).toEqual([]);
    expect(limitNotice(free, NOW)).toBe("Slack is only connected on slot 3, limited until 17:00. Connect Slack on another account to avoid waiting.");
  });

  it("(2) E7: the account where the chosen workspace is, isn't called the account you chose", () => {
    const e7 = withSlack(withSlack(measured, "slot-2", "connected"), "slot-1", "connected", "Team workspace").map((a) =>
      a.id === "slot-1" ? { ...a, connectors: a.connectors.map((c) => (c.id === GMAIL ? { ...c, status: "needs-auth" as const } : c)) } : a,
    );
    const chosen2: ConnectorPreferences = { [SLACK]: { account: "slot-2", identity: "Team workspace" } };
    const r = missingOf(route(e7, [SLACK, GMAIL], AUTO_ACCOUNT, chosen2, NOW));
    expect(preferenceReason(r, true)).toBe("Gmail needs sign-in on slot 1, where Slack (Team workspace) is connected");
    // The account the choice names keeps "the account you chose" (D1: slot 3's Slack needs sign-in).
    const d1 = missingOf(route(withSlack(unreadOn13, "slot-3", "needs-auth"), [SLACK], AUTO_ACCOUNT, team, NOW));
    expect(d1).toMatchObject({ account: { id: "slot-3" }, chosen: true });
    expect(preferenceReason(d1, true)).toBe("Slack needs sign-in on slot 3, the account you chose for Slack (Team workspace)");
    // An account chosen alone that lacks a connector it doesn't even list, while slot 3 has both.
    const noGmail = withSlack(e7, "slot-3", "connected").map((a) => (a.id === "slot-2" ? { ...a, connectors: a.connectors.filter((c) => c.id !== GMAIL) } : a));
    const alone = missingOf(route(noGmail, [SLACK, GMAIL], AUTO_ACCOUNT, { [SLACK]: { account: "slot-2" } }, NOW));
    expect(preferenceReason(alone, true)).toBe("slot 2, the account you chose for Slack, has no Gmail");
  });

  it("(4) a workspace no connected account is known as is unread, not unconnected (B, C)", () => {
    // B: slot 3, the chosen account, is read as another workspace; slot 1 is connected, unread.
    const b = missingOf(route(withSlack(unreadOn13, "slot-3", "connected", "Other workspace"), [SLACK], AUTO_ACCOUNT, team, NOW));
    expect(preferenceReason(b, true)).toBe("No connected account is known as Slack (Team workspace) yet");
    // C: a workspace chosen with no account, nothing read.
    const c = missingOf(route(unreadOn13, [SLACK], AUTO_ACCOUNT, { [SLACK]: { identity: "Team workspace" } }, NOW));
    expect(preferenceReason(c, true)).toBe("No connected account is known as Slack (Team workspace) yet");
    // An account chosen alone that rlx no longer has.
    const gone = missingOf(route(measured, [SLACK], AUTO_ACCOUNT, { [SLACK]: { account: "slot-9" } }, NOW));
    expect(preferenceReason(gone, true)).toBe("The account you chose for Slack is gone");
    expect(holdReason(gone, NOW)).toBe("the account you chose for Slack is gone");
  });

  it("(3) the picker's saved line is the choice itself, and the Auto line never contradicts it", () => {
    const list = unreadOn13;
    // B: slot 3 reads another workspace now; the line still says what was chosen.
    expect(savedLine(SLACK, { account: "slot-3", identity: "Team workspace" }, withSlack(list, "slot-3", "connected", "Other workspace"))).toBe(
      "For Slack, you chose Team workspace (slot 3).",
    );
    // C: a workspace alone; no account was chosen.
    expect(savedLine(SLACK, { identity: "Team workspace" }, list)).toBe("For Slack, you chose Team workspace.");
    expect(savedLine(SLACK, { account: "slot-2" }, list)).toBe("For Slack, you chose slot 2.");
    expect(savedLine(SLACK, { account: "slot-9", identity: "Team workspace" }, list)).toBe("For Slack, you chose Team workspace.");
    expect(savedLine(SLACK, { account: "slot-9" }, list)).toBe("For Slack, you chose an account rlx no longer has.");
    expect(savedLine(SLACK, { account: "slot-2" }, null)).toBe("For Slack, you chose an account.");

    // A1: the chosen account, unread, runs it.
    expect(autoLine(route(list, [SLACK], AUTO_ACCOUNT, team, NOW), [SLACK], team)).toBe("uses slot 3, as you chose");
    // E7's Slack digest: slot 2 was chosen, and slot 1 is read as the chosen workspace, so slot 1 runs it.
    const e7 = withSlack(withSlack(measured, "slot-2", "connected"), "slot-1", "connected", "Team workspace");
    const chosen2: ConnectorPreferences = { [SLACK]: { account: "slot-2", identity: "Team workspace" } };
    expect(autoLine(route(e7, [SLACK], AUTO_ACCOUNT, chosen2, NOW), [SLACK], chosen2)).toBe("uses slot 1, where Slack (Team workspace) is connected");
    expect(savedLine(SLACK, chosen2[SLACK] as ConnectorPreferences[string], e7)).toBe("For Slack, you chose Team workspace (slot 2).");
    // A workspace chosen alone, found on slot 1.
    const onlyTeam: ConnectorPreferences = { [SLACK]: { identity: "Team workspace" } };
    expect(autoLine(route(e7, [SLACK], AUTO_ACCOUNT, onlyTeam, NOW), [SLACK], onlyTeam)).toBe("uses slot 1, where Slack (Team workspace) is connected");
    // B waits, and says for what: the same workspace the saved line names.
    expect(autoLine(route(withSlack(list, "slot-3", "connected", "Other workspace"), [SLACK], AUTO_ACCOUNT, team, NOW), [SLACK], team)).toBe(
      "waits for Slack (Team workspace)",
    );
    expect(autoLine(route(list, [SLACK], AUTO_ACCOUNT, none, NOW), [SLACK], none)).toBe("uses slot 3");
  });
});

describe("what fixes a hold keys its cause", () => {
  const limited = mockAccounts("limited", NOW, FIVE_PM);
  const slot1: AccountChoice = { kind: "pinned", account: "slot-1" };

  it("keeps a pinned surface's Use Auto and an Auto surface's Connect on screen together", () => {
    const plan = planNotices([
      { key: "widget:w-gmail", route: route(limited, [GMAIL], slot1, none, NOW) },
      { key: "widget:w-slack", route: route(limited, [SLACK], AUTO_ACCOUNT, none, NOW) },
      { key: "agent:start-of-day", route: route(limited, [GOOGLE_CALENDAR, GOOGLE_DRIVE, GMAIL, SLACK], slot1, none, NOW) },
    ]);
    expect([...plan.values()]).toEqual(["full", "full", "quiet"]);
    expect(causeOf(route(limited, [GMAIL], slot1, none, NOW))).toBe("limited:slot-1:pinned");
    expect(causeOf(route(limited, [SLACK], AUTO_ACCOUNT, none, NOW))).toBe(`limited:slot-1:${SLACK}@`);
  });
});

describe("one line per account, only what differs", () => {
  const sod = [GOOGLE_CALENDAR, GOOGLE_DRIVE, GMAIL, SLACK];
  const line = (accounts: ClaudeAccount[], id: string, connectors: string[]) => accountSummary(account(accounts, id), connectors, ambiguous(accounts, connectors)).join(" · ");

  it("says all ✓, just the problems, or none of these", () => {
    expect(line(measured, "slot-1", sod)).toBe("all 4 ✓");
    expect(line(measured, "slot-2", sod)).toBe("Slack needs sign-in");
    expect(line(measured, "slot-4", sod)).toBe("none of these");
    expect(line(measured, "slot-3", [GOOGLE_CALENDAR, GOOGLE_DRIVE])).toBe("both ✓");
    expect(line(measured, "slot-2", [SLACK, LINEAR, MONDAY, GMAIL])).toBe("Slack needs sign-in · 2 more");
    // One connector keeps its own status: the contract's "slot 2 · Slack needs sign-in", "slot 4 · no Slack".
    expect(line(measured, "slot-4", [SLACK])).toBe("no Slack");
  });

  it("names the workspace where two are connected", () => {
    const two = mockAccounts("two-workspaces", NOW, FIVE_PM);
    expect(line(two, "slot-1", sod)).toBe("all 4 ✓ · Slack (Team workspace)");
    expect(line(two, "slot-3", sod)).toBe("all 4 ✓ · Slack (Other workspace)");
  });
});
