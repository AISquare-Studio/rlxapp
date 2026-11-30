/**
 * Custom HTML widgets: agent-written HTML, an advanced opt-in (Settings › Widgets). They render
 * only while the owner has turned Custom HTML widgets on and the core's policy lets this device
 * run them: in the sandboxed widgets webview in the app, inline in a sandboxed iframe in the
 * browser preview. Declarative widgets (./declarative/) are the default and never come here.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { customHtmlOn, customHtmlStatus } from "../core/customHtml.ts";
import { useWidgetData } from "../engine/hooks.ts";
import type { WidgetSource } from "../platform/index.ts";
import type { WidgetBounds } from "../platform/widgetHost.ts";
import { useApp } from "../state/context.ts";
import type { WidgetInstance } from "../state/model.ts";
import { tokensFor } from "../theme/tokensFor.ts";
import { withColorScheme } from "./colorScheme.ts";
import { useOsDark } from "../theme/useOsDark.ts";

/**
 * The sandbox for agent-made widgets: scripts only. No allow-same-origin, so the document gets
 * an opaque origin with no access to the app's DOM, storage or IPC (architecture §5.3).
 */
export const AGENT_WIDGET_SANDBOX = "allow-scripts";

export interface AgentFrameProps {
  id: string;
  version: number;
  title: string;
  html: string;
  data: unknown;
}

/** Renders one agent-made widget in a sandboxed iframe and feeds it through a MessageChannel port. */
export function AgentFrame({ id, version, title, html, data }: AgentFrameProps) {
  const { platform, state } = useApp();
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const [source, setSource] = useState<WidgetSource | null>(null);
  const [ready, setReady] = useState(false);
  const [focused, setFocused] = useState(false);
  const latest = useRef(data);
  const osDark = useOsDark();
  const { family, mode, accent } = state.settings;
  const tokens = useMemo(() => tokensFor({ family, mode, accent }, osDark), [family, mode, accent, osDark]);
  const scheme = tokens["color-scheme"] === "light" ? "light" : "dark";
  const tokensRef = useRef(tokens);

  useEffect(() => {
    let active = true;
    platform
      .widgetSource(id, version, html)
      .then((next) => active && setSource(next))
      .catch((error: unknown) => console.error("widget source failed", error));
    return () => {
      active = false;
    };
  }, [platform, id, version, html]);

  useEffect(() => () => port.current?.close(), []);

  const onLoad = () => {
    const target = frame.current?.contentWindow;
    if (!target) return;
    port.current?.close();
    const channel = new MessageChannel();
    port.current = channel.port1;
    let budget = 20;
    const refill = setInterval(() => (budget = 20), 1000);
    channel.port1.onmessage = (event: MessageEvent<{ type?: string; v?: number }>) => {
      // Validate and rate-limit every message (20/s); widgets may only say ready or ask to refresh.
      budget -= 1;
      if (budget < 0 || event.data?.v !== 1) return;
      if (event.data.type === "ready") {
        setReady(true);
        channel.port1.postMessage({ type: "data", v: 1, data: latest.current, fetchedAt: new Date().toISOString(), stale: false });
      }
    };
    channel.port1.addEventListener("close", () => clearInterval(refill));
    // The origin is opaque, so the target must be "*"; everything after this uses the port.
    target.postMessage({ type: "init", v: 1, widgetId: id, settings: {}, state: {}, theme: tokensRef.current }, "*", [channel.port2]);
  };

  useEffect(() => {
    latest.current = data;
    if (ready) port.current?.postMessage({ type: "data", v: 1, data, fetchedAt: new Date().toISOString(), stale: false });
  }, [data, ready]);

  useEffect(() => {
    tokensRef.current = tokens;
    if (ready) port.current?.postMessage({ type: "theme", v: 1, theme: tokens });
  }, [tokens, ready]);

  if (!source) return <p className="muted">Loading widget…</p>;
  if ("off" in source)
    return (
      <div className="agent-widget-off" data-testid="agent-widget-off">
        <p className="muted">Custom HTML widgets are off here for now.</p>
        <details className="fold">
          <summary>Why</summary>
          <p className="muted" data-testid="agent-widget-off-reason">
            Custom HTML widgets are {source.off}.
          </p>
        </details>
      </div>
    );
  if ("host" in source) return <HostedFrame id={source.host.id} version={source.host.version} title={title} data={data} />;
  // The browser preview only (never the app, whose main CSP allows no frames): the agent
  // widget's own document, inline in its sandboxed frame. Not connector text, so the lint's
  // srcdoc ban (.oxlintrc.json) doesn't apply here.
  // oxlint-disable-next-line eslint/no-restricted-properties
  const doc = withColorScheme(source.srcdoc, scheme);
  return (
    <div className={`agent-frame-wrap${focused ? " is-focused" : ""}`}>
      <iframe
        ref={frame}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      className="agent-frame"
      title={title}
      sandbox={AGENT_WIDGET_SANDBOX}
      referrerPolicy="no-referrer"
      data-testid="agent-widget-frame"
      onLoad={onLoad}
        data-scheme={scheme}
        srcDoc={doc}
      />
    </div>
  );
}

/** The widget's bounds in the window, in logical px: the main webview fills the window. */
function boundsOf(el: HTMLElement): WidgetBounds {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
}

/**
 * An agent-made widget in the widget host (architecture §5.3): this tile keeps an empty slot,
 * and the `widgets` child webview is placed over it, mounted and fed through the core. The
 * slot's bounds follow resizes and scrolling; the webview hides while something covers Home.
 */
function HostedFrame({ id, version, title, data }: { id: string; version: number; title: string; data: unknown }) {
  const { platform } = useApp();
  const host = platform.widgetHost;
  const [mounted, setMounted] = useState(false);
  const slot = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = slot.current;
    if (!host || !el) return undefined;
    let active = true;
    const place = () => void host.place(boundsOf(el));
    place();
    void host
      .mount([{ id, version, title }])
      .then((ids) => active && setMounted(ids.includes(id)))
      .catch((error: unknown) => console.error("widget mount failed", error));
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    resize?.observe(el);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      active = false;
      resize?.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      void host.place(null);
    };
  }, [host, id, version, title]);

  useEffect(() => {
    if (host && mounted) void host.push(id, data).catch((error: unknown) => console.error("widget push failed", error));
  }, [host, mounted, id, data]);

  return <div className="agent-host-slot" ref={slot} data-testid="agent-widget-host-slot" aria-label={title} role="region" />;
}

/**
 * A Custom HTML preview in the Ask flow: the proposal's own sample (one dry-run refresh), under
 * an id of its own, since the widget host registers an id and version only once. No data job.
 */
export function CustomHtmlPreview({ id, title, html, sample }: { id: string; title: string; html: string; sample: unknown }) {
  const { state } = useApp();
  if (!customHtmlOn(state.widgetPolicy, state.service?.customHtml)) return <p className="muted">Custom HTML widgets are off here.</p>;
  return <AgentFrame id={id} version={1} title={title} html={html} data={sample} />;
}

/** A Custom HTML widget's frame, fed by its spec's data job in the core. */
function HtmlWidget({ widget, html }: { widget: WidgetInstance; html: string }) {
  const { data } = useWidgetData<unknown>(widget);
  return <AgentFrame id={widget.id} version={1} title={widget.title ?? "Custom HTML widget"} html={html} data={data ?? []} />;
}

/**
 * A Custom HTML widget's tile. While Custom HTML widgets are off, or this device can't run them,
 * it says so calmly, with the reason behind a fold: no frame, no widgets webview, no data job.
 */
export function AgentWidget({ widget }: { widget: WidgetInstance }) {
  const { state } = useApp();
  const setting = state.service?.customHtml;
  const problem = state.widgetProblems[widget.id];
  if (customHtmlOn(state.widgetPolicy, setting) && widget.html && !problem) return <HtmlWidget widget={widget} html={widget.html} />;
  const status = customHtmlStatus(state.widgetPolicy, setting);
  const reason = !widget.html
    ? "It has no HTML."
    : problem
      ? "Its description doesn't pass rlx's checks, so rlx won't run it."
    : status.kind === "unavailable"
      ? status.reason
      : status.kind === "needs-confirm"
        ? "Custom HTML widgets need you to confirm a warning in Settings › Widgets first."
        : "Custom HTML widgets are off. Turn them on in Settings › Widgets.";
  return (
    <div className="agent-widget-off" data-testid="agent-widget-off">
      <p className="muted">Custom HTML widgets are off here.</p>
      <details className="fold">
        <summary>Why</summary>
        <p className="muted" data-testid="agent-widget-off-reason">
          {reason}
        </p>
      </details>
    </div>
  );
}
