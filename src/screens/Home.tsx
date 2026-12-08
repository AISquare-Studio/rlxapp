import { useState } from "react";
import { catalogEntry } from "../core/dashboards/catalog.ts";
import { asInstance, copyName, pendingFor, pendingSubject, widgetTitle } from "../core/dashboards/select.ts";
import type { ApplyResult, DashboardOp, DashboardsView, Pending, StoredWidget } from "../core/dashboards/types.ts";
import { useFleetCrumb } from "../fleet/model.ts";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { Icon, type IconName } from "../ui/Icon.tsx";
import { MoreMenu } from "../ui/MoreMenu.tsx";
import { AskWidgetFlow } from "../widgets/AskWidgetFlow.tsx";
import { CatalogDialog } from "../widgets/CatalogDialog.tsx";
import { DeclarativeWidget } from "../widgets/declarative/DeclarativeWidget.tsx";
import { AlarmWidget, ClockWidget, PomodoroWidget, StopwatchWidget, TimerWidget } from "../widgets/TimeWidgets.tsx";
import { WidgetCard } from "../widgets/WidgetCard.tsx";
import { CloneDialog, ConfirmDialog, NameDialog } from "./dashboardDialogs.tsx";
import { useActorName } from "./useActorName.ts";

/**
 * A dashboard ("home" in code): its widgets in a grid, from the dashboards store. Add widget opens
 * the built-in catalog; a tile moves by drag or by its Move buttons, takes a size, and leaves
 * this dashboard (the widget stays in the store). The ⋯ menu renames, clones and deletes the
 * dashboard. A request from an agent to delete this dashboard, or a widget on it, waits here for
 * Delete or Keep. Only this screen's widgets repaint, and only while it shows.
 */
export function Home() {
  const { state, screen, core, toast, navigate, demo } = useApp();
  const view = state.dashboards;
  const crumbs = useFleetCrumb();
  const [dialog, setDialog] = useState<null | "add" | "ask" | "rename" | "clone" | "delete">(null);
  const wanted = screen.name === "home" ? screen.dashboardId : undefined;
  const dashboard = view ? (view.dashboards.find((d) => d.id === wanted) ?? view.dashboards[0]) : undefined;

  if (!view) return <div className="home" />;
  if (!dashboard) return <NoDashboards view={view} />;

  const run = (op: DashboardOp): Promise<ApplyResult> => core.applyDashboards(op);
  const quietly = (op: DashboardOp) => void run(op).catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "warning"));
  const widgets = new Map(view.widgets.map((w) => [w.id, w]));
  const requests = pendingFor(view, dashboard);

  return (
    <div className="home">
      <CenterNav
        crumbs={crumbs}
        title={dashboard.name}
        actions={
          <>
            <button type="button" className="button" onClick={() => setDialog("add")}>
              <Icon name="plus" size={16} /> Add widget
            </button>
            <MoreMenu
              label={`${dashboard.name} actions`}
              items={[
                { label: "Rename…", onSelect: () => setDialog("rename") },
                { label: "Clone…", onSelect: () => setDialog("clone") },
                { label: "Delete…", onSelect: () => setDialog("delete") },
              ]}
            />
          </>
        }
      />

      <StoreNotice view={view} onAck={() => quietly({ op: "ack_notice" })} />
      {requests.length ? <PendingList view={view} requests={requests} /> : null}

      {dashboard.placements.length === 0 ? (
        <p className="muted dash-empty">Nothing here yet. Add a widget to start.</p>
      ) : (
        <div className="dash-grid-host">
          <div className="dash-grid" data-testid="dash-grid">
            {dashboard.placements.map((placement, index) => {
              const widget = widgets.get(placement.widget_id);
              if (!widget) return null;
              const title = widgetTitle(widget);
              const at = { dashboard_id: dashboard.id, widget_id: widget.id };
              return (
                <WidgetCard
                  key={widget.id}
                  id={widget.id}
                  title={title}
                  index={index}
                  count={dashboard.placements.length}
                  size={placement.size}
                  icon={widget.kind === "declarative" ? (widget.spec as { icon?: IconName }).icon : undefined}
                  onMove={(to) => quietly({ op: "move_widget", ...at, to })}
                  onResize={(size) => quietly({ op: "resize_widget", ...at, size })}
                  onRemove={() => quietly({ op: "unplace_widget", ...at })}
                  onDropWidget={(dragged) => quietly({ op: "move_widget", dashboard_id: dashboard.id, widget_id: dragged, to: index })}
                >
                  <TileBody widget={widget} problem={view.problems[widget.id]} />
                </WidgetCard>
              );
            })}
          </div>
        </div>
      )}

      {dialog === "add" ? <CatalogDialog dashboardId={dashboard.id} onClose={() => setDialog(null)} onAsk={demo ? () => setDialog("ask") : undefined} /> : null}
      {dialog === "ask" ? (
        <AskWidgetFlow
          dashboardId={dashboard.id}
          dashboardName={dashboard.name}
          onClose={() => setDialog(null)}
          onAdded={(title) => {
            setDialog(null);
            toast(`Added “${title}”`, "success");
          }}
        />
      ) : null}
      {dialog === "rename" ? <NameDialog title="Rename dashboard" action="Rename" initial={dashboard.name} onSave={(name) => run({ op: "rename_dashboard", id: dashboard.id, name })} onClose={() => setDialog(null)} /> : null}
      {dialog === "clone" ? (
        <CloneDialog
          from={dashboard.name}
          initial={copyName(view, dashboard.name)}
          onClone={(name, duplicate) => run({ op: "clone_dashboard", id: dashboard.id, name, duplicate_widgets: duplicate })}
          onClose={(result) => {
            setDialog(null);
            if (result?.id) navigate({ name: "home", dashboardId: result.id });
          }}
        />
      ) : null}
      {dialog === "delete" ? (
        <ConfirmDialog
          title={`Delete ${dashboard.name}?`}
          confirm="Delete dashboard"
          onConfirm={() => run({ op: "delete_dashboard", id: dashboard.id })}
          onClose={(done) => {
            setDialog(null);
            if (done) navigate({ name: "home" });
          }}
        >
          <p>Its widgets stay: any that no other dashboard shows wait under Newly created › Unplaced.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/** A tile's content: a built-in by its type, or a declarative widget drawn from its spec. */
function TileBody({ widget, problem }: { widget: StoredWidget; problem?: string }) {
  const nameOf = useActorName();
  if (widget.kind === "declarative") return <DeclarativeWidget widget={asInstance(widget)} pushed={{ state: widget.state, by: nameOf(widget.created_by) }} />;
  if (problem || !catalogEntry(widget.type)) return <p className="muted empty-quiet">This widget's settings don't pass rlx's checks, so it isn't shown.</p>;
  switch (widget.type) {
    case "clock":
      return <ClockWidget widget={widget} />;
    case "timer":
      return <TimerWidget widget={widget} />;
    case "stopwatch":
      return <StopwatchWidget widget={widget} />;
    case "pomodoro":
      return <PomodoroWidget widget={widget} />;
    case "alarm":
      return <AlarmWidget widget={widget} />;
    default:
      return null;
  }
}

/** No dashboards at all: a quiet line and one way forward. */
function NoDashboards({ view }: { view: DashboardsView }) {
  const { core, navigate } = useApp();
  const [naming, setNaming] = useState(false);
  return (
    <div className="home">
      <CenterNav
        title="Dashboards"
        actions={
          <button type="button" className="button button--primary" onClick={() => setNaming(true)}>
            <Icon name="plus" size={16} /> New dashboard
          </button>
        }
      />
      <StoreNotice view={view} onAck={() => void core.applyDashboards({ op: "ack_notice" })} />
      <p className="muted dash-empty">No dashboards yet.</p>
      {naming ? (
        <NameDialog
          title="New dashboard"
          action="Create"
          initial="Dashboard"
          onSave={(name) => core.applyDashboards({ op: "create_dashboard", name })}
          onClose={(result) => {
            setNaming(false);
            if (result?.id) navigate({ name: "home", dashboardId: result.id });
          }}
        />
      ) : null}
    </div>
  );
}

/** The store's one-time word (its file couldn't be read and was set aside), until dismissed. */
export function StoreNotice({ view, onAck }: { view: DashboardsView; onAck: () => void }) {
  if (!view.notice) return null;
  return (
    <div className="dash-note" role="status">
      <p>{view.notice}</p>
      <button type="button" className="button button--sm" onClick={onAck}>
        OK
      </button>
    </div>
  );
}

/** Agents' requests waiting on you: "<agent> asks to delete <name>", with Delete and Keep. Only Delete here deletes. */
export function PendingList({ view, requests }: { view: DashboardsView; requests: Pending[] }) {
  const { core, toast } = useApp();
  const nameOf = useActorName();
  const resolve = (request: Pending, confirm: boolean) =>
    void core.applyDashboards({ op: "resolve_pending", id: request.id, confirm }).catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "warning"));
  return (
    <ul className="dash-requests" aria-label="Waiting for you">
      {requests.map((request) => (
        <li key={request.id} className="dash-request reveal-host" tabIndex={-1}>
          <p className="dash-request__text">
            <strong>{nameOf(request.requested_by)}</strong> asks to delete <strong>{pendingSubject(view, request)}</strong>
            <span className="reveal muted"> · {new Date(request.requested_at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span>
          </p>
          <div className="button-row dash-request__actions">
            <button type="button" className="button button--sm" onClick={() => resolve(request, false)}>
              Keep
            </button>
            <button type="button" className="button button--sm button--danger" onClick={() => resolve(request, true)}>
              Delete
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
