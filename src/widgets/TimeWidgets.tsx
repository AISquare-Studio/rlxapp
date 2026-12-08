import {
  alarmConfig,
  alarmState,
  nextAlarmAt,
  pomodoroConfig,
  pomodoroState,
  secondsLeft,
  stopwatchElapsed,
  stopwatchState,
  timerMinutes,
  timerState,
  type PomodoroAction,
  type StopwatchAction,
  type TimerAction,
} from "../core/timers.ts";
import type { BuiltinWidget } from "../core/dashboards/types.ts";
import { useApp } from "../state/context.ts";
import { Icon } from "../ui/Icon.tsx";
import { useTick } from "./ticker.ts";
import { daysLabel, formatClock, formatElapsed } from "./time.ts";

/**
 * The built-in time tiles. Their state is the store's (src/core/timers.ts, kept with each widget),
 * so a timer keeps running on another dashboard, in a hidden window and across a restart; the
 * core rings their ends and alarms. A tile repaints on the shared ticker only while it shows:
 * once a minute for a clock, once a second for a running countdown or stopwatch, never while
 * paused.
 */

/** "14:05", or "2:05 PM", in `zone` (this machine's when absent); null for a zone the system doesn't know. */
function timeIn(now: number, hour12: boolean, zone?: string): string | null {
  try {
    return new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12, ...(zone ? { timeZone: zone } : {}) });
  } catch {
    return null;
  }
}

/** Hours and minutes only: calm, and a repaint once a minute. */
export function ClockWidget({ widget }: { widget: BuiltinWidget }) {
  const now = useTick("minute");
  const hour12 = widget.config.hour12 === true;
  const zone = typeof widget.config.zone === "string" ? widget.config.zone : undefined;
  const zoneLabel = typeof widget.config.zoneLabel === "string" ? widget.config.zoneLabel : zone?.split("/").at(-1)?.replace(/_/g, " ");
  const second = zone ? timeIn(now, hour12, zone) : null;
  return (
    <div className="clock">
      <div className="clock__time" data-testid="clock-time">
        {timeIn(now, hour12)}
      </div>
      <div className="clock__date">{new Date(now).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}</div>
      {zone ? (
        <div className="clock__zone muted" data-testid="clock-zone">
          {second === null ? `${zoneLabel}: unknown time zone` : `${zoneLabel} ${second}`}
        </div>
      ) : null}
    </div>
  );
}

export function TimerWidget({ widget }: { widget: BuiltinWidget }) {
  const { core } = useApp();
  const minutes = timerMinutes(widget.config);
  const timer = timerState(widget.state, minutes);
  const running = timer.endsAt !== null;
  const now = useTick(running ? "second" : null);
  const remaining = secondsLeft(timer, now);
  const act = (action: TimerAction) => void core.updateTimer(widget.id, action);
  return (
    <div className="timer">
      <div className="timer__display" data-testid="timer-display" aria-live="polite">
        {formatClock(remaining)}
      </div>
      <div className="timer__row">
        <label className="field field--inline">
          <span>Minutes</span>
          <input type="number" min={1} max={180} value={minutes} disabled={running} onChange={(e) => void core.setTimerMinutes(widget.id, Number(e.target.value) || 1)} />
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

export function StopwatchWidget({ widget }: { widget: BuiltinWidget }) {
  const { core } = useApp();
  const state = stopwatchState(widget.state);
  const running = state.startedAt !== null;
  const now = useTick(running ? "second" : null);
  const act = (action: StopwatchAction) => void core.updateStopwatch(widget.id, action);
  return (
    <div className="timer">
      <div className="timer__display" data-testid="stopwatch-display">
        {formatElapsed(stopwatchElapsed(state, now))}
      </div>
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

export function PomodoroWidget({ widget }: { widget: BuiltinWidget }) {
  const { core } = useApp();
  const config = pomodoroConfig(widget.config);
  const pomo = pomodoroState(widget.state, config);
  const running = pomo.endsAt !== null;
  const now = useTick(running ? "second" : null);
  const remaining = secondsLeft(pomo, now);
  const total = (pomo.phase === "focus" ? config.workMinutes : config.breakMinutes) * 60;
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
      <p className="muted">Sessions done: {pomo.done}</p>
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

/** The alarm: its time, its days, on or off. The core rings it; it needs the app open. */
export function AlarmWidget({ widget }: { widget: BuiltinWidget }) {
  const { core, now } = useApp();
  const config = alarmConfig(widget.config);
  const state = alarmState(widget.state);
  const next = state.on ? nextAlarmAt(config, now()) : null;
  return (
    <div className="alarm">
      <div className="timer__display" data-testid="alarm-time">
        {config.time}
      </div>
      {/* The label is in the tile's title. */}
      <p className="alarm__days muted">{daysLabel(config.days)}</p>
      <label className="check">
        <input type="checkbox" checked={state.on} onChange={(e) => void core.setAlarmOn(widget.id, e.target.checked)} />
        <span>{state.on ? "On" : "Off"}</span>
      </label>
      {/* Secondary: when it rings next, and why it needs the app, on hover or keyboard focus. */}
      <p className="alarm__hint muted reveal-host" tabIndex={0} data-testid="alarm-hint">
        Needs the app open
        <span className="reveal">
          {" "}
          · rings while rlx runs, hidden or not
          {next ? ` · next ${new Date(next).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : ""}
        </span>
      </p>
    </div>
  );
}
