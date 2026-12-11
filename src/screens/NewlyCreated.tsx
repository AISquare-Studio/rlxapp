import { useState } from "react";
import { newlyCreated, pendingUnplaced, unplaced, widgetTitle } from "../core/dashboards/select.ts";
import type { StoredWidget } from "../core/dashboards/types.ts";
import { useFleetCrumb } from "../fleet/model.ts";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { ago } from "../widgets/time.ts";
import { ConfirmDialog } from "./dashboardDialogs.tsx";
import { PendingList, StoreNotice } from "./Home.tsx";
import { useActorName } from "./useActorName.ts";

/**
 * Newly created: widgets an agent made in the last day that no dashboard shows yet, each with
 * Add to… (a dashboard) and Discard. Older ones, and any widget no dashboard shows any more,
 * wait under Unplaced behind a fold: nothing is lost until you discard it.
 */
export function NewlyCreated() {
  const { state, core, now } = useApp();
  const crumbs = useFleetCrumb();
  const view = state.dashboards;
  if (!view) return <div className="home" />;
  const fresh = newlyCreated(view, now());
  const rest = unplaced(view, now());
  const requests = pendingUnplaced(view);
  return (
    <div className="home">
      <CenterNav crumbs={crumbs} title="Newly created" />
      <StoreNotice view={view} onAck={() => void core.applyDashboards({ op: "ack_notice" })} />
      {requests.length ? <PendingList view={view} requests={requests} /> : null}
      {fresh.length ? (
        <ul className="dash-list" aria-label="Newly created widgets">
          {fresh.map((widget) => (
            <WidgetRow key={widget.id} widget={widget} />
          ))}
        </ul>
      ) : (
        <p className="muted dash-empty">Nothing new. Widgets your agents make wait here until you place them.</p>
      )}
      {rest.length ? (
        <details className="fold dash-unplaced">
          <summary>Unplaced ({rest.length})</summary>
          <ul className="dash-list" aria-label="Unplaced widgets">
            {rest.map((widget) => (
              <WidgetRow key={widget.id} widget={widget} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** One widget no dashboard shows: Add to… is its action; Discard is in its ⋯ menu, behind a confirm. */
function WidgetRow({ widget }: { widget: StoredWidget }) {
  const { state, core, toast, now } = useApp();
  const [discarding, setDiscarding] = useState(false);
  const nameOf = useActorName();
  const title = widgetTitle(widget);
  const dashboards = state.dashboards?.dashboards ?? [];
  const fail = (error: unknown) => toast(error instanceof Error ? error.message : String(error), "warning");
  const place = (dashboardId: string, name: string) =>
    void core
      .applyDashboards({ op: "place_widget", dashboard_id: dashboardId, widget_id: widget.id })
      .then(() => toast(`Added ${title} to ${name}`, "success"))
      .catch(fail);
  return (
    <li className="dash-row reveal-host" data-testid="unplaced-widget">
      <div className="dash-row__text">
        <strong className="dash-row__title">{title}</strong>
        <span className="muted reveal dash-row__meta">
          {widget.kind === "builtin" ? "Built-in" : "Declarative"} · by {nameOf(widget.created_by)} · {ago(now(), Date.parse(widget.created_at))}
        </span>
      </div>
      <div className="dash-row__actions">
        {dashboards.length ? <MoreMenu label={`Add ${title} to`} text="Add to…" items={dashboards.map((d) => ({ label: d.name, onSelect: () => place(d.id, d.name) }))} /> : null}
        <MoreMenu label={`${title} actions`} items={[{ label: "Discard…", onSelect: () => setDiscarding(true) }]} />
      </div>
      {discarding ? (
        <ConfirmDialog title={`Discard ${title}?`} confirm="Discard" onConfirm={() => core.applyDashboards({ op: "discard_widget", id: widget.id })} onClose={() => setDiscarding(false)}>
          <p>rlx removes it from the store. This can't be undone.</p>
        </ConfirmDialog>
      ) : null}
    </li>
  );
}

