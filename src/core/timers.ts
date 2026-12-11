/**
 * The time widgets' state (architecture "Dashboards"): kept in the store with each widget, so it
 * survives a dashboard switch, a hidden window and a restart. Everything is computed from
 * timestamps, never from counting ticks: a running countdown stores when it ends, a paused one
 * what is left; a running stopwatch when it last started, plus what it had counted before. The
 * catalog's state schemas (./dashboards/catalog.json) are these shapes.
 */

export interface TimerState {
  /** When it ends (epoch ms) while running; null while paused or stopped. */
  endsAt: number | null;
  /** What is left while paused. */
  remainingSec: number;
}

export type TimerAction = { type: "start" } | { type: "pause" } | { type: "reset" };

export interface StopwatchState {
  /** When it last started (epoch ms) while running; null while paused. */
  startedAt: number | null;
  /** What it counted before it last started. */
  elapsedMs: number;
}

export type StopwatchAction = { type: "start" } | { type: "pause" } | { type: "reset" };

export interface PomodoroState {
  phase: "focus" | "break";
  endsAt: number | null;
  remainingSec: number;
  /** Focus sessions finished. */
  done: number;
}

export type PomodoroAction = { type: "start" } | { type: "pause" } | { type: "reset" };

export interface PomodoroConfig {
  workMinutes: number;
  breakMinutes: number;
}

export interface AlarmConfig {
  /** "07:30", local time. */
  time: string;
  label?: string;
  /** mon…sun; none means every day. */
  days: string[];
  sound: boolean;
}

export interface AlarmState {
  on: boolean;
  /** The occurrence it last rang for (epoch ms). */
  lastFiredAt: number | null;
}

export const DEFAULT_TIMER_MIN = 5;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const numOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

// ---- timer ----------------------------------------------------------------------------------

export function timerMinutes(config: Record<string, unknown>): number {
  return Math.max(1, Math.min(180, Math.round(num(config.minutes, DEFAULT_TIMER_MIN))));
}

export function timerState(state: unknown, minutes: number): TimerState {
  if (!isObject(state)) return { endsAt: null, remainingSec: minutes * 60 };
  return { endsAt: numOrNull(state.endsAt), remainingSec: Math.max(0, num(state.remainingSec, minutes * 60)) };
}

/** Seconds left at `now`. */
export function secondsLeft(state: { endsAt: number | null; remainingSec: number }, now: number): number {
  if (state.endsAt === null) return state.remainingSec;
  return Math.max(0, Math.min(state.remainingSec, Math.ceil((state.endsAt - now) / 1000)));
}

/** The timer after `action`, at `now`. */
export function nextTimer(state: TimerState, action: TimerAction, now: number, minutes: number): TimerState {
  switch (action.type) {
    case "start":
      return state.endsAt !== null || state.remainingSec <= 0 ? state : { ...state, endsAt: now + state.remainingSec * 1000 };
    case "pause":
      return state.endsAt === null ? state : { endsAt: null, remainingSec: secondsLeft(state, now) };
    case "reset":
      return { endsAt: null, remainingSec: minutes * 60 };
  }
}

/** A running timer whose end has come: stopped at zero. */
export function settleTimer(state: TimerState, now: number): { state: TimerState; ended: boolean } {
  if (state.endsAt === null || state.endsAt > now) return { state, ended: false };
  return { state: { endsAt: null, remainingSec: 0 }, ended: true };
}

// ---- stopwatch ------------------------------------------------------------------------------

export function stopwatchState(state: unknown): StopwatchState {
  if (!isObject(state)) return { startedAt: null, elapsedMs: 0 };
  return { startedAt: numOrNull(state.startedAt), elapsedMs: Math.max(0, num(state.elapsedMs, 0)) };
}

export function stopwatchElapsed(state: StopwatchState, now: number): number {
  return state.elapsedMs + (state.startedAt === null ? 0 : Math.max(0, now - state.startedAt));
}

export function nextStopwatch(state: StopwatchState, action: StopwatchAction, now: number): StopwatchState {
  switch (action.type) {
    case "start":
      return state.startedAt !== null ? state : { ...state, startedAt: now };
    case "pause":
      return state.startedAt === null ? state : { startedAt: null, elapsedMs: stopwatchElapsed(state, now) };
    case "reset":
      return { startedAt: null, elapsedMs: 0 };
  }
}

// ---- pomodoro -------------------------------------------------------------------------------

export function pomodoroConfig(config: Record<string, unknown>): PomodoroConfig {
  return { workMinutes: Math.max(1, Math.round(num(config.workMinutes, 25))), breakMinutes: Math.max(1, Math.round(num(config.breakMinutes, 5))) };
}

export function freshPomodoro(config: PomodoroConfig, done = 0): PomodoroState {
  return { phase: "focus", endsAt: null, remainingSec: config.workMinutes * 60, done };
}

export function pomodoroState(state: unknown, config: PomodoroConfig): PomodoroState {
  if (!isObject(state)) return freshPomodoro(config);
  const phase = state.phase === "break" ? "break" : "focus";
  const full = (phase === "focus" ? config.workMinutes : config.breakMinutes) * 60;
  return { phase, endsAt: numOrNull(state.endsAt), remainingSec: Math.max(0, num(state.remainingSec, full)), done: Math.max(0, Math.round(num(state.done, 0))) };
}

/** The pomodoro after `action`, at `now`. */
export function nextPomodoro(state: PomodoroState, action: PomodoroAction, now: number, config: PomodoroConfig): PomodoroState {
  switch (action.type) {
    case "start":
      return state.endsAt !== null ? state : { ...state, endsAt: now + state.remainingSec * 1000 };
    case "pause":
      return state.endsAt === null ? state : { ...state, endsAt: null, remainingSec: secondsLeft(state, now) };
    case "reset":
      return freshPomodoro(config, state.done);
  }
}

/**
 * The pomodoro at `now`, from its timestamps: a focus session that ended started its break when
 * it ended (and counts); a break that ended stops it, ready to focus. `ended` lists the phases
 * that ended, in order, however long the app was away.
 */
export function settlePomodoro(state: PomodoroState, now: number, config: PomodoroConfig): { state: PomodoroState; ended: ("focus" | "break")[] } {
  let current = state;
  const ended: ("focus" | "break")[] = [];
  while (current.endsAt !== null && current.endsAt <= now) {
    ended.push(current.phase);
    current =
      current.phase === "focus"
        ? { phase: "break", endsAt: current.endsAt + config.breakMinutes * 60_000, remainingSec: config.breakMinutes * 60, done: current.done + 1 }
        : freshPomodoro(config, current.done);
  }
  return { state: current, ended };
}

// ---- alarm ----------------------------------------------------------------------------------

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export function alarmConfig(config: Record<string, unknown>): AlarmConfig {
  const time = typeof config.time === "string" && /^\d\d:\d\d$/.test(config.time) ? config.time : "09:00";
  const days = Array.isArray(config.days) ? config.days.filter((d): d is string => typeof d === "string") : [];
  const out: AlarmConfig = { time, days, sound: config.sound !== false };
  if (typeof config.label === "string" && config.label) out.label = config.label;
  return out;
}

export function alarmState(state: unknown): AlarmState {
  if (!isObject(state)) return { on: true, lastFiredAt: null };
  return { on: state.on !== false, lastFiredAt: numOrNull(state.lastFiredAt) };
}

/** The alarm's first occurrence after `after` (epoch ms), in local time, on one of its days. */
export function nextAlarmAt(config: AlarmConfig, after: number): number {
  const [hours, minutes] = config.time.split(":").map(Number) as [number, number];
  const days = new Set(config.days);
  const start = new Date(after);
  for (let add = 0; add <= 8; add += 1) {
    const at = new Date(start.getFullYear(), start.getMonth(), start.getDate() + add, hours, minutes, 0, 0);
    if (at.getTime() <= after) continue;
    if (days.size === 0 || days.has(DAYS[at.getDay()] as string)) return at.getTime();
  }
  // Unreachable with a valid config: every week has each day.
  return after + 7 * 86_400_000;
}
