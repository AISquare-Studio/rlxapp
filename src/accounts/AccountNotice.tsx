import type { ReactNode } from "react";
import { clock, listOf, type ConnectFix, type Route } from "../core/accounts.ts";
import { connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { useApp } from "../state/context.ts";
import type { MenuItem } from "../ui/MoreMenu.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";

const names = (ids: ConnectorId[]) => listOf(ids.map(connectorLabel));
const fixLabel = (fix: ConnectFix) => `Connect ${connectorLabel(fix.connector)} on ${fix.account.name}`;

/**
 * Why a widget's or an agent's runs wait, and how to stop waiting: in place of the widget's data,
 * or under the agent. Nothing ever moves to another account silently (brief §3): the owner
 * connects one, waits, or picks one. One primary action; the rest in the ⋯ menu.
 */
export function AccountNotice({ r, subject, onUseAuto }: { r: Route; subject: string; onUseAuto?: () => void }) {
  const { core, state } = useApp();
  const connecting = state.accounts.connecting;
  const busy = connecting !== null;
  const connect = (fix: ConnectFix) => void core.connectConnector(fix.account.id, fix.connector);
  const fixItems = (fixes: ConnectFix[]): MenuItem[] => fixes.map((fix) => ({ label: fixLabel(fix), disabled: busy, onSelect: () => connect(fix) }));
  const connectButton = (fix: ConnectFix | undefined, primary = true) =>
    fix ? (
      <button type="button" className={`button button--sm${primary ? " button--primary" : ""}`} disabled={busy} onClick={() => connect(fix)}>
        {connecting?.account === fix.account.id && connecting.connector === fix.connector ? "Signing in…" : fixLabel(fix)}
      </button>
    ) : null;
  const useAuto = onUseAuto ? (
    <button type="button" className="button button--sm" onClick={onUseAuto}>
      Use Auto
    </button>
  ) : null;
  const more = (items: MenuItem[]) => (items.length ? <MoreMenu label={`More ways to run ${subject}`} items={items} /> : null);

  let text: string;
  let actions: ReactNode = null;
  switch (r.kind) {
    case "unknown":
    case "ready":
      return null;
    case "none":
      text = r.missing.length ? `No account has ${names(r.missing)} connected.` : "No one account has all of its connectors connected.";
      actions = (
        <>
          {connectButton(r.fixes[0])}
          {more(fixItems(r.fixes.slice(1)))}
        </>
      );
      break;
    case "limited": {
      const until = clock(r.until);
      const waiting = state.accounts.waitingFor.includes(r.account.id);
      if (waiting) {
        text = `Waiting for ${r.account.name} · back at ${until}.`;
        actions = more(fixItems(r.fixes));
        break;
      }
      const wait = (
        <button type="button" className="button button--sm" onClick={() => void core.waitFor(r.account.id)}>
          Wait
        </button>
      );
      if (r.pinned) {
        text = `${r.account.name} is limited until ${until}.`;
        actions = (
          <>
            {wait}
            {useAuto}
          </>
        );
        break;
      }
      text = r.blocking.length
        ? `${names(r.blocking)} is only connected on ${r.only ? r.account.name : "limited accounts"}, limited until ${until}. Connect ${names(r.blocking)} on another account to avoid waiting.`
        : `${r.account.name} is the only account with all of its connectors connected, and it's limited until ${until}.`;
      actions = (
        <>
          {wait}
          {connectButton(r.fixes[0])}
          {more(fixItems(r.fixes.slice(1)))}
        </>
      );
      break;
    }
    case "ask":
      text = `${connectorLabel(r.connector)} is connected on ${r.options.length === 2 ? "two" : r.options.length} workspaces. Which should Auto use for ${subject}?`;
      actions = r.options.map((o) => (
        <button key={o.account.id} type="button" className="button button--sm" onClick={() => void core.preferAccount(r.connector, o.account.id)}>
          {o.identity} ({o.account.name})
        </button>
      ));
      break;
    case "pinned-missing":
      if (!r.account) {
        text = "The account it's pinned to is gone.";
        actions = useAuto;
        break;
      }
      text = r.fixes.length ? `${names(r.missing)} needs sign-in on ${r.account.name}.` : `${r.account.name} has no ${names(r.missing)}.`;
      actions = (
        <>
          {connectButton(r.fixes[0])}
          {useAuto}
        </>
      );
      break;
  }
  return (
    <div className="account-notice" role="status" data-testid="account-notice">
      <p>{text}</p>
      {actions ? <div className="button-row">{actions}</div> : null}
      {r.kind === "ask" ? <p className="muted">Auto asks once and remembers your answer.</p> : null}
    </div>
  );
}
