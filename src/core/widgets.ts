/**
 * Widgets' data jobs (architecture §5.1): what one refresh of a widget runs. Each refresh is one
 * engine run whose finished output is the widget's data. The core runs these; screens only
 * watch a widget and read its data. The deprecated widgets' jobs (the Slack and Gmail digests,
 * the generic connector widget) are in deprecated/src/core/widgets.ts.
 */
import type { WidgetInstance } from "../state/model.ts";
import { AUTO_ACCOUNT, type AccountChoice, type Mount, type PinnedCall, type RunKind } from "../engine/types.ts";
import { connectorLabel, type ConnectorId } from "./connectors.ts";
import { validateSpec, type WidgetSpec } from "./widgetSpec.ts";

export interface DataJob {
  kind: RunKind;
  prompt: string;
  mount: Mount;
  /** Minutes between refreshes; none refreshes only on demand. */
  everyMin?: number;
  account: AccountChoice;
  /** A declarative widget's connector read: one pinned call, no model turn (§8.2, ask H). */
  call?: PinnedCall;
  /**
   * A spec that shows an agent's output (`source.kind: "agent"`). rlx.app has no agents of its
   * own now, so the core's gate refuses such a spec and never runs this job (./fake/FakeCore.ts).
   */
  fromAgent?: string;
}

/** The connectors a data job's runs mount: what Auto routes on. */
export function jobConnectors(job: DataJob | null): ConnectorId[] {
  return job?.mount.kind === "connectors" ? job.mount.connectors : [];
}

/**
 * A widget's data job, or null for widgets with no data (clock, timer, pomodoro, ask, or no valid
 * spec) and for pushed widgets, whose data is what their creator pushed (it comes with the store).
 */
export function dataJob(widget: WidgetInstance): DataJob | null {
  if (widget.type !== "declarative") return null;
  // A declarative widget's data is its spec's: only a spec that passes the validator ever runs
  // (stored data could have been changed); the core checks its tool too.
  const checked = validateSpec(widget.spec);
  return checked.ok ? specJob(checked.spec, widget.account) : null;
}

/** A spec's data job: its pinned read, or its agent's latest output, on the spec's interval; none for a pushed spec. */
export function specJob(spec: WidgetSpec, account?: AccountChoice): DataJob | null {
  if (spec.source.kind === "pushed") return null;
  // The widget's own account wins over the account its spec names.
  const common = { kind: "widget_refresh" as const, everyMin: spec.refresh?.everyMin, account: account ?? spec.account ?? AUTO_ACCOUNT };
  if (spec.source.kind === "agent") return { ...common, prompt: `${spec.title}: the latest output of ${spec.source.agentId}`, mount: { kind: "no_tools" }, fromAgent: spec.source.agentId };
  const { connector, tool, input } = spec.source;
  return {
    ...common,
    prompt: `${spec.title}: one pinned read of ${connectorLabel(connector)}`,
    mount: { kind: "connectors", connectors: [connector] },
    call: { tool, input },
  };
}
