/** What the dashboards screens read from the store's view: pure functions, tested on their own. */
import type { WidgetInstance } from "../../state/model.ts";
import { catalogEntry } from "./catalog.ts";
import { NEWLY_CREATED_MS, type Actor, type Dashboard, type DashboardsView, type Pending, type StoredWidget } from "./types.ts";

/** Every widget id some dashboard places. */
export function placedIds(view: DashboardsView): Set<string> {
  return new Set(view.dashboards.flatMap((d) => d.placements.map((p) => p.widget_id)));
}

const isAgent = (actor: Actor): boolean => actor.startsWith("agent:");

/** A project as the fleet lists it: enough to name an agent's project. */
export interface ProjectName {
  id: string;
  codename: string | null;
}

/**
 * Who made a change, as the screens say it: "You" for the user; for an agent, its label. The
 * agents' tools record a fleet agent as "<project.id>.<label>" (its row id names one incarnation
 * only), so the label is the part after the project id, with the project's codename after it
 * when the fleet lists that project: "coder-tools (rlx-app)". Any other label shows as it is.
 */
export function actorName(actor: Actor, projects: readonly ProjectName[] = []): string {
  if (!isAgent(actor)) return "You";
  const label = actor.slice("agent:".length);
  const match = /^(prj_[A-Za-z0-9_-]+)\.(.+)$/.exec(label);
  const [, projectId, agentLabel] = match ?? [];
  if (!projectId || !agentLabel) return label;
  const codename = projects.find((p) => p.id === projectId)?.codename;
  return codename ? `${agentLabel} (${codename})` : agentLabel;
}

/** Widgets an agent made in the last day that no dashboard places, newest first. */
export function newlyCreated(view: DashboardsView, now: number): StoredWidget[] {
  const placed = placedIds(view);
  return view.widgets
    .filter((w) => isAgent(w.created_by) && !placed.has(w.id) && now - Date.parse(w.created_at) <= NEWLY_CREATED_MS)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** Every other widget no dashboard places (older agent widgets, and yours), newest first: never lost. */
export function unplaced(view: DashboardsView, now: number): StoredWidget[] {
  const placed = placedIds(view);
  const fresh = new Set(newlyCreated(view, now).map((w) => w.id));
  return view.widgets.filter((w) => !placed.has(w.id) && !fresh.has(w.id)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** A declarative stored widget as the data jobs and renderers take it (a pushed widget's data comes from the store: see DeclarativeWidget). */
export function asInstance(widget: { id: string; spec: unknown }): WidgetInstance {
  return { id: widget.id, type: "declarative", spec: widget.spec as WidgetInstance["spec"] };
}

/** A widget's title: its catalog title, or its spec's. */
export function widgetTitle(widget: StoredWidget): string {
  if (widget.kind === "builtin") {
    const title = catalogEntry(widget.type)?.title ?? widget.type;
    const label = widget.config.label;
    return typeof label === "string" && label ? `${title}: ${label}` : title;
  }
  const spec = widget.spec as { title?: unknown } | undefined;
  return typeof spec?.title === "string" && spec.title ? spec.title : "Widget";
}

/** The pending requests about this dashboard: deleting it, or deleting a widget it shows. */
export function pendingFor(view: DashboardsView, dashboard: Dashboard): Pending[] {
  const shown = new Set(dashboard.placements.map((p) => p.widget_id));
  return view.pending.filter((p) => (p.action === "delete_dashboard" ? p.target === dashboard.id : shown.has(p.target)));
}

/** Requests to delete a widget no dashboard shows: Newly created shows them. */
export function pendingUnplaced(view: DashboardsView): Pending[] {
  const placed = placedIds(view);
  return view.pending.filter((p) => p.action === "delete_widget" && !placed.has(p.target));
}

/** What a request is about, by name. */
export function pendingSubject(view: DashboardsView, request: Pending): string {
  if (request.action === "delete_dashboard") return view.dashboards.find((d) => d.id === request.target)?.name ?? "a dashboard";
  const widget = view.widgets.find((w) => w.id === request.target);
  return widget ? widgetTitle(widget) : "a widget";
}

/** The first dashboard that shows `widgetId`. */
export function dashboardShowing(view: DashboardsView, widgetId: string): Dashboard | undefined {
  return view.dashboards.find((d) => d.placements.some((p) => p.widget_id === widgetId));
}

/** "Main copy", "Main copy 2", …: a name no dashboard has, within the 60-character limit. */
export function copyName(view: DashboardsView, name: string): string {
  const taken = new Set(view.dashboards.map((d) => d.name.toLowerCase()));
  const base = [...`${name} copy`].slice(0, 60).join("").trim();
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = `${[...`${name} copy`].slice(0, 60 - suffix.length).join("").trim()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** "Dashboard 2", "Dashboard 3", …: the New dashboard dialog's first suggestion. */
export function newName(view: DashboardsView): string {
  const taken = new Set(view.dashboards.map((d) => d.name.toLowerCase()));
  if (!taken.has("dashboard")) return "Dashboard";
  for (let n = 2; ; n += 1) if (!taken.has(`dashboard ${n}`)) return `Dashboard ${n}`;
}
