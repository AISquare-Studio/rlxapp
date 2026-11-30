import { Fragment, useState } from "react";
import { accountSummary, ambiguous, autoLine as autoLineFor, clock, connectorStatus, findConnector, isConnected, isLimited, savedLine } from "../core/accounts.ts";
import { SLACK, connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { externalChangeFor, routingWho } from "../core/routing.ts";
import { useNow } from "../engine/hooks.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { ago } from "../widgets/time.ts";
import { RoutingChangedLine, RoutingHistory, SpacesChangedLine } from "./RoutingChanges.tsx";
import { useRoute } from "./useRoute.ts";

/**
 * "Using account" (task #23): Auto, the default, or a pinned account. Each account's line shows
 * THIS widget's or agent's connectors there ("slot 1 · Slack ✓", "slot 2 · Slack needs sign-in",
 * "slot 4 · no Slack"); a broken one offers "Connect <connector> on <account>". Its label and
 * headroom show on hover and keyboard focus.
 * A pin and Auto's saved answers are host settings, so every device routes the same way.
 */
export function AccountPicker({
  connectors,
  value,
  onChange,
  name,
  legend = true,
}: {
  connectors: ConnectorId[];
  value: AccountChoice;
  onChange: (next: AccountChoice) => void;
  name: string;
  /** false inside a fold whose summary already says "Using account": the group keeps the name. */
  legend?: boolean;
}) {
  const { state, core, demo } = useApp();
  const now = useNow(30_000);
  const { list, refreshing, connecting } = state.accounts;
  const preferences = state.settings.connectorAccounts;
  const auto = useRoute(connectors, AUTO_ACCOUNT);
  const named = list ? ambiguous(list, connectors) : new Set<ConnectorId>();
  const checked = list?.length ? Math.min(...list.map((a) => a.checkedAt)) : null;
  // Auto's saved answers for these connectors: shown while they stand, even when their account
  // needs a sign-in (the run waits for it).
  const saved = connectors.filter((c) => preferences[c]);
  const autoLine = autoLineFor(auto, connectors, preferences);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Who made a saved choice: this person here unless its newest change came from elsewhere (the manager agent, say).
  const chooserOf = (c: ConnectorId) => {
    const change = externalChangeFor(state.routing.changes, c, state.routing.self);
    return change ? routingWho(change.by, state.routing.self) : "you";
  };
  // The other surfaces that write routing preferences, for the preview: the manager agent first.
  const slackAccounts = list?.filter((a) => findConnector(a, SLACK)) ?? [];
  // Another account than the one Slack is on now (its saved choice, or the first that has it).
  const otherSlack = slackAccounts.find((a) => a.id !== (preferences[SLACK]?.account ?? slackAccounts[0]?.id));
  return (
    <fieldset className="account-picker" data-testid="account-picker" aria-label={legend ? undefined : "Using account"}>
      {legend ? <legend>Using account</legend> : null}
      <label className={`account-option${value.kind === "auto" ? " is-active" : ""}`}>
        <input type="radio" name={name} checked={value.kind === "auto"} onChange={() => onChange(AUTO_ACCOUNT)} />
        <span>
          Auto <span className="muted">· {autoLine}</span>
        </span>
      </label>
      {list?.map((account) => {
        const pinned = value.kind === "pinned" && value.account === account.id;
        // An account that doesn't list one of them can't run it: pinning it would only wait.
        const lacks = connectors.some((c) => !findConnector(account, c));
        // One line, only what differs; every connector's status shows on hover and focus.
        const segments = [account.name, ...accountSummary(account, connectors, named)];
        const full = connectors.length > 1 ? connectors.map((c) => connectorStatus(account, c, named.has(c))).join(" · ") : "";
        const detailId = `${name}-${account.id}-detail`;
        const fix = connectors.find((c) => findConnector(account, c) && !isConnected(account, c));
        const signingIn = connecting?.account === account.id && connecting.connector === fix;
        const detail = isLimited(account, now) ? `limited until ${clock(account.limitedUntil ?? now)}` : `${Math.round(account.headroom * 100)}% of its week left`;
        return (
          <div key={account.id} className={`account-option reveal-host${pinned ? " is-active" : ""}`}>
            <div className="account-option__line">
              <label>
                <input
                  type="radio"
                  name={name}
                  checked={pinned}
                  disabled={lacks && !pinned}
                  aria-describedby={detailId}
                  onChange={() => onChange({ kind: "pinned", account: account.id })}
                />
                <span>
                  {segments.map((segment, i) => (
                    <Fragment key={i}>
                      {i > 0 ? " · " : null}
                      {/* "needs sign-in" never breaks at its hyphen. */}
                      <span className="account-option__segment">{segment}</span>
                    </Fragment>
                  ))}
                </span>
              </label>
              {fix ? (
                <button
                  type="button"
                  className="account-option__connect"
                  disabled={connecting !== null}
                  aria-label={`Connect ${connectorLabel(fix)} on ${account.name}`}
                  onClick={() => void core.connectConnector(account.id, fix)}
                >
                  {signingIn ? "Signing in…" : "Connect"}
                </button>
              ) : null}
            </div>
            <div className="reveal-block muted account-option__more" id={detailId}>
              <p>
                {account.label} · {detail}
              </p>
              {full ? <p>{full}</p> : null}
            </div>
          </div>
        );
      })}
      {saved.map((c) => {
        const preference = preferences[c];
        if (!preference) return null;
        return (
          <p key={c} className="muted account-picker__saved">
            {savedLine(c, preference, list, chooserOf(c))}{" "}
            <button type="button" className="button button--sm button--quiet" onClick={() => void core.forgetPreference(c)}>
              Ask again
            </button>
          </p>
        );
      })}
      {/* A choice changed elsewhere (the manager agent, the terminal, another device): who, when, Undo. */}
      {connectors.map((c) => (
        <RoutingChangedLine key={c} connector={c} />
      ))}
      {/* A space's account changed elsewhere: the same one quiet line, with Undo. */}
      <SpacesChangedLine />
      <div className="account-picker__foot">
        <span className="muted" data-testid="accounts-checked">
          {refreshing ? "Checking accounts…" : checked !== null ? `Checked ${ago(now, checked)}` : "Not checked yet"}
        </span>
        <button type="button" className="button button--sm button--quiet" disabled={refreshing} onClick={() => void core.refreshAccounts()}>
          Refresh
        </button>
        <MoreMenu
          label="More for Using account"
          items={[
            { label: "Routing history", onSelect: () => setHistoryOpen(true) },
            ...(demo
              ? [
                  { label: "Slot 1 reaches its limit (demo)", onSelect: () => demo.setAccountScenario("limited") },
                  { label: "Slack on a second workspace (demo)", onSelect: () => demo.setAccountScenario("two-workspaces") },
                  { label: "Back to the measured accounts (demo)", onSelect: () => demo.setAccountScenario("measured") },
                  // Routing written elsewhere: the manager agent (`rlx accounts prefer`), the terminal, another device.
                  ...(otherSlack ? [{ label: "The manager agent changes Slack's account (demo)", onSelect: () => void demo.changeRoutingElsewhere("manager", SLACK, otherSlack.id) }] : []),
                  { label: "The terminal forgets Slack's choice (demo)", onSelect: () => void demo.changeRoutingElsewhere("terminal", SLACK, null) },
                  ...(otherSlack ? [{ label: "Desk PC changes Slack's account (demo)", onSelect: () => void demo.changeRoutingElsewhere("device", SLACK, otherSlack.id) }] : []),
                  { label: "The manager agent sets space acme's account (demo)", onSelect: () => void demo.changeSpaceElsewhere("manager", "acme", list?.[0]?.id ?? null) },
                ]
              : []),
          ]}
        />
        {historyOpen ? <RoutingHistory onClose={() => setHistoryOpen(false)} /> : null}
      </div>
    </fieldset>
  );
}
