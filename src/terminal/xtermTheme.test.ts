import { describe, expect, it } from "vitest";
import { TEXT_CONTRAST, contrast } from "../theme/contrast.ts";
import { RLX_LIGHT_THEME, RLX_THEME, THEMES } from "../theme/themes.ts";
import { mix, xtermTheme } from "./xtermTheme.ts";

const SIXTEEN = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

describe("the terminal's colours come from the theme's tokens", () => {
  it.each(THEMES.map((t) => [t.name, t] as const))("%s", (_name, theme) => {
    const x = xtermTheme(theme);
    const t = theme.tokens;
    expect(x.background).toBe(t.background);
    expect(x.foreground).toBe(t.foreground);
    expect(x.cursor).toBe(t.primary);
    expect(x.cursorAccent).toBe(t.background);
    expect([x.red, x.green, x.yellow, x.blue, x.cyan]).toEqual([t.error, t.success, t.warning, t.primary, t.accent]);
    expect(x.brightBlack).toBe(theme.ui.muted);
    expect(x.brightWhite).toBe(theme.dark ? t.foreground : t.background);
    expect(x.black).toBe(theme.dark ? t.panel : t.foreground);
    // All sixteen are set, as #RRGGBB; the selection is the brand blue, see-through.
    expect(SIXTEEN.filter((name) => !/^#[0-9A-F]{6}$/i.test(x[name] ?? ""))).toEqual([]);
    expect(x.selectionBackground).toBe(`${t.primary}4D`);
    // Text and dim text stay readable on the ground.
    expect(contrast(x.foreground ?? "", x.background ?? "")).toBeGreaterThanOrEqual(TEXT_CONTRAST);
    expect(contrast(x.brightBlack ?? "", x.background ?? "")).toBeGreaterThanOrEqual(TEXT_CONTRAST);
  });

  it("follows the theme, not one fixed terminal palette", () => {
    const dark = xtermTheme(RLX_THEME);
    const light = xtermTheme(RLX_LIGHT_THEME);
    expect(dark.background).not.toBe(light.background);
    expect(dark.foreground).not.toBe(light.foreground);
    expect(dark.red).not.toBe(light.red);
  });

  it("brightens toward the text colour", () => {
    expect(mix("#000000", "#FFFFFF", 0.25)).toBe("#404040");
    expect(mix("#FF0000", "#0000FF", 0.5)).toBe("#800080");
    const x = xtermTheme(RLX_THEME);
    expect(x.brightRed).toBe(mix(RLX_THEME.tokens.error, RLX_THEME.tokens.foreground, 0.25));
  });
});
