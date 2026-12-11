import { describe, expect, it } from "vitest";
import { dataInput, keyAction, type KeyLike } from "./keys.ts";

const key = (k: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  type: "keydown",
  key: k,
  code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : "",
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...extra,
});

describe("keys go to the agent by tmux key name", () => {
  it.each([
    [key("Enter"), "Enter"],
    [key("Enter", { shiftKey: true }), "S-Enter"],
    [key("Enter", { altKey: true }), "M-Enter"],
    [key("Tab"), "Tab"],
    [key("Tab", { shiftKey: true }), "BTab"],
    [key("Escape"), "Escape"],
    [key("Backspace"), "BSpace"],
    [key("ArrowUp"), "Up"],
    [key("ArrowLeft", { altKey: true }), "M-Left"],
    [key("PageDown"), "NPage"],
    [key("Delete"), "DC"],
    [key("F5"), "F5"],
    [key("F12", { shiftKey: true }), "S-F12"],
    [key("c", { ctrlKey: true }), "C-c"],
    [key(" ", { ctrlKey: true, code: "Space" }), "C-Space"],
    // Option on macOS changes `key` (∂); the physical key says which letter.
    [key("∂", { altKey: true, code: "KeyD" }), "M-d"],
    [key("a", { ctrlKey: true, altKey: true, code: "KeyA" }), "C-M-a"],
  ])("%o → %s", (ev, name) => {
    expect(keyAction(ev)).toEqual({ kind: "key", name });
  });

  it("leaves characters to the terminal, so they arrive as text (IME and dead keys too)", () => {
    expect(keyAction(key("a"))).toEqual({ kind: "text" });
    expect(keyAction(key("A", { shiftKey: true }))).toEqual({ kind: "text" });
    expect(keyAction(key("Dead"))).toEqual({ kind: "text" });
    expect(keyAction(key("x", { isComposing: true }))).toEqual({ kind: "text" });
    // AltGr (Ctrl+Alt) typing a character that isn't a letter.
    expect(keyAction(key("@", { ctrlKey: true, altKey: true, code: "Digit2" }))).toEqual({ kind: "text" });
  });

  it("types what Option types on macOS when it is ASCII (non-US layouts), and is Meta otherwise", () => {
    const mac = true;
    // German layout: Option+L is @, Option+5 is [, Option+7 is |, Option+Shift+7 is \.
    expect(keyAction(key("@", { altKey: true, code: "KeyL" }), mac)).toEqual({ kind: "text" });
    expect(keyAction(key("[", { altKey: true, code: "Digit5" }), mac)).toEqual({ kind: "text" });
    expect(keyAction(key("|", { altKey: true, code: "Digit7" }), mac)).toEqual({ kind: "text" });
    expect(keyAction(key("\\", { altKey: true, shiftKey: true, code: "Digit7" }), mac)).toEqual({ kind: "text" });
    // A character that isn't ASCII (US layout: Option+D is ∂), or the key's own: Meta.
    expect(keyAction(key("∂", { altKey: true, code: "KeyD" }), mac)).toEqual({ kind: "key", name: "M-d" });
    expect(keyAction(key("d", { altKey: true, code: "KeyD" }), mac)).toEqual({ kind: "key", name: "M-d" });
    // Elsewhere Alt is Meta.
    expect(keyAction(key("@", { altKey: true, code: "KeyL" }), false)).toEqual({ kind: "key", name: "M-l" });
  });

  it("keeps F12 for the app, and ⌘ shortcuts", () => {
    expect(keyAction(key("F12"))).toEqual({ kind: "escape" });
    expect(keyAction(key("c", { metaKey: true }))).toEqual({ kind: "app" });
  });
});

describe("what xterm.js produces itself", () => {
  it("passes typed text and mouse reports, and drops replies to the program's queries", () => {
    expect(dataInput("héllo")).toEqual({ kind: "text", data: "héllo" });
    expect(dataInput("\x1b[<0;10;5M")).toEqual({ kind: "text", data: "\x1b[<0;10;5M" });
    expect(dataInput("\x1b[M !!")).toEqual({ kind: "text", data: "\x1b[M !!" });
    const replies = ["\x1b[12;40R", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[I", "\x1b[O", "\x1b]11;rgb:0808/0909/0b0b\x1b\\"];
    expect(replies.map(dataInput)).toEqual(replies.map(() => null));
    expect(dataInput("")).toBeNull();
  });
});
