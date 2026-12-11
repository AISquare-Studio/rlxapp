import type { ReactNode } from "react";
import { canRun } from "../core/accounts.ts";
import { dataJob, jobConnectors, usesAccount } from "../core/widgets.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
import { useApp } from "../state/context.ts";
import type { WidgetInstance } from "../state/model.ts";
import { AccountNotice } from "./AccountNotice.tsx";
import { AccountPicker } from "./AccountPicker.tsx";
import { useNoticeVariant } from "./noticePlan.ts";
import { useRoute } from "./useRoute.ts";

/**
 * A widget's account: its "Using account" picker in its settings, and, while its refreshes can't
 * run (the core holds them), why, in place of its data.
 */
export function WidgetAccount({ widget, title, settingsOpen, children }: { widget: WidgetInstance; title: string; settingsOpen: boolean; children: ReactNode }) {
  const { core, state } = useApp();
  const job = dataJob(widget, state.settings);
  const connectors = jobConnectors(job);
  const choice = widget.account ?? AUTO_ACCOUNT;
  const r = useRoute(connectors, choice);
  const variant = useNoticeVariant(`widget:${widget.id}`);
  const choose = (next: AccountChoice) => void core.setWidgetAccount(widget.id, next);
  return (
    <>
      {settingsOpen && usesAccount(widget) ? <AccountPicker connectors={connectors} value={choice} onChange={choose} name={`account-${widget.id}`} /> : null}
      {job && !job.fromAgent && !canRun(r) ? <AccountNotice r={r} subject={title} variant={variant} onUseAuto={choice.kind === "pinned" ? () => choose(AUTO_ACCOUNT) : undefined} /> : children}
    </>
  );
}
