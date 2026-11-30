import { BREAK_SEC, FOCUS_SEC, NEW_POMODORO, NEW_TIMER, secondsLeft, type PomodoroAction, type TimerAction } from "../core/timers.ts";
import { useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";
import type { WidgetInstance } from "../state/model.ts";
import { Icon } from "../ui/Icon.tsx";
import { formatClock } from "./time.ts";

/**
 * Hours and minutes only: calmer than a ticking seconds display, and the page repaints once a
 * minute instead of every second, which lets WebKit release idle graphics memory.
 */
export function ClockWidget() {
  const now = useNow(5_000);
  const date = new Date(now);
  return (
    <div className="clock">
      <div className="clock__time" data-testid="clock-time">
        {date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </div>
      <div className="clock__date">{date.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}</div>
    </div>
  );
}

/**
 * The timer: its state is the core's (src/core/timers.ts), so it keeps running when you leave
 * Home, and the core notifies when it ends. This only shows it, repainting once a second while
 * it runs.
 */
export function TimerWidget({ widget }: { widget: WidgetInstance }) {
  const { state, core, now } = useApp();
  const timer = state.timers[widget.id] ?? NEW_TIMER;
  const running = timer.endsAt !== null;
  useNow(running ? 1000 : 60_000);
  const remaining = secondsLeft(timer, now());
  const act = (action: TimerAction) => void core.updateTimer(widget.id, action);
  return (
    <div className="timer">
      <div className="timer__display" data-testid="timer-display" aria-live="polite">
        {formatClock(remaining)}
      </div>
      <div className="timer__row">
        <label className="field field--inline">
          <span>Minutes</span>
          <input
            type="number"
            min={1}
            max={180}
            value={Math.round(timer.durationSec / 60)}
            disabled={running}
            onChange={(e) => act({ type: "set", minutes: Number(e.target.value) || 1 })}
          />
        </label>
      </div>
      <div className="button-row">
        <button type="button" className="button button--primary" onClick={() => act({ type: running ? "pause" : "start" })} disabled={!running && remaining === 0}>
          <Icon name={running ? "pause" : "play"} size={16} /> {running ? "Pause" : "Start"}
        </button>
        <button type="button" className="button" onClick={() => act({ type: "reset" })}>
          <Icon name="reset" size={16} /> Reset
        </button>
      </div>
    </div>
  );
}

/** The pomodoro: 25-minute focus sessions and 5-minute breaks, kept and announced by the core. */
export function PomodoroWidget({ widget }: { widget: WidgetInstance }) {
  const { state, core, now } = useApp();
  const pomo = state.pomodoros[widget.id] ?? NEW_POMODORO;
  const running = pomo.endsAt !== null;
  useNow(running ? 1000 : 60_000);
  const remaining = secondsLeft(pomo, now());
  const total = pomo.phase === "focus" ? FOCUS_SEC : BREAK_SEC;
  const progress = 1 - remaining / total;
  const act = (action: PomodoroAction) => void core.updatePomodoro(widget.id, action);
  return (
    <div className="pomodoro">
      <div className="pomodoro__ring" style={{ ["--progress" as string]: String(progress) }}>
        <div className="pomodoro__display" data-testid="pomodoro-display" aria-live="polite">
          {formatClock(remaining)}
        </div>
        <div className="pomodoro__phase">{pomo.phase === "focus" ? "Focus" : "Break"}</div>
      </div>
      <p className="muted">Sessions done today: {pomo.done}</p>
      <div className="button-row">
        <button type="button" className="button button--primary" onClick={() => act({ type: running ? "pause" : "start" })}>
          <Icon name={running ? "pause" : "play"} size={16} /> {running ? "Pause" : "Start"}
        </button>
        <button type="button" className="button" onClick={() => act({ type: "reset" })}>
          <Icon name="reset" size={16} /> Reset
        </button>
      </div>
    </div>
  );
}
