/**
 * The built-in configs and states both stores check the same way (./catalog.ts and
 * src-tauri/src/dashboards/catalog.rs). ./fixtures/configs.json is these with the TS answers
 * (the errors, or the config with its defaults); parity.test.ts keeps it current and the Rust
 * tests hold the port to it.
 */
export interface ConfigCase {
  name: string;
  type: string;
  /** Which check: a config (with defaults filled) or a state. */
  check: "config" | "state";
  /** Absent means the op left it out. */
  value?: unknown;
}

const c = (name: string, type: string, value?: unknown): ConfigCase => (value === undefined ? { name, type, check: "config" } : { name, type, check: "config", value });
const s = (name: string, type: string, value: unknown): ConfigCase => ({ name, type, check: "state", value });

export function configCases(): ConfigCase[] {
  return [
    c("clock, no config", "clock"),
    c("clock, empty", "clock", {}),
    c("clock, 12-hour", "clock", { hour12: true }),
    c("clock, second zone", "clock", { zone: "Europe/London", zoneLabel: "London" }),
    c("clock, three-part zone", "clock", { zone: "America/Argentina/Buenos_Aires" }),
    c("clock, Etc/GMT+5", "clock", { zone: "Etc/GMT+5" }),
    c("clock, UTC", "clock", { zone: "UTC" }),
    c("clock, a zone with a space", "clock", { zone: "Europe/New York" }),
    c("clock, a zone of four parts", "clock", { zone: "a/b/c/d" }),
    c("clock, an empty zone", "clock", { zone: "" }),
    c("clock, a zone of 65", "clock", { zone: `A${"a".repeat(64)}` }),
    c("clock, hour12 as text", "clock", { hour12: "yes" }),
    c("clock, hour12 null", "clock", { hour12: null }),
    c("clock, unknown key", "clock", { seconds: true }),
    c("clock, config is a list", "clock", []),
    c("clock, config is null", "clock", null),
    c("clock, label with markup", "clock", { zoneLabel: "<b>x</b>" }),
    c("clock, label with a newline", "clock", { zoneLabel: "a\nb" }),
    c("clock, label of 24 emoji", "clock", { zoneLabel: "🙂".repeat(24) }),
    c("clock, label of 25", "clock", { zoneLabel: "x".repeat(25) }),
    c("clock, label javascript:", "clock", { zoneLabel: "javascript:x" }),
    c("timer, no config", "timer"),
    c("timer, 1 minute", "timer", { minutes: 1 }),
    c("timer, 180 minutes", "timer", { minutes: 180 }),
    c("timer, 181 minutes", "timer", { minutes: 181 }),
    c("timer, 0 minutes", "timer", { minutes: 0 }),
    c("timer, 2.5 minutes", "timer", { minutes: 2.5 }),
    c("timer, 10.0 minutes", "timer", JSON.parse('{"minutes": 10.0}') as unknown),
    c("timer, minutes as text", "timer", { minutes: "5" }),
    c("timer, two errors", "timer", { minutes: -1, extra: 1 }),
    c("stopwatch, no config", "stopwatch"),
    c("stopwatch, a key", "stopwatch", { laps: true }),
    c("pomodoro, defaults", "pomodoro", {}),
    c("pomodoro, 50 and 10", "pomodoro", { workMinutes: 50, breakMinutes: 10 }),
    c("pomodoro, break 61", "pomodoro", { breakMinutes: 61 }),
    c("pomodoro, work 0", "pomodoro", { workMinutes: 0 }),
    c("alarm, no config", "alarm"),
    c("alarm, a time", "alarm", { time: "07:30" }),
    c("alarm, everything", "alarm", { time: "23:59", label: "Stand-up", days: ["mon", "tue", "wed", "thu", "fri"], sound: false }),
    c("alarm, 24:00", "alarm", { time: "24:00" }),
    c("alarm, 7:30", "alarm", { time: "7:30" }),
    c("alarm, 07:60", "alarm", { time: "07:60" }),
    c("alarm, a time as a number", "alarm", { time: 730 }),
    c("alarm, an empty label", "alarm", { time: "07:30", label: "" }),
    c("alarm, a label of 61", "alarm", { time: "07:30", label: "x".repeat(61) }),
    c("alarm, a label with a less-than", "alarm", { time: "07:30", label: "Stand-up < 5 min" }),
    c("alarm, a day twice", "alarm", { time: "07:30", days: ["mon", "mon"] }),
    c("alarm, a day misspelt", "alarm", { time: "07:30", days: ["monday"] }),
    c("alarm, eight days", "alarm", { time: "07:30", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "mon"] }),
    c("alarm, days as text", "alarm", { time: "07:30", days: "mon" }),
    c("alarm, a day as a number", "alarm", { time: "07:30", days: [1] }),
    c("alarm, sound as text", "alarm", { time: "07:30", sound: "on" }),
    c("an unknown type", "weather", {}),
    s("timer, fresh", "timer", null),
    s("timer, running", "timer", { endsAt: 1_765_000_000_000, remainingSec: 300 }),
    s("timer, paused", "timer", { endsAt: null, remainingSec: 42 }),
    s("timer, negative", "timer", { endsAt: null, remainingSec: -1 }),
    s("timer, over 3 hours", "timer", { endsAt: null, remainingSec: 10801 }),
    s("timer, endsAt as text", "timer", { endsAt: "soon", remainingSec: 1 }),
    s("timer, missing remainingSec", "timer", { endsAt: null }),
    s("timer, a fraction", "timer", { endsAt: 1.5, remainingSec: 1 }),
    s("timer, a list", "timer", []),
    s("stopwatch, running", "stopwatch", { startedAt: 1_765_000_000_000, elapsedMs: 1234 }),
    s("stopwatch, paused", "stopwatch", { startedAt: null, elapsedMs: 0 }),
    s("stopwatch, an extra key", "stopwatch", { startedAt: null, elapsedMs: 0, laps: [] }),
    s("pomodoro, a break", "pomodoro", { phase: "break", endsAt: null, remainingSec: 300, done: 2 }),
    s("pomodoro, a nap", "pomodoro", { phase: "nap", endsAt: null, remainingSec: 300, done: 2 }),
    s("alarm, on", "alarm", { on: true, lastFiredAt: null }),
    s("alarm, on as text", "alarm", { on: "yes", lastFiredAt: null }),
    s("clock, null", "clock", null),
    s("clock, something", "clock", { x: 1 }),
  ];
}
