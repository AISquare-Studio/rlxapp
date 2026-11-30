/**
 * The Edit form's layout switch: a new layout needs new field mappings, so this proposes them
 * from the preview's data (the first list of records, its text, number, yes/no and link fields).
 * The owner sees the result in the preview before adding; Developer mode can edit the JSON.
 */
import { LAYOUT_KINDS, isFieldPath, safeLink, type FieldPath, type LayoutKind, type SpecLayout } from "../../core/widgetSpec.ts";

interface Shape {
  /** The first list of records, and its fields by kind. */
  list?: { path: FieldPath; text: string[]; numbers: string[]; flags: string[]; links: string[] };
  /** Scalar fields of the data or its first nested record: [path, kind]. */
  scalars: { path: FieldPath; kind: "text" | "number" | "flag" }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shapeOf(data: unknown): Shape {
  const shape: Shape = { scalars: [] };
  const visit = (value: unknown, prefix: string, depth: number) => {
    if (!isRecord(value) || depth > 2) return;
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!isFieldPath(path)) continue;
      if (Array.isArray(child)) {
        const first = child.find(isRecord);
        if (!shape.list && first) {
          const fields = Object.entries(first).filter(([k]) => isFieldPath(k));
          shape.list = {
            path,
            text: fields.filter(([, v]) => typeof v === "string" && !safeLink(v)).map(([k]) => k),
            numbers: fields.filter(([, v]) => typeof v === "number").map(([k]) => k),
            flags: fields.filter(([, v]) => typeof v === "boolean").map(([k]) => k),
            links: fields.filter(([, v]) => safeLink(v)).map(([k]) => k),
          };
        }
      } else if (isRecord(child)) {
        visit(child, path, depth + 1);
      } else if (typeof child === "string" && !safeLink(child)) shape.scalars.push({ path, kind: "text" });
      else if (typeof child === "number") shape.scalars.push({ path, kind: "number" });
      else if (typeof child === "boolean") shape.scalars.push({ path, kind: "flag" });
    }
  };
  visit(data, "", 0);
  return shape;
}

/** "closeDate" → "Close date", "release.owner" → "Owner". */
export function labelFor(path: FieldPath): string {
  const last = path.split(".").at(-1) ?? path;
  const words = last.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 40);
}

/** Mappings for `kind` from `data`, or null when the data has nothing that layout can show. */
export function inferLayout(kind: LayoutKind, data: unknown): SpecLayout | null {
  const { list, scalars } = shapeOf(data);
  const numbers = scalars.filter((s) => s.kind === "number").map((s) => s.path);
  const texts = scalars.filter((s) => s.kind === "text").map((s) => s.path);
  switch (kind) {
    case "list":
      if (!list?.text[0]) return null;
      return { kind, items: list.path, title: list.text[0], ...(list.text[1] ? { subtitle: list.text[1] } : {}), ...(list.links[0] ? { link: list.links[0] } : {}) };
    case "table": {
      if (!list) return null;
      const fields = [...list.text, ...list.numbers].slice(0, 4);
      if (!fields.length) return null;
      return { kind, rows: list.path, columns: fields.map((field) => ({ label: labelFor(field), field })), ...(list.links[0] ? { link: list.links[0] } : {}) };
    }
    case "metric":
      if (!numbers[0]) return null;
      return { kind, value: numbers[0], ...(numbers[1] ? { delta: numbers[1] } : {}), label: labelFor(numbers[0]) };
    case "chart":
      if (!list?.text[0] || !list.numbers[0]) return null;
      return { kind, chart: "bar", points: list.path, x: list.text[0], y: list.numbers[0] };
    case "checklist":
      if (!list?.text[0] || !list.flags[0]) return null;
      return { kind, items: list.path, text: list.text[0], done: list.flags[0] };
    case "text":
      if (!texts[0]) return null;
      return { kind, text: texts[0] };
    case "keyValue": {
      const fields = scalars.slice(0, 6);
      if (!fields.length) return null;
      return { kind, fields: fields.map((s) => ({ label: labelFor(s.path), field: s.path })) };
    }
    case "progress":
      if (numbers.length < 2 || !numbers[0] || !numbers[1]) return null;
      return { kind, value: numbers[0], max: numbers[1], label: labelFor(numbers[0]).toLowerCase() };
  }
}

/** The layouts `data` can be shown as. */
export function layoutsFor(data: unknown): LayoutKind[] {
  return LAYOUT_KINDS.filter((kind) => inferLayout(kind, data) !== null);
}
