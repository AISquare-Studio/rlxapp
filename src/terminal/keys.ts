/**
 * Keys while a terminal has focus: every key goes to the agent, except one (F12, as in rlx's
 * TUI), which hands focus back to the app. Keys are sent by tmux key name, so tmux encodes
 * them as the pane's modes need; plain characters are left to xterm.js (so IME and dead keys
 * work) and arrive as text. ⌘ shortcuts stay the app's (copy, paste): a terminal program
 * never sees ⌘ in any macOS terminal either.
 */
import type { TerminalInput } from "./types.ts";

/** The one key the terminal doesn't take. */
export const ESCAPE_KEY = "F12";

export type KeyAction =
  /** F12: focus back to the app. */
  | { kind: "escape" }
  /** A key sent by its tmux name. */
  | { kind: "key"; name: string }
  /** Left to xterm.js: a character it turns into text, or a modifier alone. */
  | { kind: "text" }
  /** Not the agent's: an app shortcut (⌘ on macOS). */
  | { kind: "app" };

/** The parts of a KeyboardEvent the mapping reads. */
export interface KeyLike {
  type: string;
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

const NAMED: Record<string, string> = {
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "BSpace",
  Escape: "Escape",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PPage",
  PageDown: "NPage",
  Insert: "IC",
  Delete: "DC",
};

/** macOS, where Option types characters (Option+L is @ on a German layout); elsewhere Alt is Meta. */
const MAC_OS = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);

/** The character a key's physical position types without modifiers (Option on macOS changes `key`). */
function baseChar(ev: KeyLike): string | null {
  const letter = /^Key([A-Z])$/.exec(ev.code);
  if (letter?.[1]) return ev.shiftKey ? letter[1] : letter[1].toLowerCase();
  const digit = /^Digit([0-9])$/.exec(ev.code);
  if (digit?.[1]) return digit[1];
  return ev.key.length === 1 ? ev.key : null;
}

/** What a key event does in the terminal. `mac`: Option may type a character (see below). */
export function keyAction(ev: KeyLike, mac = MAC_OS): KeyAction {
  if (ev.isComposing || ev.key === "Dead" || ev.key === "Process" || ev.key === "Unidentified") return { kind: "text" };
  if (ev.key === ESCAPE_KEY && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) return { kind: "escape" };
  if (ev.metaKey) return { kind: "app" };
  const mods = `${ev.ctrlKey ? "C-" : ""}${ev.altKey ? "M-" : ""}`;
  const named = NAMED[ev.key];
  if (named) {
    if (ev.key === "Tab" && ev.shiftKey && !mods) return { kind: "key", name: "BTab" };
    return { kind: "key", name: `${mods}${ev.shiftKey ? "S-" : ""}${named}` };
  }
  const fn = /^F([1-9]|1[0-2])$/.exec(ev.key);
  if (fn) return { kind: "key", name: `${mods}${ev.shiftKey ? "S-" : ""}${ev.key}` };
  if (ev.key === " " && ev.ctrlKey) return { kind: "key", name: `${mods}Space` };
  if (ev.ctrlKey || ev.altKey) {
    const char = baseChar(ev);
    // Ctrl+Alt with a printable key that isn't a letter is AltGr typing a character.
    if (ev.ctrlKey && ev.altKey && ev.key.length === 1 && !/^Key[A-Z]$/.test(ev.code)) return { kind: "text" };
    // macOS: Option typing an ASCII character its key doesn't show is that character (a
    // German layout's @ [ ] { } | \). Option with a key that types anything else (∂) is Meta.
    if (mac && ev.altKey && !ev.ctrlKey && /^[\x20-\x7e]$/.test(ev.key) && ev.key !== char) return { kind: "text" };
    if (char && /^[\x21-\x7e]$/.test(char)) return { kind: "key", name: `${mods}${ev.ctrlKey ? char.toLowerCase() : char}` };
    if (ev.key === " ") return { kind: "key", name: `${mods}Space` };
  }
  return { kind: "text" };
}

/**
 * What xterm.js's own data becomes. Text is the user's; so are mouse reports (the program
 * asked for the mouse). Anything else starting with ESC is xterm answering a query the
 * program sent (a cursor report, device attributes, focus): tmux already answered those, so
 * they are dropped, or the agent would see them as typed input.
 */
export function dataInput(data: string): TerminalInput | null {
  const esc = String.fromCharCode(27);
  if (!data.includes(esc)) return data ? { kind: "text", data } : null;
  const sgrMouse = data.startsWith(`${esc}[<`) && /^\d+;\d+;\d+[Mm]$/.test(data.slice(3));
  const x10Mouse = data.startsWith(`${esc}[M`) && data.length === 6;
  return sgrMouse || x10Mouse ? { kind: "text", data } : null;
}
