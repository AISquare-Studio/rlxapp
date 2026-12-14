/**
 * The terminal's colours from the current theme's tokens (src/theme/themes.ts), not fixed
 * ones: the ground, the text, the cursor and selection, and the 16 ANSI colours. A program's
 * own 256-colour and true-colour output is drawn as it asked.
 */
import type { ITheme } from "@xterm/xterm";
import type { Theme } from "../theme/themes.ts";

function rgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #RRGGBB colour: ${hex}`);
  return [parseInt(m[1] ?? "0", 16), parseInt(m[2] ?? "0", 16), parseInt(m[3] ?? "0", 16)];
}

/** `a` moved toward `b` by `t` (0..1). */
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return `#${[0, 1, 2]
    .map((i) => Math.round((x[i] ?? 0) * (1 - t) + (y[i] ?? 0) * t).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
}

/** xterm.js's theme for an app theme. Bright colours move toward the text colour. */
export function xtermTheme(theme: Theme): ITheme {
  const t = theme.tokens;
  const { muted } = theme.ui;
  const bright = (c: string) => mix(c, t.foreground, 0.25);
  const magenta = mix(t.primary, t.error, 0.5);
  const black = theme.dark ? t.panel : t.foreground;
  const white = theme.dark ? mix(t.foreground, muted, 0.5) : t.panel;
  return {
    background: t.background,
    foreground: t.foreground,
    cursor: t.primary,
    cursorAccent: t.background,
    selectionBackground: `${t.primary}4D`,
    selectionInactiveBackground: `${muted}33`,
    scrollbarSliderBackground: `${muted}33`,
    scrollbarSliderHoverBackground: `${muted}55`,
    scrollbarSliderActiveBackground: `${muted}77`,
    black,
    red: t.error,
    green: t.success,
    yellow: t.warning,
    blue: t.primary,
    magenta,
    cyan: t.accent,
    white,
    brightBlack: muted,
    brightRed: bright(t.error),
    brightGreen: bright(t.success),
    brightYellow: bright(t.warning),
    brightBlue: bright(t.primary),
    brightMagenta: bright(magenta),
    brightCyan: bright(t.accent),
    brightWhite: theme.dark ? t.foreground : t.background,
  };
}
