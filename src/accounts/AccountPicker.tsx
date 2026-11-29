import { Fragment } from "react";
import { accountSummary, ambiguous, autoSummary, clock, connectorOn, connectorStatus, findConnector, isConnected, isLimited } from "../core/accounts.ts";
import { connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { useNow } from "../engine/hooks.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { ago } from "../widgets/time.ts";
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
  const autoLine = auto.kind === "ready" && auto.why === "preference" ? `${autoSummary(auto)}, as you chose` : autoSummary(auto);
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
        const account = list?.find((a) => a.id === preference?.account);
        return (
          <p key={c} className="muted account-picker__saved">
            For {connectorLabel(c)}, Auto uses {account ? `${connectorOn(account, c, true)} on ${account.name}` : "the account you chose"}.{" "}
            <button type="button" className="button button--sm button--quiet" onClick={() => void core.forgetPreference(c)}>
              Ask again
            </button>
          </p>
        );
      })}
      <div className="account-picker__foot">
        <span className="muted" data-testid="accounts-checked">
          {refreshing ? "Checking accounts…" : checked !== null ? `Checked ${ago(now, checked)}` : "Not checked yet"}
        </span>
        <button type="button" className="button button--sm button--quiet" disabled={refreshing} onClick={() => void core.refreshAccounts()}>
          Refresh
        </button>
        {demo ? (
          <MoreMenu
            label="Account demos"
            items={[
              { label: "Slot 1 reaches its limit (demo)", onSelect: () => demo.setAccountScenario("limited") },
              { label: "Slack on a second workspace (demo)", onSelect: () => demo.setAccountScenario("two-workspaces") },
              { label: "Back to the measured accounts (demo)", onSelect: () => demo.setAccountScenario("measured") },
            ]}
          />
        ) : null}
      </div>
    </fieldset>
  );
}
