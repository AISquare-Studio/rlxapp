import { useState } from "react";
import { useApp } from "../state/context.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { useFleetCrumb } from "../fleet/model.ts";
import type { WidgetInstance, WidgetType } from "../state/model.ts";
import { Icon } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";
import { AskWidgetFlow } from "../widgets/AskWidgetFlow.tsx";
import { DeclarativeWidget } from "../widgets/declarative/DeclarativeWidget.tsx";
import { ClockWidget, PomodoroWidget, TimerWidget } from "../widgets/TimeWidgets.tsx";
import { WidgetCard } from "../widgets/WidgetCard.tsx";

/**
 * The Dashboard ("home" in code): built-in widgets and the declarative widgets agents make. The
 * general-user Home's parts (Needs you, Start of day, the Slack and Gmail digests, the generic
 * connector widget, Custom HTML widgets, "Using account") are in deprecated/src/screens/Home.tsx.
 */
const CATALOG: { type: WidgetType; title: string; description: string }[] = [
  { type: "clock", title: "Clock", description: "Local time and date" },
  { type: "timer", title: "Timer", description: "A countdown with start, pause and reset" },
  { type: "pomodoro", title: "Pomodoro", description: "25-minute focus sessions with breaks" },
  { type: "ask", title: "Ask an agent", description: "Ask an agent to make a new widget" },
];

let widgetCounter = 0;

function titleOf(widget: WidgetInstance): string {
  switch (widget.type) {
    case "clock":
      return "Clock";
    case "timer":
      return "Timer";
    case "pomodoro":
      return "Pomodoro";
    case "declarative":
      return widget.spec?.title ?? "Widget";
    case "ask":
      return "Ask an agent";
  }
}

export function Home() {
  const { state, core, toast } = useApp();
  const { widgets } = state.settings;
  const [picker, setPicker] = useState(false);
  /** The Ask flow is open. */
  const [asking, setAsking] = useState(false);

  const add = (type: WidgetType) => {
    setPicker(false);
    if (type === "ask") {
      setAsking(true);
      return;
    }
    widgetCounter += 1;
    void core.addWidget({ id: `w-${type}-${Date.now().toString(36)}-${widgetCounter}`, type });
    toast("Widget added", "success");
  };

  const crumbs = useFleetCrumb();
  return (
    <div className="home">
      <CenterNav
        crumbs={crumbs}
        title="Dashboard"
        actions={
          <button type="button" className="button" onClick={() => setPicker(true)}>
            <Icon name="plus" size={16} /> Add widget
          </button>
        }
      />

      {/* Every widget renders as escaped React in main: no frame and no widgets webview. */}
      <h2 className="section-title">Widgets</h2>
      <div className="widget-grid">
        {widgets.map((widget, index) => {
          const title = titleOf(widget);
          const move = (to: number) => void core.moveWidget(widget.id, to);
          return (
            <WidgetCard
              key={widget.id}
              id={widget.id}
              title={title}
              index={index}
              count={widgets.length}
              icon={widget.type === "declarative" ? widget.spec?.icon : undefined}
              onMove={move}
              onRemove={() => void core.removeWidget(widget.id)}
              onDropWidget={(dragged) => void core.moveWidget(dragged, index)}
            >
              {widget.type === "clock" ? <ClockWidget /> : null}
              {widget.type === "timer" ? <TimerWidget widget={widget} /> : null}
              {widget.type === "pomodoro" ? <PomodoroWidget widget={widget} /> : null}
              {widget.type === "declarative" ? <DeclarativeWidget widget={widget} /> : null}
              {widget.type === "ask" ? (
                <div className="ask-card">
                  <p>Describe a widget. An agent describes it, rlx draws it, and it's added when you say so.</p>
                  <button type="button" className="button button--primary" onClick={() => setAsking(true)}>
                    <Icon name="sparkle" size={16} /> Ask an agent to make a widget
                  </button>
                </div>
              ) : null}
            </WidgetCard>
          );
        })}
      </div>

      {picker ? (
        <Modal title="Add a widget" onClose={() => setPicker(false)}>
          <ul className="catalog">
            {CATALOG.map((item) => (
              <li key={item.title}>
                <button type="button" className="catalog__item" onClick={() => add(item.type)}>
                  <strong>{item.title}</strong>
                  <span className="muted">{item.description}</span>
                </button>
              </li>
            ))}
          </ul>
        </Modal>
      ) : null}

      {asking ? (
        <AskWidgetFlow
          onClose={() => setAsking(false)}
          onAdded={(title) => {
            setAsking(false);
            toast(`Added “${title}”`, "success");
          }}
        />
      ) : null}
    </div>
  );
}
