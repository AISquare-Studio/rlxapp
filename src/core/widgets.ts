/**
 * Widgets' data jobs (architecture §5.1): what one refresh of a widget runs. Each refresh is one
 * engine run whose finished output is the widget's data. The core runs these; screens only
 * watch a widget and read its data.
 */
import type { Agent } from "../state/agents.ts";
import type { Settings, WidgetInstance } from "../state/model.ts";
import { AUTO_ACCOUNT, type AccountChoice, type Mount, type PinnedCall, type RunKind } from "../engine/types.ts";
import { genericManifest } from "../widgets/manifest.ts";
import { GMAIL, LINEAR, SLACK, connectorLabel, type ConnectorId } from "./connectors.ts";
import { validateSpec, type WidgetSpec } from "./widgetSpec.ts";

export interface DataJob {
  kind: RunKind;
  prompt: string;
  mount: Mount;
  /** Minutes between refreshes; none refreshes only on demand. */
  everyMin?: number;
  /** The agent whose silent run this is: its outcome is recorded on that agent. */
  agentId?: string;
  account: AccountChoice;
  /** A declarative widget's connector read: one pinned call, no model turn (§8.2, ask H). */
  call?: PinnedCall;
  /** A declarative widget that shows an agent's output: read that agent's latest run, run nothing. */
  fromAgent?: string;
}

/** The connectors a data job's runs mount: what Auto routes on. */
export function jobConnectors(job: DataJob | null): ConnectorId[] {
  return job?.mount.kind === "connectors" ? job.mount.connectors : [];
}

/** Whether a widget runs anything, so it uses an account: data jobs, and the Ask widget's authoring run. */
export function usesAccount(widget: WidgetInstance): boolean {
  // An agent-output widget shows that agent's latest run: it runs nothing itself.
  if (widget.spec?.source?.kind === "agent") return false;
  return widget.type !== "clock" && widget.type !== "timer" && widget.type !== "pomodoro";
}

/** The connector a widget reads, if it reads one. */
export function widgetConnector(widget: WidgetInstance): ConnectorId | undefined {
  if (widget.type === "slack") return SLACK;
  if (widget.type === "gmail") return GMAIL;
  if (widget.type === "generic") return widget.connector ?? LINEAR;
  if (widget.spec?.source.kind === "connector") return widget.spec.source.connector;
  return undefined;
}

/**
 * The agent a widget belongs to: its own link, else the agent that outputs to a widget from the
 * same connector. A declarative widget is its own data job, never another agent's silent run.
 */
export function linkedAgent(widget: WidgetInstance, agents: Agent[]): string | undefined {
  if (widget.agentId) return widget.agentId;
  if (widget.spec) return undefined;
  const connector = widgetConnector(widget);
  if (!connector) return undefined;
  return agents.find((a) => a.outputs.includes("widget") && a.connectors.includes(connector))?.id;
}

/** A widget's data job, or null for widgets with no data (clock, timer, pomodoro, ask, or no valid spec). */
export function dataJob(widget: WidgetInstance, settings: Pick<Settings, "ownerName" | "slackIntervalMin">): DataJob | null {
  const common = { kind: "widget_refresh" as const, agentId: widget.agentId, account: widget.account ?? AUTO_ACCOUNT };
  switch (widget.type) {
    case "slack":
      return {
        ...common,
        prompt: `Slack: what needs ${settings.ownerName}, across DMs, mentions, threads and channels`,
        mount: { kind: "connectors", connectors: [SLACK] },
        everyMin: settings.slackIntervalMin,
      };
    case "gmail":
      return {
        ...common,
        prompt: "Gmail: needs a reply, important unread, key senders, a daily digest and today's meetings",
        mount: { kind: "connectors", connectors: [GMAIL] },
        everyMin: 15,
      };
    case "generic": {
      const manifest = genericManifest(widget.connector ?? LINEAR);
      return { ...common, prompt: manifest.data.prompt, mount: { kind: "connectors", connectors: [manifest.data.connector] }, everyMin: manifest.data.every.minutes };
    }
    case "declarative":
    case "agent": {
      // A declarative or Custom HTML widget's data is its spec's: only a spec that passes the
      // validator ever runs (stored data could have been changed); the core checks its tool too.
      // A Custom HTML widget with no spec has no data job.
      const checked = validateSpec(widget.spec);
      return checked.ok ? specJob(checked.spec, widget.account) : null;
    }
    default:
      return null;
  }
}

/** A spec's data job: its pinned read, or its agent's latest output, on the spec's interval. */
export function specJob(spec: WidgetSpec, account?: AccountChoice): DataJob {
  // The widget's "Using account" (the owner's choice) wins over the account its spec names.
  const common = { kind: "widget_refresh" as const, everyMin: spec.refresh.everyMin, account: account ?? spec.account ?? AUTO_ACCOUNT };
  if (spec.source.kind === "agent") return { ...common, prompt: `${spec.title}: the latest output of ${spec.source.agentId}`, mount: { kind: "no_tools" }, fromAgent: spec.source.agentId };
  const { connector, tool, input } = spec.source;
  return {
    ...common,
    prompt: `${spec.title}: one pinned read of ${connectorLabel(connector)}`,
    mount: { kind: "connectors", connectors: [connector] },
    call: { tool, input },
  };
}

/** What a refresh cost, from a Feed's `reviewed` count: the outcome recorded on its agent. */
export function refreshOutcome(output: unknown): { outcome: string; modelTurn: boolean } | null {
  const reviewed = (output as { reviewed?: unknown } | null)?.reviewed;
  if (typeof reviewed !== "number") return null;
  return reviewed > 0 ? { outcome: `Claude reviewed ${reviewed} new`, modelTurn: true } : { outcome: "Fetched, nothing new, no Claude usage", modelTurn: false };
}
