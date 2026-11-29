import type { ReactNode } from "react";
import { blockingNames, causeOf, chosenLabel, listOf, quietLine, untilLabel, type ConnectFix, type NoticeVariant, type Route } from "../core/accounts.ts";
import { connectorLabel, type ConnectorId } from "../core/connectors.ts";
import { useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";
import type { MenuItem } from "../ui/MoreMenu.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";

const names = (ids: ConnectorId[]) => listOf(ids.map(connectorLabel));
const fixLabel = (fix: ConnectFix) => `Connect ${connectorLabel(fix.connector)} on ${fix.account.name}`;

/**
 * Why a widget's or an agent's runs wait, and how to stop waiting: in place of the widget's data,
 * or under the agent. Nothing ever moves to another account silently (brief §3): the owner
 * connects one, waits, or picks one. One primary action; the rest in the ⋯ menu.
 *
 * One cause, one notice per screen: where the screen already shows this cause's full notice,
 * `variant: "quiet"` shows one muted line with no actions (./noticeScope.tsx).
 */
export function AccountNotice({ r, subject, onUseAuto, variant = "full" }: { r: Route; subject: string; onUseAuto?: () => void; variant?: NoticeVariant }) {
  const { core, state } = useApp();
  const now = useNow(60_000);
  if (r.kind === "unknown" || r.kind === "ready") return null;
  if (variant === "quiet") {
    return (
      <p className="muted account-hold" role="status" data-testid="account-hold" data-cause={causeOf(r) ?? undefined}>
        {quietLine(r, now)}
      </p>
    );
  }
  const connecting = state.accounts.connecting;
  const busy = connecting !== null;
  const connect = (fix: ConnectFix) => void core.connectConnector(fix.account.id, fix.connector);
  const fixItems = (fixes: ConnectFix[]): MenuItem[] => fixes.map((fix) => ({ label: fixLabel(fix), disabled: busy, onSelect: () => connect(fix) }));
  const connectButton = (fix: ConnectFix | undefined) =>
    fix ? (
      <button type="button" className="button button--sm button--primary" disabled={busy} onClick={() => connect(fix)}>
        {connecting?.account === fix.account.id && connecting.connector === fix.connector ? "Signing in…" : fixLabel(fix)}
      </button>
    ) : null;
  const useAuto = onUseAuto ? (
    <button type="button" className="button button--sm" onClick={onUseAuto}>
      Use Auto
    </button>
  ) : null;

  let text: string;
  let actions: ReactNode = null;
  // Other sign-ins sit in the ⋯ menu, beside the text, so the actions never wrap onto a third line.
  let more: MenuItem[] = [];
  switch (r.kind) {
    case "none":
      text = r.missing.length ? `No account has ${names(r.missing)} connected.` : "No one account has all of its connectors connected.";
      actions = connectButton(r.fixes[0]);
      more = fixItems(r.fixes.slice(1));
      break;
    case "limited": {
      const until = untilLabel(r.until, now);
      if (state.accounts.waitingFor.includes(r.account.id)) {
        text = `Waiting for ${r.account.name} · back at ${until}.`;
        more = fixItems(r.fixes);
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
        ? `${blockingNames(r)} is only connected on ${r.only ? r.account.name : "limited accounts"}, limited until ${until}. Connect ${blockingNames(r)} on another account to avoid waiting.`
        : `${r.account.name} is the only account with all of its connectors connected, and it's limited until ${until}.`;
      actions = (
        <>
          {wait}
          {connectButton(r.fixes[0])}
        </>
      );
      more = fixItems(r.fixes.slice(1));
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
    case "preference-missing": {
      // The owner's saved choice: wait for it, sign it in again, or choose again. Never the other workspace.
      const fix = r.fixes[0];
      text =
        fix && r.account
          ? `${connectorLabel(fix.connector)} needs sign-in on ${r.account.name}, the account you chose for ${chosenLabel(r)}.`
          : `${chosenLabel(r)}, which you chose for ${subject}, isn't connected on any account.`;
      const askAgain = (
        <button type="button" className="button button--sm" onClick={() => void core.forgetPreference(r.connector)}>
          Ask again
        </button>
      );
      actions = fix ? connectButton(fix) : askAgain;
      more = fix ? [{ label: "Ask again", onSelect: () => void core.forgetPreference(r.connector) }] : [];
      break;
    }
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
    <div className="account-notice" role="status" data-testid="account-notice" data-cause={causeOf(r) ?? undefined}>
      <div className="account-notice__head">
        <p>{text}</p>
        {more.length ? <MoreMenu label={`More ways to run ${subject}`} items={more} /> : null}
      </div>
      {actions ? <div className="button-row">{actions}</div> : null}
      {r.kind === "ask" ? <p className="muted">Auto asks once and remembers your answer.</p> : null}
    </div>
  );
}
