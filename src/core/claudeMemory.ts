/**
 * The per-space "Let Claude Code keep its own memory" switch, backed by the PROTECTED settings key
 * `policy.claude_memory` (hub ruling + rlxd #68). Default OFF: rlxd turns Claude Code's auto-memory
 * off for the runs it starts for a space unless the space is listed "on" here. The app's own
 * continuity is rlx's memory of what matters, not Claude Code's.
 *
 * Only a paired app device (the gate) may change the key, both to turn it on and off; every other
 * surface gets `not_gate`. This module is the app's view of the key: its words and the small pure
 * helpers the core, the screen and the fake engine share. The space id it reads and writes is the
 * engine's current-space id (`Engine.space()`), carried on core state — never a constant here, so
 * it always matches what rlxd keys by. It never writes any other `policy.*` key.
 */
import type { ClaudeMemoryValue, PolicyChange, SettingsActor } from "../engine/types.ts";
import { changedBy, isOwnChange } from "./routing.ts";

/** The one protected key this switch reads and writes. Never any other `policy.*` key. */
export const CLAUDE_MEMORY_KEY = "policy.claude_memory" as const;

/** The switch's label, its Why reveal, the one-line note turning it on, and the locked lines — shared by the screen and its tests. */
export const CLAUDE_MEMORY_LABEL = "Let Claude Code keep its own memory";
export const CLAUDE_MEMORY_WHY =
  "When this is off, Claude Code doesn't keep its own memory for runs here, and erase can remove everything. rlx keeps its own memory of what matters.";
export const CLAUDE_MEMORY_ON_NOTE = "Erase will then say Claude Code's memory may remain.";
export const CLAUDE_MEMORY_LOCKED = "Pair this device to change it";
/** Shown, with the switch disabled, when the engine hasn't named the current space yet: nothing is written. */
export const CLAUDE_MEMORY_UNKNOWN_SPACE = "This space isn't known yet";

/** Whether a space keeps Claude Code's own memory. An absent space is off (the default). */
export function memoryOn(value: ClaudeMemoryValue, space: string): boolean {
  return value.spaces[space] === "on";
}

/**
 * The value a toggle writes: ON adds the space entry (`"on"`), OFF deletes it. Other spaces, and
 * later changes to them, stay as they are.
 */
export function withMemory(value: ClaudeMemoryValue, space: string, on: boolean): ClaudeMemoryValue {
  const spaces = { ...value.spaces };
  if (on) spaces[space] = "on";
  else delete spaces[space];
  return { spaces };
}

/** Whether a change touched this space's entry (turned it on or off). */
function memoryTouched(change: PolicyChange, space: string): boolean {
  return change.value.spaces[space] !== change.previous.spaces[space];
}

/**
 * The newest change to this space's memory made by someone other than this app (another paired
 * device): the section shows it in one quiet line, vouched-first. Once this app changes it, it goes.
 */
export function externalMemoryChange(changes: PolicyChange[], space: string, self: SettingsActor | null): PolicyChange | undefined {
  const latest = changes.find((change) => memoryTouched(change, space));
  return latest && !isOwnChange(latest.by, self) ? latest : undefined;
}

/** "Changed on Desk PC", the same vouched-first line as a routing change made elsewhere (#44). */
export { changedBy as memoryChangedBy };
