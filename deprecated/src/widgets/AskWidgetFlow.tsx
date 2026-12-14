/**
 * "Ask <Agent> to make a widget": the agent describes a widget (a spec), the core validates it
 * and dry-runs one refresh, and the owner sees a calm preview, then Add, Edit or Discard. Edit
 * has the simple fields (title, layout, how often, source, quiet or notify); Developer mode adds
 * the spec's JSON. A Custom HTML alternative shows only while Custom HTML widgets are on and
 * available on this device, labelled as such.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { AccountNotice } from "../accounts/AccountNotice.tsx";
import { useRoute } from "../accounts/useRoute.ts";
import { canRun } from "../core/accounts.ts";
import { connectorLabel } from "../core/connectors.ts";
import { sandboxReach } from "../core/customHtml.ts";
import { jobConnectors, specJob } from "../core/widgets.ts";
import type { WidgetProposal, WidgetSource } from "../core/types.ts";
import { AUTO_ACCOUNT, type AccountChoice } from "../engine/types.ts";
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
import { CustomHtmlPreview } from "./AgentWidget.tsx";
import { DeclarativeBody } from "./declarative/DeclarativeWidget.tsx";
import { inferLayout } from "./declarative/infer.ts";

let addCounter = 0;
let previewCounter = 0;

/** A fresh id for a Custom HTML preview: the widget host registers each id and version once. */
function newPreviewId(): string {
  previewCounter += 1;
  return `preview-${Date.now().toString(36)}-${previewCounter}`;
}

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

/** The preview card: the widget as it will look on Home, with a one-line description. */
/** Whether a spec's refreshes can run now, on the account it will use: its "Using account" route. */
function useSpecRoute(spec: WidgetSpec | null) {
  const job = spec ? specJob(spec) : null;
  const r = useRoute(jobConnectors(job), job?.account ?? AUTO_ACCOUNT);
  return { r, held: !!job && !job.fromAgent && !canRun(r) };
}

function PreviewCard({ spec, sample, html, previewId, agentName }: { spec: WidgetSpec; sample: unknown; html?: string; previewId?: string; agentName: string }) {
  const { state } = useApp();
  const { r, held } = useSpecRoute(spec);
  const source = spec.source.kind === "connector" ? connectorLabel(spec.source.connector) : `${agentName}'s agent output`;
  return (
    <section className="decl-preview" aria-label={`Preview: ${spec.title}`} data-testid="widget-preview">
      <header className="decl-preview__head">
        <h3 className="widget__title">{spec.title}</h3>
        {html ? <span className="mode-chip">Custom HTML</span> : null}
      </header>
      <div className="decl-preview__body">
        {held ? (
          <AccountNotice r={r} subject={spec.title} />
        ) : html && previewId ? (
          <CustomHtmlPreview id={previewId} title={spec.title} html={html} sample={sample} />
        ) : (
          <DeclarativeBody spec={spec} data={sample} />
        )}
      </div>
      <p className="muted decl-preview__line reveal-host" tabIndex={0}>
        {html ? `Agent-written HTML, in a sandbox: ${sandboxReach(state.widgetPolicy?.residual).short}` : `Drawn by rlx from ${source}`}
        <span className="reveal">
          {" · "}
          {everyLabel(spec.refresh.everyMin).toLowerCase()} · {spec.mode === "loud" ? "notifies you when something changes" : "quiet"}
          {html ? "" : " · no Claude usage per refresh"}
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
  const { state } = useApp();
  const [note, setNote] = useState<string | null>(null);
  const agentName = state.agents.find((a) => spec.source.kind === "agent" && a.id === spec.source.agentId)?.name;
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
          <span className="muted">The output of {agentName ?? "an agent"}'s latest run</span>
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
      {state.settings.devMode ? (
        <details className="fold decl-edit__wide" data-testid="spec-json">
          <summary>JSON (Developer mode)</summary>
          {/* Keyed on the spec, so a change from the fields above starts it afresh. */}
          <JsonEditor key={JSON.stringify(spec)} spec={spec} onApply={onChange} />
        </details>
      ) : null}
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

/**
 * "Ask <Agent> to make a widget", on the account it was asked from (the Ask widget's "Using
 * account"): describe, preview, then Add, Edit or Discard.
 */
export function AskWidgetFlow({ account, onClose, onAdded }: { account: AccountChoice; onClose: () => void; onAdded: (title: string) => void }) {
  const { core, state } = useApp();
  const agent = state.settings.agentName;
  // Describing a widget mounts no connectors: only the account it was asked from matters.
  const r = useRoute([], account);
  const held = !canRun(r);
  const [request, setRequest] = useState("A widget with my open pull requests");
  const [phase, setPhase] = useState<Phase>("ask");
  const [proposal, setProposal] = useState<WidgetProposal | null>(null);
  const [spec, setSpec] = useState<WidgetSpec | null>(null);
  const [draft, setDraft] = useState<WidgetSpec | null>(null);
  const [sample, setSample] = useState<unknown>(null);
  const [useHtml, setUseHtml] = useState(false);
  const [previewId, setPreviewId] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<SpecError[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [sources, setSources] = useState<WidgetSource[]>([]);

  // A preview whose account wasn't ready ran nothing; once it is (Connect in its notice), it runs.
  const { held: specHeld } = useSpecRoute(phase === "preview" ? spec : null);
  const wasHeld = useRef(false);
  useEffect(() => {
    const was = wasHeld.current;
    wasHeld.current = specHeld;
    if (!was || specHeld || !spec) return;
    let active = true;
    core
      .previewWidget(spec)
      .then((data) => {
        if (active) setSample(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [core, spec, specHeld]);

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
      .proposeWidget(request, account)
      .then((next) => {
        setProposal(next);
        setSpec(next.spec);
        setSample(next.sample);
        setUseHtml(false);
        setPreviewId(next.html ? newPreviewId() : undefined);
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
    addCounter += 1;
    const id = `w-${useHtml ? "html" : "decl"}-${Date.now().toString(36)}-${addCounter}`;
    // A Custom HTML widget keeps its spec: its data, interval, mode and account come from it.
    const widget = useHtml && proposal?.html ? { id, type: "agent" as const, title: spec.title, html: proposal.html, spec } : { id, type: "declarative" as const, spec };
    setBusy(true);
    core
      .addWidget(widget)
      .then(() => onAdded(spec.title))
      .catch((error: unknown) => {
        setErrors(errorsOf(error));
        setBusy(false);
      });
  };

  const discard = () => {
    setProposal(null);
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
        {useHtml ? null : (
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
        )}
        {/* One primary action: while the preview waits on its account, that's the notice's. */}
        <button type="button" className={`button${specHeld ? "" : " button--primary"}`} disabled={busy} onClick={add}>
          Add to Home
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
      <button type="button" className="button button--primary" disabled={phase === "building" || !request.trim() || held} onClick={build}>
        {phase === "building" ? `${agent} is describing it…` : phase === "failed" ? "Try again" : "Make it"}
      </button>
    );
  }

  return (
    <Modal title={`Ask ${agent} to make a widget`} onClose={onClose} footer={footer}>
      {phase === "preview" && spec ? (
        <div className="decl-flow">
          {proposal?.html ? (
            <fieldset className="field-group">
              <legend className="visually-hidden">Widget kind</legend>
              <div className="segmented">
                <label className={`segmented__option${useHtml ? "" : " is-active"}`}>
                  <input type="radio" name="widget-kind" checked={!useHtml} onChange={() => setUseHtml(false)} />
                  Drawn by rlx
                </label>
                <label className={`segmented__option${useHtml ? " is-active" : ""}`}>
                  <input type="radio" name="widget-kind" checked={useHtml} onChange={() => setUseHtml(true)} />
                  Custom HTML
                </label>
              </div>
            </fieldset>
          ) : null}
          <PreviewCard spec={spec} sample={sample} html={useHtml ? proposal?.html : undefined} previewId={previewId} agentName={agent} />
          {errors ? <ErrorList errors={errors} /> : null}
        </div>
      ) : phase === "edit" && draft ? (
        <div className="decl-flow">
          <EditForm spec={draft} sample={sample} sources={sources} onChange={setDraft} />
          {draftCheck && !draftCheck.ok ? <ErrorList errors={draftCheck.errors} /> : null}
          {errors ? <ErrorList errors={errors} /> : null}
          <PreviewCard spec={draftCheck?.ok ? draftCheck.spec : (spec ?? draft)} sample={sample} agentName={agent} />
        </div>
      ) : (
        <div className="decl-flow">
          {held ? <AccountNotice r={r} subject="the new widget" /> : null}
          <label className="field">
            <span>What should it show?</span>
            <textarea rows={3} value={request} onChange={(e) => setRequest(e.target.value)} disabled={phase === "building"} />
          </label>
          <p className="muted decl-flow__hint">
            <Icon name="sparkle" size={14} /> {agent} describes it; rlx draws it. No code runs.
          </p>
          {phase === "failed" ? (
            <div role="alert" className="decl-failed">
              <p>{agent} couldn't make that widget. Try asking another way.</p>
              {state.settings.devMode && errors ? <ErrorList errors={errors} /> : null}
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
