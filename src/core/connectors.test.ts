import { describe, expect, it } from "vitest";
import { CONNECTORS } from "../engine/fake/data.ts";
import { DEFAULT_SETTINGS } from "../state/model.ts";
import { GMAIL, GOOGLE_CALENDAR, GOOGLE_DRIVE, LINEAR, SLACK, connectorId, connectorLabel, isConnectorId } from "./connectors.ts";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "./widgetExamples.ts";

const sources = import.meta.glob<string>("/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
const code = Object.entries(sources).filter(([path]) => !/\.test\.tsx?$/.test(path));

describe("connector ids: one spelling everywhere", () => {
  it("stores the claude.ai server name in the widgets' specs and the engine's connectors", () => {
    const specs = [OPEN_PRS_SPEC, ...EXAMPLE_SPECS, ...DEFAULT_SETTINGS.widgets.flatMap((w) => (w.spec ? [w.spec] : []))];
    const stored: [string, string][] = [
      ...specs.flatMap((spec) => (spec.source.kind === "connector" ? [[`spec ${spec.id}`, spec.source.connector] as [string, string]] : [])),
      ...CONNECTORS.map((c) => ["engine connectors", c.id] as [string, string]),
    ];
    expect(stored.length).toBeGreaterThan(10);
    expect(stored.filter(([, id]) => !isConnectorId(id))).toEqual([]);
  });

  it("shows people the name, and reads any spelling back to the id", () => {
    expect(connectorLabel(SLACK)).toBe("Slack");
    expect(connectorLabel(GOOGLE_CALENDAR)).toBe("Google Calendar");
    expect(connectorLabel(GOOGLE_DRIVE)).toBe("Meet transcripts (Google Drive)");
    for (const id of [SLACK, GMAIL, LINEAR, GOOGLE_CALENDAR, GOOGLE_DRIVE]) {
      expect(connectorId(connectorLabel(id))).toBe(id);
      expect(connectorId(id)).toBe(id);
    }
    expect(connectorId("Slack")).toBe(SLACK);
  });

  it("reads ids, names and labels in any case and with stray spaces, and keeps an unknown connector's name", () => {
    for (const spelling of ["slack", " Slack", "SLACK ", "claude.ai slack", "Claude.ai Slack", "  claude.ai   Slack "]) expect(connectorId(spelling)).toBe(SLACK);
    expect(connectorId("meet transcripts (google drive)")).toBe(GOOGLE_DRIVE);
    expect(connectorId("google drive")).toBe(GOOGLE_DRIVE);
    expect(connectorId(" google calendar ")).toBe(GOOGLE_CALENDAR);
    expect(connectorId("Notion")).toBe("claude.ai Notion");
    expect(connectorId(" claude.ai Notion ")).toBe("claude.ai Notion");
  });

  it("spells ids only through the constants, and labels only through connectorLabel", () => {
    const comment = /^\s*(\/\/|\*|\/\*)/;
    const literal = code.flatMap(([path, text]) =>
      path === "/src/core/connectors.ts"
        ? []
        : text
            .split("\n")
            .filter((line) => !comment.test(line) && /["'`]claude\.ai /.test(line))
            .map((line) => `${path}: ${line.trim()}`),
    );
    expect(literal).toEqual([]);
    const stripping = code.filter(([path, text]) => path !== "/src/core/connectors.ts" && /claude\\\.ai/.test(text)).map(([path]) => path);
    expect(stripping).toEqual([]);
  });
});
