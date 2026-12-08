/**
 * "Ask an agent to make a widget": the agent describes a widget (a spec), the core validates it
 * and dry-runs one refresh, and the owner sees a calm preview, then Add, Edit or Discard. Edit
 * has the simple fields (title, layout, how often, source, quiet or notify), and the spec's JSON
 * behind a fold. (The general-user flow's "Using account" notice and Custom HTML offer are in
 * deprecated/src/widgets/AskWidgetFlow.tsx.)
 */
import { useEffect, useMemo, useState } from "react";
import { connectorLabel } from "../core/connectors.ts";
import type { WidgetSource } from "../core/types.ts";
import {
  LAYOUT_KINDS,
  LAYOUT_LABELS,
  REFRESH_CHOICES,
  WidgetSpecError,
  parseSpec,
  validateSpec,
  type LayoutKind,
  type SpecError,
  type WidgetSpec,
} from "../core/widgetSpec.ts";
import { useApp } from "../state/context.ts";
import { Icon } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";
import { DeclarativeBody } from "./declarative/DeclarativeWidget.tsx";
import { inferLayout } from "./declarative/infer.ts";

function everyLabel(min: number): string {
  if (min === 1440) return "Once a day";
  if (min % 60 === 0) return `Every ${min / 60} h`;
  return `Every ${min} min`;
}

/** A tool's short name: "list_issues" for "mcp__claude_ai_Linear__list_issues". */
function toolLabel(tool: string): string {
  return (tool.split("__").at(-1) ?? tool).replace(/_/g, " ");
}

function errorsOf(error: unknown): SpecError[] {
  return error instanceof WidgetSpecError ? error.errors : [{ path: "widget", message: error instanceof Error ? error.message : String(error) }];
}

function ErrorList({ errors }: { errors: SpecError[] }) {
  return (
    <ul className="muted decl-errors" data-testid="spec-errors">
      {errors.map((e) => (
        <li key={`${e.path}:${e.message}`}>
          <code>{e.path}</code> {e.message}
        </li>
      ))}
    </ul>
  );
}

/** The preview card: the widget as it will look on a dashboard, with a one-line description. */
function PreviewCard({ spec, sample }: { spec: WidgetSpec; sample: unknown }) {
  const source = spec.source.kind === "connector" ? connectorLabel(spec.source.connector) : spec.source.kind === "pushed" ? "the data its agent pushes" : "an agent's output";
  return (
    <section className="decl-preview" aria-label={`Preview: ${spec.title}`} data-testid="widget-preview">
      <header className="decl-preview__head">
        <h3 className="widget__title">{spec.title}</h3>
      </header>
      <div className="decl-preview__body">
        <DeclarativeBody spec={spec} data={sample} />
      </div>
      <p className="muted decl-preview__line reveal-host" tabIndex={0}>
        {`Drawn by rlx from ${source}`}
        <span className="reveal">
          {" · "}
          {spec.refresh ? `${everyLabel(spec.refresh.everyMin).toLowerCase()} · ` : ""}
          {spec.mode === "loud" ? "notifies you when something changes" : "quiet"} · no Claude usage per refresh
        </span>
      </p>
    </section>
  );
}

function EditForm({
  spec,
  sample,
  sources,
  onChange,
}: {
  spec: WidgetSpec;
  sample: unknown;
  sources: WidgetSource[];
  onChange: (next: WidgetSpec) => void;
}) {
  const [note, setNote] = useState<string | null>(null);
  const source = spec.source;
  const tools = source.kind === "connector" ? (sources.find((s) => s.connector === source.connector)?.tools ?? []) : [];

  const setLayout = (kind: LayoutKind) => {
    if (kind === spec.layout.kind) return;
    const layout = inferLayout(kind, sample);
    if (!layout) {
      setNote(`This data can't be shown as ${LAYOUT_LABELS[kind].toLowerCase()}.`);
      return;
    }
    setNote(null);
    onChange({ ...spec, layout });
  };

  return (
    <div className="decl-edit" data-testid="widget-edit">
      <label className="field decl-edit__wide">
        <span>Title</span>
        <input value={spec.title} maxLength={80} onChange={(e) => onChange({ ...spec, title: e.target.value })} />
      </label>
      <label className="field">
        <span>Layout</span>
        <select aria-label="Layout" value={spec.layout.kind} onChange={(e) => setLayout(e.target.value as LayoutKind)}>
          {LAYOUT_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {LAYOUT_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>
      {/* A pushed widget shows what its agent pushes: it has no refresh of its own. */}
      {spec.refresh && source.kind !== "pushed" ? (
        <label className="field">
          <span>How often</span>
          <select aria-label="How often" value={spec.refresh.everyMin} onChange={(e) => onChange({ ...spec, refresh: { everyMin: Number(e.target.value) } })}>
            {[...new Set([...REFRESH_CHOICES, spec.refresh.everyMin])]
              .sort((a, b) => a - b)
              .map((min) => (
                <option key={min} value={min}>
                  {everyLabel(min)}
                </option>
              ))}
          </select>
        </label>
      ) : null}
      {source.kind === "connector" ? (
        <>
          <label className="field">
            <span>Source</span>
            <select
              aria-label="Source"
              value={source.connector}
              onChange={(e) => {
                const next = sources.find((s) => s.connector === e.target.value);
                // Another connector's tool takes other input: start it empty (Developer mode can fill it).
                if (next?.tools[0]) onChange({ ...spec, source: { kind: "connector", connector: next.connector, tool: next.tools[0], input: {} } });
              }}
            >
              {[...new Set([source.connector, ...sources.map((s) => s.connector)])].map((connector) => (
                <option key={connector} value={connector}>
                  {connectorLabel(connector)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Reads</span>
            <select aria-label="Read tool" value={source.tool} onChange={(e) => onChange({ ...spec, source: { ...source, tool: e.target.value } })}>
              {[...new Set([source.tool, ...tools])].map((tool) => (
                <option key={tool} value={tool}>
                  {toolLabel(tool)}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <p className="field decl-edit__wide">
          <span>Source</span>
          <span className="muted">The output of an agent's latest run</span>
        </p>
      )}
      <fieldset className="field-group decl-edit__wide">
        <legend>When it changes</legend>
        <div className="segmented">
          {(
            [
              ["silent", "Stay quiet"],
              ["loud", "Notify me"],
            ] as const
          ).map(([mode, label]) => (
            <label key={mode} className={`segmented__option${spec.mode === mode ? " is-active" : ""}`}>
              <input type="radio" name="decl-mode" checked={spec.mode === mode} onChange={() => onChange({ ...spec, mode })} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      {note ? (
        <p className="muted decl-edit__wide decl-edit__note" role="status">
          {note}
        </p>
      ) : null}
      <details className="fold decl-edit__wide" data-testid="spec-json">
        <summary>JSON</summary>
        {/* Keyed on the spec, so a change from the fields above starts it afresh. */}
        <JsonEditor key={JSON.stringify(spec)} spec={spec} onApply={onChange} />
      </details>
    </div>
  );
}

/** Developer mode's JSON view of the spec: edit it, then Apply runs it through the validator. */
function JsonEditor({ spec, onApply }: { spec: WidgetSpec; onApply: (next: WidgetSpec) => void }) {
  const [json, setJson] = useState(() => JSON.stringify(spec, null, 2));
  const [errors, setErrors] = useState<SpecError[] | null>(null);
  return (
    <>
      <textarea className="decl-json" aria-label="Widget spec JSON" rows={12} spellCheck={false} value={json} onChange={(e) => setJson(e.target.value)} />
      {errors ? <ErrorList errors={errors} /> : null}
      <button
        type="button"
        className="button button--sm"
        onClick={() => {
          const result = parseSpec(json);
          if (!result.ok) {
            setErrors(result.errors);
            return;
          }
          setErrors(null);
          onApply(result.spec);
        }}
      >
        Apply JSON
      </button>
    </>
  );
}

type Phase = "ask" | "building" | "preview" | "edit" | "failed";

/** "Ask an agent to make a widget": describe, preview, then Add, Edit or Discard. */
export function AskWidgetFlow({ dashboardId, dashboardName, onClose, onAdded }: { dashboardId: string; dashboardName: string; onClose: () => void; onAdded: (title: string) => void }) {
  const { core } = useApp();
  const [request, setRequest] = useState("A widget with my open pull requests");
  const [phase, setPhase] = useState<Phase>("ask");
  const [spec, setSpec] = useState<WidgetSpec | null>(null);
  const [draft, setDraft] = useState<WidgetSpec | null>(null);
  const [sample, setSample] = useState<unknown>(null);
  const [errors, setErrors] = useState<SpecError[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [sources, setSources] = useState<WidgetSource[]>([]);

  useEffect(() => {
    let active = true;
    core
      .widgetSources()
      .then((next) => active && setSources(next))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [core]);

  const build = () => {
    setPhase("building");
    setErrors(null);
    core
      .proposeWidget(request)
      .then((next) => {
        setSpec(next.spec);
        setSample(next.sample);
        setPhase("preview");
      })
      .catch((error: unknown) => {
        setErrors(errorsOf(error));
        setPhase("failed");
      });
  };

  const draftCheck = useMemo(() => (draft ? validateSpec(draft) : null), [draft]);

  const saveEdit = () => {
    if (!draft || !spec || !draftCheck?.ok) return;
    const next = draftCheck.spec;
    const sameSource = JSON.stringify(next.source) === JSON.stringify(spec.source);
    setBusy(true);
    const done = (data: unknown) => {
      setSpec(next);
      setSample(data);
      setDraft(null);
      setBusy(false);
      setPhase("preview");
    };
    if (sameSource) done(sample);
    else
      core
        .previewWidget(next)
        .then(done)
        .catch((error: unknown) => {
          setErrors(errorsOf(error));
          setBusy(false);
        });
  };

  const add = () => {
    if (!spec) return;
    setBusy(true);
    core
      .applyDashboards({ op: "add_widget", dashboard_id: dashboardId, widget: { kind: "declarative", spec } })
      .then(() => onAdded(spec.title))
      .catch((error: unknown) => {
        setErrors(errorsOf(error));
        setBusy(false);
      });
  };

  const discard = () => {
    setSpec(null);
    setDraft(null);
    setErrors(null);
    setPhase("ask");
  };

  let footer;
  if (phase === "preview" && spec) {
    footer = (
      <>
        <button type="button" className="button" onClick={discard}>
          Discard
        </button>
        <button
          type="button"
          className="button"
          onClick={() => {
            setDraft(spec);
            setErrors(null);
            setPhase("edit");
          }}
        >
          Edit
        </button>
        <button type="button" className="button button--primary" disabled={busy} onClick={add}>
          Add to {dashboardName}
        </button>
      </>
    );
  } else if (phase === "edit") {
    footer = (
      <>
        <button
          type="button"
          className="button"
          onClick={() => {
            setDraft(null);
            setErrors(null);
            setPhase("preview");
          }}
        >
          Cancel
        </button>
        <button type="button" className="button button--primary" disabled={busy || !draftCheck?.ok} onClick={saveEdit}>
          Save changes
        </button>
      </>
    );
  } else {
    footer = (
      <button type="button" className="button button--primary" disabled={phase === "building" || !request.trim()} onClick={build}>
        {phase === "building" ? "The agent is describing it…" : phase === "failed" ? "Try again" : "Make it"}
      </button>
    );
  }

  return (
    <Modal title="Ask an agent to make a widget" onClose={onClose} footer={footer}>
      {phase === "preview" && spec ? (
        <div className="decl-flow">
          <PreviewCard spec={spec} sample={sample} />
          {errors ? <ErrorList errors={errors} /> : null}
        </div>
      ) : phase === "edit" && draft ? (
        <div className="decl-flow">
          <EditForm spec={draft} sample={sample} sources={sources} onChange={setDraft} />
          {draftCheck && !draftCheck.ok ? <ErrorList errors={draftCheck.errors} /> : null}
          {errors ? <ErrorList errors={errors} /> : null}
          <PreviewCard spec={draftCheck?.ok ? draftCheck.spec : (spec ?? draft)} sample={sample} />
        </div>
      ) : (
        <div className="decl-flow">
          <label className="field">
            <span>What should it show?</span>
            <textarea rows={3} value={request} onChange={(e) => setRequest(e.target.value)} disabled={phase === "building"} />
          </label>
          <p className="muted decl-flow__hint">
            <Icon name="sparkle" size={14} /> An agent describes it; rlx draws it. No code runs.
          </p>
          {phase === "failed" ? (
            <div role="alert" className="decl-failed">
              <p>The agent couldn't make that widget. Try asking another way.</p>
              {errors ? <ErrorList errors={errors} /> : null}
            </div>
          ) : null}
          {phase === "building" ? (
            <div className="progress" role="progressbar" aria-label="Making the widget">
              <div className="progress__bar" />
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
