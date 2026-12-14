import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { Theme } from "../theme/themes.ts";
import { mirrorInlineStyles } from "./cspStyles.ts";
import { dataInput, keyAction } from "./keys.ts";
import { failureText, type PaneTarget, type TerminalBackend, type TerminalInput } from "./types.ts";
import { xtermTheme } from "./xtermTheme.ts";

/** The view's own font size, before it is fitted to the box (Settings › Appearance changes it). */
export const BASE_FONT = 13;
const MIN_FONT = 7;

/** The terminal's font: a family ("" for the theme's mono) and its size before fitting. */
export interface TerminalFont {
  family: string;
  size: number;
}

/** What the screen around a view can ask of it. */
export interface TerminalHandle {
  /** Sizes the agent's window to fit this view at the base font size: the user asked. */
  fitAgentWindow(): void;
  focus(): void;
}

function monoFont(family = ""): string {
  const mono = getComputedStyle(document.documentElement).getPropertyValue("--rlx-font-mono").trim() || "ui-monospace, Menlo, monospace";
  const chosen = family.trim();
  if (!chosen) return mono;
  // One family name is quoted (it may have spaces); a list is taken as written.
  const named = chosen.includes(",") || /^["']/.test(chosen) ? chosen : JSON.stringify(chosen);
  return `${named}, ${mono}`;
}

/** Queries a program sends its terminal. tmux has answered them already, so xterm.js must not. */
function swallowQueries(term: Terminal) {
  const csi = [{ final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" }, { final: "n" }, { prefix: "?", final: "n" }, { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, { prefix: ">", final: "q" }, { prefix: "?", final: "u" }];
  for (const id of csi) term.parser.registerCsiHandler(id, () => true);
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
  for (const osc of [4, 10, 11, 12]) term.parser.registerOscHandler(osc, (data) => data.split(";").includes("?"));
}

/**
 * One agent's pane: its real screen, its live output, and every key typed into it (F12 gives
 * focus back to the app). The terminal is exactly the pane's size; the font shrinks to fit the
 * box, and the agent's window is never resized for it.
 */
export function TerminalView({
  label,
  target,
  backend,
  theme,
  active,
  handle,
  font,
}: {
  label: string;
  target: PaneTarget;
  backend: TerminalBackend;
  theme: Theme;
  /** The font, applied live; the theme's mono at BASE_FONT when absent. */
  font?: TerminalFont;
  /** Shown; a hidden view keeps its stream (and its scrollback). */
  active: boolean;
  handle?: Ref<TerminalHandle>;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const webgl = useRef<WebglAddon | null>(null);
  const view = useRef<number | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(true);
  const fitRef = useRef<() => void>(() => undefined);
  // A view is one pane on one backend: the screen keys it by agent, so these never change.
  const fixed = useRef({ backend, target, theme });
  const base = useRef(font?.size ?? BASE_FONT);
  const family = useRef(font?.family ?? "");

  useImperativeHandle(handle, () => ({
    fitAgentWindow() {
      const t = term.current;
      const box = frame.current;
      const screen = host.current?.querySelector<HTMLElement>(".xterm-screen");
      if (!t || !box || !screen || view.current === null || !t.cols) return;
      const scale = base.current / (t.options.fontSize ?? base.current);
      const cellW = (screen.clientWidth / t.cols) * scale;
      const cellH = (screen.clientHeight / t.rows) * scale;
      if (!cellW || !cellH) return;
      const cols = Math.max(20, Math.floor(box.clientWidth / cellW));
      const rows = Math.max(6, Math.floor(box.clientHeight / cellH));
      void backend.resize(view.current, cols, rows).catch((error: unknown) => setEnded(failureText(error)));
    },
    focus() {
      term.current?.focus();
    },
  }), [backend]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const { backend: io, target: pane, theme: initialTheme } = fixed.current;
    const t = new Terminal({
      allowProposedApi: true,
      scrollback: 5000,
      fontFamily: monoFont(family.current),
      fontSize: base.current,
      theme: xtermTheme(initialTheme),
      cursorBlink: false,
      cursorInactiveStyle: "outline",
      drawBoldTextInBrightColors: false,
      rescaleOverlappingGlyphs: true,
    });
    term.current = t;
    if (frame.current) frame.current.dataset.font = t.options.fontFamily;
    const unmirror = mirrorInlineStyles(element);
    t.loadAddon(new Unicode11Addon());
    t.unicode.activeVersion = "11";
    t.open(element);
    swallowQueries(t);

    let closed = false;
    let early = 0; // output written before the view's id came back
    const send = (input: TerminalInput) => {
      if (view.current !== null) void io.write(view.current, input).catch(() => undefined);
    };
    t.attachCustomKeyEventHandler((ev) => {
      const action = keyAction(ev);
      if (action.kind === "text") return true;
      if (action.kind === "app") return false;
      if (ev.type === "keydown") {
        ev.preventDefault();
        ev.stopPropagation();
        if (action.kind === "escape") {
          t.blur();
          frame.current?.focus();
        } else {
          send({ kind: "key", name: action.name });
        }
      }
      return false;
    });
    const data = t.onData((d) => {
      const input = dataInput(d);
      if (input) send(input);
    });
    const binary = t.onBinary((d) => send({ kind: "bytes", data: Array.from(d, (c) => c.charCodeAt(0) & 0xff) }));
    const onPaste = (ev: ClipboardEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      const text = ev.clipboardData?.getData("text/plain") ?? "";
      if (text) send({ kind: "paste", data: text });
    };
    element.addEventListener("paste", onPaste, true);

    const write = (chunk: string, count: boolean) => {
      t.write(chunk, () => {
        if (!count) return;
        if (view.current === null) early += chunk.length;
        else io.ack(view.current, chunk.length);
      });
    };
    io
      .open(pane, (event) => {
        if (closed) return;
        if (event.kind === "screen") {
          t.reset();
          t.resize(event.cols, event.rows);
          write(event.data, false);
          setWaiting(false);
          requestAnimationFrame(() => fitRef.current());
        } else if (event.kind === "output") {
          write(event.data, true);
        } else {
          setEnded(event.reason || "The pane is gone.");
        }
      })
      .then((id) => {
        if (closed) {
          void io.close(id);
          return;
        }
        view.current = id;
        if (early) io.ack(id, early);
      })
      .catch((error: unknown) => {
        if (!closed) setEnded(failureText(error));
      });

    return () => {
      closed = true;
      element.removeEventListener("paste", onPaste, true);
      data.dispose();
      binary.dispose();
      if (view.current !== null) void io.close(view.current);
      view.current = null;
      term.current = null;
      webgl.current = null;
      t.dispose();
      unmirror();
    };
  }, []);

  // WebGL draws the shown view only: a context each for every open view would cost memory
  // (and WebKit caps live contexts). A hidden view keeps its stream and buffer, and draws
  // nothing; shown again, it gets a context back. Without WebGL, xterm.js draws with the DOM.
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    if (active && !webgl.current) {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          addon.dispose();
          if (webgl.current === addon) webgl.current = null;
        });
        t.loadAddon(addon);
        webgl.current = addon;
      } catch {
        // No WebGL here: the DOM renderer draws.
      }
    } else if (!active && webgl.current) {
      webgl.current.dispose();
      webgl.current = null;
    }
  }, [active]);

  useEffect(() => {
    if (term.current) term.current.options.theme = xtermTheme(theme);
  }, [theme]);

  // The font fits the pane's columns and rows into the box; the pane keeps its size.
  useEffect(() => {
    const box = frame.current;
    fitRef.current = () => {
      const t = term.current;
      const screen = host.current?.querySelector<HTMLElement>(".xterm-screen");
      if (!t || !box || !screen || !screen.clientWidth || !screen.clientHeight) return;
      for (let pass = 0; pass < 2; pass += 1) {
        const size = t.options.fontSize ?? base.current;
        const scale = Math.min(box.clientWidth / screen.clientWidth, box.clientHeight / screen.clientHeight);
        const next = Math.max(Math.min(MIN_FONT, base.current), Math.min(base.current, Math.floor(size * scale * 2) / 2));
        if (next === size) break;
        t.options.fontSize = next;
      }
    };
    if (!box || typeof ResizeObserver === "undefined") return;
    let frameId = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => fitRef.current());
    });
    observer.observe(box);
    return () => {
      cancelAnimationFrame(frameId);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (active) requestAnimationFrame(() => fitRef.current());
  }, [active]);

  // A new font from Settings: start again from its size, then fit the box.
  const fontFamily = font?.family ?? "";
  const fontSize = font?.size ?? BASE_FONT;
  useEffect(() => {
    if (base.current === fontSize && family.current === fontFamily) return;
    base.current = fontSize;
    family.current = fontFamily;
    const t = term.current;
    if (!t) return;
    t.options.fontFamily = monoFont(fontFamily);
    t.options.fontSize = fontSize;
    if (frame.current) frame.current.dataset.font = t.options.fontFamily;
    requestAnimationFrame(() => fitRef.current());
  }, [fontFamily, fontSize]);

  return (
    <div
      ref={frame}
      className="term-view"
      hidden={!active}
      tabIndex={0}
      role="group"
      aria-label={`${label} terminal. Enter to type; F12 to leave.`}
      data-testid="terminal-view"
      onKeyDown={(ev) => {
        if (ev.target === frame.current && ev.key === "Enter") {
          ev.preventDefault();
          term.current?.focus();
        }
      }}
      onMouseDown={(ev) => {
        if (ev.target === frame.current) term.current?.focus();
      }}
    >
      <div ref={host} className="term-view__screen" />
      {waiting && !ended ? <p className="term-view__note muted">Connecting…</p> : null}
      {ended ? (
        <p className="term-view__note" role="status">
          {ended}
        </p>
      ) : null}
    </div>
  );
}
