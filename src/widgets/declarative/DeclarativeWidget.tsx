/**
 * Declarative widgets, drawn by rlx: built-in React components in main, on the calm tokens,
 * with every value as escaped text. No iframe, no widgets webview, no HTML: the spec only picks
 * a layout and maps data fields to it (src/core/widgetSpec.ts), and ./view.ts turns any data into
 * plain strings and numbers first. Links are buttons that ask the core to open them.
 */
import { Component, useMemo, type ReactNode } from "react";
import type { PushedState } from "../../core/dashboards/types.ts";
import { linkHost, validateSpec, type WidgetSpec } from "../../core/widgetSpec.ts";
import { useNow, useWidgetData } from "../../engine/hooks.ts";
import { useApp } from "../../state/context.ts";
import type { WidgetInstance } from "../../state/model.ts";
import { MoreMenu } from "../../ui/MoreMenu.tsx";
import { ago } from "../time.ts";
import type { MdBlock, MdInline } from "./markdown.ts";
import { isEmptyView, viewOf, type WidgetView } from "./view.ts";

type OpenLink = (url: string) => void;

/** A link the core opens after a click, with its host shown on hover or focus; plain text without `onOpen`. */
function SourceLink({ url, onOpen, children }: { url: string | null; onOpen?: OpenLink; children: ReactNode }) {
  if (!url || !onOpen) return <>{children}</>;
  const host = linkHost(url);
  return (
    <button type="button" className="decl-link reveal-host" title={`Opens ${host}`} onClick={() => onOpen(url)}>
      {children}
      <span className="reveal decl-link__host"> {host}</span>
    </button>
  );
}

function Inline({ inlines, onOpen }: { inlines: MdInline[]; onOpen?: OpenLink }) {
  return (
    <>
      {inlines.map((token, i) => {
        switch (token.kind) {
          case "strong":
            return <strong key={i}>{token.text}</strong>;
          case "em":
            return <em key={i}>{token.text}</em>;
          case "code":
            return <code key={i}>{token.text}</code>;
          case "link":
            return (
              <SourceLink key={i} url={token.url} onOpen={onOpen}>
                {token.text}
              </SourceLink>
            );
          default:
            return <span key={i}>{token.text}</span>;
        }
      })}
    </>
  );
}

function TextBlocks({ blocks, onOpen }: { blocks: MdBlock[]; onOpen?: OpenLink }) {
  return (
    <div className="decl-text">
      {blocks.map((block, i) => {
        if (block.kind === "heading")
          return (
            <h4 key={i} className="decl-text__heading">
              <Inline inlines={block.inlines} onOpen={onOpen} />
            </h4>
          );
        if (block.kind === "paragraph")
          return (
            <p key={i}>
              <Inline inlines={block.inlines} onOpen={onOpen} />
            </p>
          );
        const items = block.items.map((item, j) => (
          <li key={j}>
            <Inline inlines={item} onOpen={onOpen} />
          </li>
        ));
        return block.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
      })}
    </div>
  );
}

function Chart({ view }: { view: Extract<WidgetView, { kind: "chart" }> }) {
  const max = Math.max(1, ...view.points.map((p) => Math.abs(p.y)));
  if (view.chart === "bar") {
    return (
      <ul className="decl-bars" aria-label="Bar chart">
        {view.points.map((p, i) => (
          <li key={i} className="decl-bars__row">
            <span className="decl-bars__label">{p.x}</span>
            <span className="decl-bars__track" aria-hidden="true">
              <span className="decl-bars__bar" style={{ ["--value" as string]: String(Math.abs(p.y) / max) }} />
            </span>
            <span className="decl-bars__value">{p.y.toLocaleString()}</span>
          </li>
        ))}
      </ul>
    );
  }
  // Scaled to the data's own range, so the trend reads; a flat series sits in the middle.
  const ys = view.points.map((p) => p.y);
  const low = Math.min(...ys);
  const high = Math.max(...ys);
  // A range too wide to measure (±1e308) draws flat, not as NaN.
  const flat = high === low || !Number.isFinite(high - low);
  const min = flat ? low - 1 : low;
  const span = flat ? 2 : high - low;
  const step = view.points.length > 1 ? 100 / (view.points.length - 1) : 0;
  const yOf = (y: number) => (flat ? 21 : 38 - ((y - min) / span) * 34);
  const coords = view.points.map((p, i) => `${(i * step).toFixed(2)},${yOf(p.y).toFixed(2)}`).join(" ");
  const last = view.points[view.points.length - 1];
  const first = view.points[0];
  return (
    <figure className="decl-line">
      <svg className="decl-line__plot" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={view.points.map((p) => `${p.x} ${p.y}`).join(", ")}>
        <polyline className="decl-line__path" points={coords} />
      </svg>
      <figcaption className="decl-line__axis">
        <span className="muted">{first?.x}</span>
        <span>
          <span className="muted">{last?.x} </span>
          <strong>{last?.y.toLocaleString()}</strong>
        </span>
      </figcaption>
    </figure>
  );
}

/** The layouts, one component each, all fed a view of plain values. */
function LayoutView({ view, onOpen }: { view: WidgetView; onOpen?: OpenLink }) {
  switch (view.kind) {
    case "list":
      return (
        <ul className="decl-list">
          {view.items.map((item) => (
            <li key={item.key} className="decl-list__item reveal-host" tabIndex={item.link && onOpen ? undefined : 0}>
              <span className="decl-list__title">
                <SourceLink url={item.link} onOpen={onOpen}>
                  {item.title}
                </SourceLink>
              </span>
              {item.subtitle ? <span className="decl-list__sub reveal">{item.subtitle}</span> : null}
            </li>
          ))}
        </ul>
      );
    case "table":
      return (
        <div className="decl-table-wrap">
          <table className="decl-table">
            <thead>
              <tr>
                {view.columns.map((c, i) => (
                  <th key={i} scope="col">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.rows.map((row) => (
                <tr key={row.key}>
                  {row.cells.map((cell, i) => (
                    <td key={i}>
                      {i === 0 ? (
                        <SourceLink url={row.link} onOpen={onOpen}>
                          {cell}
                        </SourceLink>
                      ) : (
                        cell
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "metric": {
      const good = view.delta === null || view.delta === 0 ? null : (view.delta > 0) === (view.better === "up");
      return (
        <div className="decl-metric">
          <div className="decl-metric__value" data-testid="metric-value">
            {view.value}
          </div>
          <div className="decl-metric__line">
            {view.delta !== null && view.delta !== 0 ? (
              <span className={`decl-metric__delta${good ? " is-good" : " is-bad"}`} aria-label={`${view.delta > 0 ? "Up" : "Down"} ${Math.abs(view.delta)}`}>
                {view.delta > 0 ? "▲" : "▼"} {Math.abs(view.delta).toLocaleString()}
              </span>
            ) : null}
            {view.label ? <span className="muted">{view.label}</span> : null}
          </div>
        </div>
      );
    }
    case "chart":
      return <Chart view={view} />;
    case "checklist": {
      const done = view.items.filter((i) => i.done).length;
      return (
        <div className="decl-checklist">
          <p className="muted decl-checklist__count">
            {done} of {view.items.length} done
          </p>
          <ul>
            {view.items.map((item) => (
              <li key={item.key} className={item.done ? "is-done" : undefined}>
                <span className="decl-check" aria-hidden="true">
                  {item.done ? "✓" : ""}
                </span>
                <span>{item.text}</span>
                <span className="visually-hidden">{item.done ? ", done" : ", not done"}</span>
              </li>
            ))}
          </ul>
        </div>
      );
    }
    case "text":
      return <TextBlocks blocks={view.blocks} onOpen={onOpen} />;
    case "keyValue":
      return (
        <dl className="decl-kv">
          {view.rows.map((row, i) => (
            <div key={i} className="decl-kv__row">
              <dt className="muted">{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      );
    case "progress":
      return (
        <div className="decl-progress">
          <div className="decl-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={view.max} aria-valuenow={view.value} aria-label={view.label || "Progress"}>
            <span className="decl-progress__bar" style={{ ["--value" as string]: String(view.ratio) }} />
          </div>
          <p className="decl-progress__line">
            <strong>{Math.round(view.ratio * 100)}%</strong>
            <span className="muted">
              {" "}
              · {view.value.toLocaleString()} of {view.max.toLocaleString()}
              {view.label ? ` ${view.label}` : ""}
            </span>
          </p>
        </div>
      );
  }
}

/** Never lets a render problem take Home down: the tile says so quietly instead. */
class SafeRender extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <p className="muted empty-quiet">This widget couldn't be drawn.</p> : this.props.children;
  }
}

/** Works out the view inside the boundary, so even a throw there only costs this tile. */
function BodyView({ spec, data, onOpenLink }: { spec: WidgetSpec; data: unknown; onOpenLink?: OpenLink }) {
  const view = useMemo(() => viewOf(spec, data), [spec, data]);
  return isEmptyView(view) ? <p className="muted empty-quiet decl-empty">{spec.empty}</p> : <LayoutView view={view} onOpen={onOpenLink} />;
}

/** A spec's data as its layout, or its empty state. Used on Home and in the Ask preview (without links). */
export function DeclarativeBody({ spec, data, onOpenLink }: { spec: WidgetSpec; data: unknown; onOpenLink?: OpenLink }) {
  return (
    <SafeRender>
      <div className="decl" data-testid="declarative-body" data-layout={spec.layout.kind}>
        <BodyView spec={spec} data={data} onOpenLink={onOpenLink} />
      </div>
    </SafeRender>
  );
}

const EVERY_LABEL = (min: number) => (min % 60 === 0 ? `every ${min / 60} h` : `every ${min} min`);

/**
 * A pushed widget on Home: the data its agent pushed last, or its empty state until the first
 * push. Who it is from shows; when it was updated is behind the reveal (hover or focus). It has no
 * refresh of its own, so no Refresh now.
 */
function PushedWidget({ spec, pushed, open }: { spec: WidgetSpec; pushed: { state?: PushedState; by: string }; open: OpenLink }) {
  const now = useNow(30_000);
  const at = pushed.state ? Date.parse(pushed.state.pushedAt) : Number.NaN;
  return (
    <div className="decl-widget" data-testid="declarative-widget" data-source="pushed">
      <div className="widget__meta-row">
        <p className="widget__meta reveal-host" data-testid="decl-meta" tabIndex={0}>
          <span>From {pushed.by}</span>
          <span className="reveal widget__meta-more" data-testid="decl-updated">
            {Number.isFinite(at) ? `updated ${ago(now, at)}` : "nothing pushed yet"}
          </span>
        </p>
        {spec.link ? <MoreMenu label={`More actions for ${spec.title}`} items={[{ label: `Open ${linkHost(spec.link)}`, onSelect: () => open(spec.link ?? "") }]} /> : null}
      </div>
      <DeclarativeBody spec={spec} data={pushed.state?.data ?? null} onOpenLink={open} />
    </div>
  );
}

/**
 * A declarative widget on Home: its status line, its ⋯ menu, and its layout. `pushed` is the
 * store's word on a pushed widget: its data and who made it.
 */
export function DeclarativeWidget({ widget, pushed }: { widget: WidgetInstance; pushed?: { state?: PushedState; by: string } }) {
  const { state, core, demo, toast } = useApp();
  const checked = useMemo(() => validateSpec(widget.spec), [widget.spec]);
  // The core's gate on load and every refresh: the validator, then a read-only tool.
  const problem = state.widgetProblems[widget.id];
  const { data, status, fetchedAt, lastRefresh, refresh } = useWidgetData<unknown>(widget);
  const now = useNow(30_000);
  if (!checked.ok || problem) {
    return (
      <div className="decl" data-testid="declarative-invalid">
        <p className="muted empty-quiet">This widget's description doesn't pass rlx's checks, so rlx won't run it.</p>
        <details className="fold">
          <summary>Why</summary>
          <ul className="muted decl-errors">
            {checked.ok ? (
              <li>{problem}</li>
            ) : (
              checked.errors.map((e) => (
                <li key={`${e.path}:${e.message}`}>
                  <code>{e.path}</code> {e.message}
                </li>
              ))
            )}
          </ul>
        </details>
      </div>
    );
  }
  const spec = checked.spec;
  // The core checks the link and the engine opens it in the browser; nothing opens from here.
  const open = (url: string) => {
    void core.openLink(widget.id, url).then((opened) => {
      if (!opened) toast("That link isn't in this widget's data any more.", "warning");
      else toast(demo ? `Would open ${linkHost(url)} in your browser (the preview opens no links).` : `Opening ${linkHost(url)} in your browser.`, "info");
    });
  };
  if (spec.source.kind === "pushed") return <PushedWidget spec={spec} pushed={pushed ?? { by: "an agent" }} open={open} />;
  const first = data === null && status === "refreshing";
  return (
    <div className="decl-widget" data-testid="declarative-widget">
      <div className="widget__meta-row">
        <p className="widget__meta reveal-host" data-testid="decl-meta" tabIndex={0}>
          {first ? (
            <span>Checking…</span>
          ) : status === "error" ? (
            <span>Couldn't refresh. Showing the last data.</span>
          ) : lastRefresh === "same" ? (
            <span className="turn-chip" data-testid="decl-turn">
              Nothing new, no Claude usage
            </span>
          ) : (
            <span data-testid="decl-turn">Updated {ago(now, fetchedAt ?? now)}</span>
          )}
          <span className="reveal widget__meta-more">
            {lastRefresh === "same" ? `${ago(now, fetchedAt ?? now)} · ` : lastRefresh === "new" ? "no Claude usage · " : ""}
            {spec.refresh ? `${EVERY_LABEL(spec.refresh.everyMin)} · ` : ""}
            {spec.mode}
          </span>
        </p>
        <MoreMenu
          label={`More actions for ${spec.title}`}
          items={[
            { label: "Refresh now", disabled: status === "refreshing", onSelect: refresh },
            ...(spec.link ? [{ label: `Open ${linkHost(spec.link)}`, onSelect: () => open(spec.link ?? "") }] : []),
            ...(demo
              ? [
                  {
                    label: "New data arrives (demo)",
                    onSelect: () => {
                      demo.simulateNewWidgetData();
                      refresh();
                    },
                  },
                ]
              : []),
          ]}
        />
      </div>
      {first ? null : <DeclarativeBody spec={spec} data={data} onOpenLink={open} />}
    </div>
  );
}
