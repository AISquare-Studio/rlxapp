import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Icon, type IconName } from "../ui/Icon.tsx";

export interface WidgetCardProps {
  id: string;
  title: string;
  index: number;
  count: number;
  wide?: boolean;
  tall?: boolean;
  status?: ReactNode;
  actions?: ReactNode;
  /** A small muted icon before the title (declarative widgets may name one). */
  icon?: IconName;
  /** A quiet label after the title ("Custom HTML"). */
  badge?: string;
  onMove: (to: number) => void;
  onRemove: () => void;
  onDropWidget: (draggedId: string) => void;
  children: ReactNode;
}

/**
 * Whether a title needs its full text shown: when it's cut off, or when the tools (revealed over
 * the header's right end) would cover it. Measured whenever the header, the title or the tools
 * resize (a new title resizes its box).
 */
function useClipped() {
  const header = useRef<HTMLElement>(null);
  const name = useRef<HTMLSpanElement>(null);
  const tools = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const [h, n, t] = [header.current, name.current, tools.current];
    if (!h || !n || !t || typeof ResizeObserver === "undefined") return;
    // The title's room while the tools show. offsetLeft is from the header (it's positioned).
    const observer = new ResizeObserver(() => setClipped(n.offsetLeft + n.scrollWidth > h.clientWidth - t.offsetWidth));
    for (const el of [h, n, t]) observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { header, name, tools, clipped };
}

/**
 * A widget's frame: title, status line, its own actions, and reorder/remove controls. The title
 * keeps one line; the tools take no room until hover or focus, when they show over the header's
 * end, and a title they'd cover (or that's cut off) shows in full on the header's hover or focus.
 */
export function WidgetCard(props: WidgetCardProps) {
  const { id, title, index, count, wide, tall, status, actions, icon, badge, onMove, onRemove, onDropWidget, children } = props;
  const { header, name, tools, clipped } = useClipped();
  const onDragStart = (event: DragEvent) => {
    event.dataTransfer.setData("text/x-rlx-widget", id);
    event.dataTransfer.effectAllowed = "move";
  };
  const onDrop = (event: DragEvent) => {
    const dragged = event.dataTransfer.getData("text/x-rlx-widget");
    if (dragged && dragged !== id) {
      event.preventDefault();
      onDropWidget(dragged);
    }
  };
  return (
    <section
      className={`widget${wide ? " widget--wide" : ""}${tall ? " widget--tall" : ""}`}
      aria-label={title}
      data-widget-id={id}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      <header className="widget__header" ref={header} draggable onDragStart={onDragStart}>
        <h3 className="widget__title">
          {icon ? (
            <span className="widget__icon" aria-hidden="true">
              <Icon name={icon} size={16} />
            </span>
          ) : null}
          <span className="widget__name" ref={name}>
            {title}
          </span>
          {badge ? <span className="mode-chip widget__badge">{badge}</span> : null}
        </h3>
        {clipped ? (
          <p className="widget__full" aria-hidden="true" data-testid="widget-full-title">
            {title}
          </p>
        ) : null}
        <div className="widget__tools" ref={tools}>
          {actions}
          <button type="button" className="icon-button icon-button--sm" aria-label={`Move ${title} earlier`} disabled={index === 0} onClick={() => onMove(index - 1)}>
            <Icon name="left" size={16} />
          </button>
          <button type="button" className="icon-button icon-button--sm" aria-label={`Move ${title} later`} disabled={index === count - 1} onClick={() => onMove(index + 1)}>
            <Icon name="right" size={16} />
          </button>
          <button type="button" className="icon-button icon-button--sm" aria-label={`Remove ${title}`} onClick={onRemove}>
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>
      {status ? <p className="widget__status">{status}</p> : null}
      <div className="widget__body">{children}</div>
    </section>
  );
}
