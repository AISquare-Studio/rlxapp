/**
 * What a declarative widget shows, worked out from its spec and whatever its refresh returned.
 * Pure and total: any data (missing, malformed, hostile) gives a view, never an exception, so
 * the renderers only lay out plain strings and numbers. Text is capped; links are https or
 * nothing (`safeLink`); lists are capped so a huge result can't flood Home.
 */
import { readPath, safeLink, type WidgetSpec } from "../../core/widgetSpec.ts";
import { parseMarkdown, type MdBlock } from "./markdown.ts";

export const MAX_ROWS = 20;
export const MAX_POINTS = 31;
const MAX_CELL = 160;

export type WidgetView =
  | { kind: "list"; items: { key: string; title: string; subtitle: string; link: string | null }[] }
  | { kind: "table"; columns: string[]; rows: { key: string; cells: string[]; link: string | null }[] }
  | { kind: "metric"; value: string | null; delta: number | null; label: string; better: "up" | "down" }
  | { kind: "chart"; chart: "line" | "bar"; points: { x: string; y: number }[] }
  | { kind: "checklist"; items: { key: string; text: string; done: boolean }[] }
  | { kind: "text"; blocks: MdBlock[] }
  | { kind: "keyValue"; rows: { label: string; value: string }[] }
  | { kind: "progress"; value: number; max: number; ratio: number; label: string };

/** A value as display text: strings and numbers as they are, booleans as Yes/No, others as nothing. */
export function textOf(value: unknown, max = MAX_CELL): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && Number.isFinite(value)) text = value.toLocaleString();
  else if (typeof value === "boolean") text = value ? "Yes" : "No";
  // Controls, bidi overrides and zero-width characters out: the text reads as what it is.
  // oxlint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function numberOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function listOf(data: unknown, path: string, cap = MAX_ROWS): unknown[] {
  const value = readPath(data, path);
  return Array.isArray(value) ? value.slice(0, cap) : [];
}

function truthy(value: unknown): boolean {
  if (typeof value === "string") return ["true", "yes", "done", "completed", "closed"].includes(value.trim().toLowerCase());
  return value === true || value === 1;
}

/** The view of `data` through `spec`'s layout. */
export function viewOf(spec: WidgetSpec, data: unknown): WidgetView {
  const layout = spec.layout;
  switch (layout.kind) {
    case "list":
      return {
        kind: "list",
        items: listOf(data, layout.items)
          .map((item, i) => ({
            key: String(i),
            title: textOf(readPath(item, layout.title)),
            subtitle: layout.subtitle ? textOf(readPath(item, layout.subtitle)) : "",
            link: layout.link ? safeLink(readPath(item, layout.link)) : null,
          }))
          .filter((item) => item.title !== ""),
      };
    case "table":
      return {
        kind: "table",
        columns: layout.columns.map((c) => textOf(c.label, 40)),
        rows: listOf(data, layout.rows)
          .map((row, i) => ({ key: String(i), cells: layout.columns.map((c) => textOf(readPath(row, c.field))), link: layout.link ? safeLink(readPath(row, layout.link)) : null }))
          .filter((row) => row.cells.some((cell) => cell !== "")),
      };
    case "metric": {
      const value = readPath(data, layout.value);
      const number = numberOf(value);
      const shown = number !== null ? `${number.toLocaleString()}${layout.unit ? ` ${textOf(layout.unit, 12)}` : ""}` : textOf(value, 24);
      return {
        kind: "metric",
        value: shown === "" ? null : shown,
        delta: layout.delta ? numberOf(readPath(data, layout.delta)) : null,
        label: textOf(layout.label ?? "", 40),
        better: layout.better ?? "up",
      };
    }
    case "chart":
      return {
        kind: "chart",
        chart: layout.chart,
        points: listOf(data, layout.points, MAX_POINTS)
          .map((point) => ({ x: textOf(readPath(point, layout.x), 24), y: numberOf(readPath(point, layout.y)) }))
          .filter((p): p is { x: string; y: number } => p.y !== null),
      };
    case "checklist":
      return {
        kind: "checklist",
        items: listOf(data, layout.items)
          .map((item, i) => ({ key: String(i), text: textOf(readPath(item, layout.text)), done: truthy(readPath(item, layout.done)) }))
          .filter((item) => item.text !== ""),
      };
    case "text": {
      const text = readPath(data, layout.text);
      return { kind: "text", blocks: typeof text === "string" ? parseMarkdown(text) : [] };
    }
    case "keyValue":
      return {
        kind: "keyValue",
        rows: layout.fields.map((f) => ({ label: textOf(f.label, 40), value: textOf(readPath(data, f.field)) })).filter((row) => row.value !== ""),
      };
    case "progress": {
      const value = numberOf(readPath(data, layout.value)) ?? 0;
      const max = typeof layout.max === "number" ? layout.max : (numberOf(readPath(data, layout.max)) ?? 0);
      const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
      return { kind: "progress", value, max, ratio, label: textOf(layout.label ?? "", 40) };
    }
  }
}

/** Whether a view has nothing to show, so the widget shows its empty state instead. */
export function isEmptyView(view: WidgetView): boolean {
  switch (view.kind) {
    case "list":
    case "checklist":
      return view.items.length === 0;
    case "table":
      return view.rows.length === 0;
    case "metric":
      return view.value === null;
    case "chart":
      return view.points.length === 0;
    case "text":
      return view.blocks.length === 0;
    case "keyValue":
      return view.rows.length === 0;
    case "progress":
      return view.max <= 0;
  }
}
