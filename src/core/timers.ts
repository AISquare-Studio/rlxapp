/**
 * The timer and pomodoro widgets' state, kept by the core (architecture §5.6): it survives
 * leaving Home, and the core fires their notifications even while the widget is off screen.
 * A running countdown stores when it ends; a paused one stores what is left.
 */

export const DEFAULT_TIMER_SEC = 5 * 60;
export const FOCUS_SEC = 25 * 60;
export const BREAK_SEC = 5 * 60;

export interface TimerState {
  durationSec: number;
  /** When it ends (epoch ms) while running; null while paused or stopped. */
  endsAt: number | null;
  /** What is left while paused. */
  remainingSec: number;
}

export type TimerAction = { type: "start" } | { type: "pause" } | { type: "reset" } | { type: "set"; minutes: number };

export interface PomodoroState {
  phase: "focus" | "break";
  endsAt: number | null;
  remainingSec: number;
  /** Focus sessions finished. */
  done: number;
}

export type PomodoroAction = { type: "start" } | { type: "pause" } | { type: "reset" };

export const NEW_TIMER: TimerState = { durationSec: DEFAULT_TIMER_SEC, endsAt: null, remainingSec: DEFAULT_TIMER_SEC };
export const NEW_POMODORO: PomodoroState = { phase: "focus", endsAt: null, remainingSec: FOCUS_SEC, done: 0 };

/** Seconds left at `now`. */
export function secondsLeft(state: { endsAt: number | null; remainingSec: number }, now: number): number {
  if (state.endsAt === null) return state.remainingSec;
  return Math.max(0, Math.min(state.remainingSec, Math.ceil((state.endsAt - now) / 1000)));
}

/** The timer after `action`, at `now`. */
export function nextTimer(state: TimerState, action: TimerAction, now: number): TimerState {
  switch (action.type) {
    case "start":
      return state.endsAt !== null || state.remainingSec <= 0 ? state : { ...state, endsAt: now + state.remainingSec * 1000 };
    case "pause":
      return state.endsAt === null ? state : { ...state, endsAt: null, remainingSec: secondsLeft(state, now) };
    case "reset":
      return { ...state, endsAt: null, remainingSec: state.durationSec };
    case "set": {
      if (state.endsAt !== null) return state;
      const minutes = Math.max(1, Math.min(180, Math.round(action.minutes) || 1));
      return { durationSec: minutes * 60, endsAt: null, remainingSec: minutes * 60 };
    }
  }
}

/** The pomodoro after `action`, at `now`. */
export function nextPomodoro(state: PomodoroState, action: PomodoroAction, now: number): PomodoroState {
  switch (action.type) {
    case "start":
      return state.endsAt !== null ? state : { ...state, endsAt: now + state.remainingSec * 1000 };
    case "pause":
      return state.endsAt === null ? state : { ...state, endsAt: null, remainingSec: secondsLeft(state, now) };
    case "reset":
      return { ...NEW_POMODORO, done: state.done };
  }
}
