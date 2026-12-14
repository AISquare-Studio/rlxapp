/**
 * Declarative widgets (owner decision, 2026-11-26): by default an agent doesn't write code for a
 * widget. It describes one as a spec, and rlx draws it with its own calm components (escaped
 * React in main: no iframe, no widgets webview, no network). (Custom HTML widgets, a separate
 * opt-in, are deprecated: deprecated/src/core/customHtml.ts.)
 *
 * A spec is core data (it rides on its `WidgetInstance`), versioned by `specVersion`. The core
 * accepts one only through `validateSpec`, a strict validator: unknown keys anywhere are
 * rejected, and so is anything that looks like HTML, a script or a style. URLs appear only as
 * source links: the spec's own `link`, and the link field a layout maps from its data; both are
 * https-only and the core opens them after a click (`Core.openLink`).
 */
import type { AccountChoice } from "../engine/types.ts";
import { CLAUDE_AI_PREFIX, isConnectorId, type ConnectorId } from "./connectors.ts";

export const WIDGET_SPEC_VERSION = 1;

/** The eight layouts rlx can draw. */
export const LAYOUT_KINDS = ["list", "table", "metric", "chart", "checklist", "text", "keyValue", "progress"] as const;
export type LayoutKind = (typeof LAYOUT_KINDS)[number];

/** Icons a spec may name: a subset of the app's own icon set (src/ui/Icon.tsx). */
export const WIDGET_ICONS = ["tasks", "inbox", "chat", "board", "bell", "sparkle", "fleet", "home", "info", "send"] as const;
export type WidgetIcon = (typeof WIDGET_ICONS)[number];

/** Refresh intervals the Edit form offers, in minutes. Specs may use any whole number in range. */
export const REFRESH_CHOICES = [5, 15, 30, 60, 240, 1440] as const;
export const MIN_REFRESH_MIN = 5;
export const MAX_REFRESH_MIN = 1440;

/** A dotted path into the data: "items", "cycle.done". Item fields are relative to each item. */
export type FieldPath = string;

export type SpecValue = string | number | boolean | null | SpecValue[] | { [key: string]: SpecValue };
export type SpecInput = { [key: string]: SpecValue };

/**
 * Where the data comes from:
 * - `connector`: one pinned read call (the tool and its fixed input), run by the core as a data
 *   job with no model turn (architecture §8.2's WatchJob, ask H);
 * - `agent`: the output of that agent's latest run;
 * - `pushed`: the latest data the agent that made the widget pushed to it (the agents' tools'
 *   `widget_push_data`), kept with the widget in the store. It has no refresh of its own.
 */
export type SpecSource = { kind: "connector"; connector: ConnectorId; tool: string; input: SpecInput } | { kind: "agent"; agentId: string } | { kind: "pushed" };

export type SpecLayout =
  | { kind: "list"; items: FieldPath; title: FieldPath; subtitle?: FieldPath; link?: FieldPath }
  | { kind: "table"; rows: FieldPath; columns: { label: string; field: FieldPath }[]; link?: FieldPath }
  | { kind: "metric"; value: FieldPath; delta?: FieldPath; label?: string; unit?: string; better?: "up" | "down" }
  | { kind: "chart"; chart: "line" | "bar"; points: FieldPath; x: FieldPath; y: FieldPath }
  | { kind: "checklist"; items: FieldPath; text: FieldPath; done: FieldPath }
  | { kind: "text"; text: FieldPath }
  | { kind: "keyValue"; fields: { label: string; field: FieldPath }[] }
  | { kind: "progress"; value: FieldPath; max: FieldPath | number; label?: string };

export interface WidgetSpec {
  specVersion: typeof WIDGET_SPEC_VERSION;
  id: string;
  title: string;
  icon?: WidgetIcon;
  source: SpecSource;
  /** Required unless the source is `pushed` (then optional, and ignored). */
  refresh?: { everyMin: number };
  /** Loud: a refresh that finds new data fires a notification. Silent: it never does. */
  mode: "silent" | "loud";
  /** Which Claude account its refreshes use; Auto when absent. */
  account?: AccountChoice;
  /** The widget's own source link ("Open in GitHub"): https only, opened by the core. */
  link?: string;
  layout: SpecLayout;
  /** What the widget says when its data has nothing to show. */
  empty: string;
}

export interface SpecError {
  /** Where, as a JSON path: "layout.columns[1].field". */
  path: string;
  message: string;
}

export type SpecResult = { ok: true; spec: WidgetSpec } | { ok: false; errors: SpecError[] };

/** What the core rejects a spec with: the validator's errors, for Developer mode to list. */
export class WidgetSpecError extends Error {
  readonly errors: SpecError[];

  constructor(errors: SpecError[]) {
    super(`The widget description isn't valid: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    this.name = "WidgetSpecError";
    this.errors = errors;
  }
}

// ---- limits ------------------------------------------------------------------------------

export const MAX_SPEC_BYTES = 16 * 1024;
const MAX_TITLE = 80;
const MAX_LABEL = 40;
const MAX_TEXT = 200;
const MAX_INPUT_STRING = 500;
const MAX_INPUT_DEPTH = 4;
const MAX_INPUT_KEYS = 32;
const MAX_COLUMNS = 6;
const MAX_FIELDS = 8;
const MAX_URL = 2048;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const PATH_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/** Names that reach an object's prototype: never a path segment or an input key. */
const PROTO_KEYS = new Set(["__proto__", "prototype", "constructor"]);
/** Keys that ask for markup, code or styling: named in the error, so the author knows why. */
const MARKUP_KEY = /^(html|innerhtml|outerhtml|srcdoc|iframe|script|scripts|js|javascript|code|style|styles|css|stylesheet|class|classname|template|on[a-z]+)$/i;
/** Markup-looking text: a tag, a comment, a doctype or a processing instruction. */
const MARKUP_TEXT = /<\s*[a-z!/?]/i;
/**
 * C0 controls other than tab and newline, DEL, and the invisible characters that can make text
 * read as something else: bidi overrides and isolates, zero-width characters, the BOM.
 */
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/**
 * Whether `text` carries a script URL. Browsers drop tabs, newlines and other controls inside a
 * scheme, so the check runs on the text with every whitespace and control character removed.
 */
export function hasScriptUrl(text: string): boolean {
  // oxlint-disable-next-line no-control-regex
  const squashed = text.replace(/[\s\u0000-\u001f\u007f]+/g, "").toLowerCase();
  return /(?:java|vb|live)script:/.test(squashed) || /^(?:data:[a-z]+\/|file:|blob:|filesystem:)/.test(squashed);
}

/**
 * A link rlx may show and open: an absolute https URL with a host and no credentials. Anything
 * else (javascript:, data:, http:, a relative path) shows as plain text and never opens.
 */
export function safeLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL || value !== value.trim() || CONTROL.test(value) || /\s/.test(value)) return null;
  if (hasScriptUrl(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  return url.href;
}

/** The host a link goes to, shown next to it so the owner sees where it opens. */
export function linkHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// ---- reading data ------------------------------------------------------------------------

/** Whether `path` is a valid field path (dotted names, at most 4 deep, nothing reaching a prototype). */
export function isFieldPath(path: unknown): path is FieldPath {
  if (typeof path !== "string" || path.length > 128) return false;
  const parts = path.split(".");
  return parts.length <= MAX_INPUT_DEPTH && parts.every((p) => PATH_SEGMENT.test(p) && !PROTO_KEYS.has(p));
}

/**
 * The value at `path` in `data`, reading own properties only, or undefined. Never throws, for
 * any data: the renderers feed it whatever a refresh returned.
 */
export function readPath(data: unknown, path: FieldPath): unknown {
  if (!isFieldPath(path)) return undefined;
  let current: unknown = data;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    try {
      if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
      current = (current as Record<string, unknown>)[part];
    } catch {
      return undefined;
    }
  }
  return current;
}

/** Every https link a spec's layout maps from `data`: the only data URLs the core will open. */
export function linksIn(spec: WidgetSpec, data: unknown): string[] {
  const layout = spec.layout;
  const links: string[] = [];
  const add = (value: unknown) => {
    const link = safeLink(value);
    if (link) links.push(link);
  };
  if (layout.kind === "list" && layout.link) {
    const items = readPath(data, layout.items);
    if (Array.isArray(items)) for (const item of items) add(readPath(item, layout.link));
  } else if (layout.kind === "table" && layout.link) {
    const rows = readPath(data, layout.rows);
    if (Array.isArray(rows)) for (const row of rows) add(readPath(row, layout.link));
  } else if (layout.kind === "text") {
    const text = readPath(data, layout.text);
    // The same targets the markdown renderer reads, normalized by safeLink the same way.
    if (typeof text === "string") for (const match of text.matchAll(/\]\(([^)\s]{1,2048})\)/g)) add(match[1]);
  }
  if (spec.link) add(spec.link);
  return links;
}

// ---- the validator -------------------------------------------------------------------------

type Errors = SpecError[];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** A string any spec text must be: no markup, no script URL, no control characters. */
function checkText(value: unknown, at: string, errors: Errors, max: number, options: { multiline?: boolean; empty?: boolean } = {}): value is string {
  if (typeof value !== "string") {
    errors.push({ path: at, message: `must be text, not ${describe(value)}` });
    return false;
  }
  if (!options.empty && value.trim() === "") errors.push({ path: at, message: "can't be empty" });
  else if (value.length > max) errors.push({ path: at, message: `is longer than ${max} characters` });
  else if (MARKUP_TEXT.test(value)) errors.push({ path: at, message: "can't contain HTML" });
  else if (hasScriptUrl(value)) errors.push({ path: at, message: "can't contain a script URL" });
  else if (CONTROL.test(value) || (!options.multiline && /[\n\t]/.test(value))) errors.push({ path: at, message: "can't contain control characters" });
  else return true;
  return false;
}

function checkPath(value: unknown, at: string, errors: Errors): void {
  if (!isFieldPath(value)) errors.push({ path: at, message: "must be a field path like items or cycle.done" });
}

function checkEnum<T extends string>(value: unknown, at: string, errors: Errors, allowed: readonly T[]): value is T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return true;
  errors.push({ path: at, message: `must be one of ${allowed.join(", ")}` });
  return false;
}

/**
 * Every object's keys by its shape: the required keys, then the optional ones. The Rust
 * validator has the same table (`SPEC_KEYS` in src-tauri/src/dashboards/spec.rs), held to this
 * one through src/core/dashboards/fixtures/spec-keys.json.
 */
export const SPEC_KEYS = {
  "spec": [["specVersion", "id", "title", "source", "refresh", "mode", "layout", "empty"], ["icon", "account", "link"]],
  // A pushed widget's data comes from its creator's pushes: it has no refresh of its own (one
  // given is checked, and ignored) and no account to refresh with.
  "spec.pushed": [["specVersion", "id", "title", "source", "mode", "layout", "empty"], ["icon", "link", "refresh"]],
  "refresh": [["everyMin"], []],
  "source.connector": [["kind", "connector", "tool", "input"], []],
  "source.agent": [["kind", "agentId"], []],
  "source.pushed": [["kind"], []],
  "labelled": [["label", "field"], []],
  "layout.list": [["kind", "items", "title"], ["subtitle", "link"]],
  "layout.table": [["kind", "rows", "columns"], ["link"]],
  "layout.metric": [["kind", "value"], ["delta", "label", "unit", "better"]],
  "layout.chart": [["kind", "chart", "points", "x", "y"], []],
  "layout.checklist": [["kind", "items", "text", "done"], []],
  "layout.text": [["kind", "text"], []],
  "layout.keyValue": [["kind", "fields"], []],
  "layout.progress": [["kind", "value", "max"], ["label"]],
  "account.auto": [["kind"], []],
  "account.pinned": [["kind", "account"], []],
} as const satisfies Record<string, readonly [readonly string[], readonly string[]]>;

type Shape = keyof typeof SPEC_KEYS;

/**
 * Checks an object's keys against its shape: every required key present, no other key. A key
 * asking for markup, code or style gets its own message.
 */
function checkKeys(value: unknown, at: string, errors: Errors, shape: Shape): value is Record<string, unknown> {
  const [required, optional]: readonly [readonly string[], readonly string[]] = SPEC_KEYS[shape];
  if (!isPlainObject(value)) {
    errors.push({ path: at || "spec", message: `must be an object, not ${describe(value)}` });
    return false;
  }
  const known = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (known.has(key)) continue;
    const where = at ? `${at}.${key}` : key;
    errors.push({ path: where, message: MARKUP_KEY.test(key) ? "is not allowed: widgets have no HTML, scripts or styles" : "is not a known key" });
  }
  for (const key of required) {
    if (!(key in value)) errors.push({ path: at ? `${at}.${key}` : key, message: "is required" });
  }
  return true;
}

function checkInput(value: unknown, at: string, errors: Errors, depth: number): void {
  if (depth > MAX_INPUT_DEPTH) {
    errors.push({ path: at, message: `nests deeper than ${MAX_INPUT_DEPTH} levels` });
    return;
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) errors.push({ path: at, message: "must be a finite number" });
    return;
  }
  if (typeof value === "string") {
    checkText(value, at, errors, MAX_INPUT_STRING, { empty: true });
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_INPUT_KEYS) errors.push({ path: at, message: `has more than ${MAX_INPUT_KEYS} items` });
    value.slice(0, MAX_INPUT_KEYS).forEach((item, i) => checkInput(item, `${at}[${i}]`, errors, depth + 1));
    return;
  }
  if (!isPlainObject(value)) {
    errors.push({ path: at, message: `must be plain JSON, not ${describe(value)}` });
    return;
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_INPUT_KEYS) errors.push({ path: at, message: `has more than ${MAX_INPUT_KEYS} keys` });
  for (const key of keys.slice(0, MAX_INPUT_KEYS)) {
    const where = `${at}.${key}`;
    if (PROTO_KEYS.has(key) || !INPUT_KEY.test(key)) errors.push({ path: where, message: "is not a valid input name" });
    else if (MARKUP_KEY.test(key) && !/^on[a-z]+$/i.test(key)) errors.push({ path: where, message: "is not allowed: widgets have no HTML, scripts or styles" });
    else checkInput(value[key], where, errors, depth + 1);
  }
}

function checkSource(value: unknown, errors: Errors): void {
  const at = "source";
  if (!isPlainObject(value)) {
    errors.push({ path: at, message: `must be an object, not ${describe(value)}` });
    return;
  }
  if (value.kind === "connector") {
    if (!checkKeys(value, at, errors, "source.connector")) return;
    if (typeof value.connector !== "string" || !isConnectorId(value.connector) || value.connector.length > 64) {
      errors.push({ path: `${at}.connector`, message: `must be a connector id: ${CLAUDE_AI_PREFIX}and its name` });
    } else {
      checkText(value.connector, `${at}.connector`, errors, 64);
    }
    if (typeof value.tool !== "string" || !TOOL.test(value.tool)) errors.push({ path: `${at}.tool`, message: "must be a tool name" });
    if (!isPlainObject(value.input)) errors.push({ path: `${at}.input`, message: `must be an object, not ${describe(value.input)}` });
    else checkInput(value.input, `${at}.input`, errors, 1);
  } else if (value.kind === "agent") {
    if (!checkKeys(value, at, errors, "source.agent")) return;
    if (typeof value.agentId !== "string" || !ID.test(value.agentId)) errors.push({ path: `${at}.agentId`, message: "must be an agent id" });
  } else if (value.kind === "pushed") {
    checkKeys(value, at, errors, "source.pushed");
  } else {
    errors.push({ path: `${at}.kind`, message: "must be connector, agent or pushed" });
  }
}

function checkLayout(value: unknown, errors: Errors): void {
  const at = "layout";
  if (!isPlainObject(value)) {
    errors.push({ path: at, message: `must be an object, not ${describe(value)}` });
    return;
  }
  if (!checkEnum(value.kind, `${at}.kind`, errors, LAYOUT_KINDS)) return;
  const path = (key: string) => checkPath(value[key], `${at}.${key}`, errors);
  const optionalPath = (key: string) => {
    if (key in value) path(key);
  };
  switch (value.kind) {
    case "list":
      if (!checkKeys(value, at, errors, "layout.list")) return;
      ["items", "title"].forEach(path);
      ["subtitle", "link"].forEach(optionalPath);
      return;
    case "table": {
      if (!checkKeys(value, at, errors, "layout.table")) return;
      path("rows");
      optionalPath("link");
      const columns = value.columns;
      if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_COLUMNS) {
        errors.push({ path: `${at}.columns`, message: `must list 1 to ${MAX_COLUMNS} columns` });
        return;
      }
      columns.forEach((column, i) => {
        const where = `${at}.columns[${i}]`;
        if (!checkKeys(column, where, errors, "labelled")) return;
        checkText(column.label, `${where}.label`, errors, MAX_LABEL);
        checkPath(column.field, `${where}.field`, errors);
      });
      return;
    }
    case "metric":
      if (!checkKeys(value, at, errors, "layout.metric")) return;
      path("value");
      optionalPath("delta");
      if ("label" in value) checkText(value.label, `${at}.label`, errors, MAX_LABEL);
      if ("unit" in value) checkText(value.unit, `${at}.unit`, errors, 12);
      if ("better" in value) checkEnum(value.better, `${at}.better`, errors, ["up", "down"] as const);
      return;
    case "chart":
      if (!checkKeys(value, at, errors, "layout.chart")) return;
      checkEnum(value.chart, `${at}.chart`, errors, ["line", "bar"] as const);
      ["points", "x", "y"].forEach(path);
      return;
    case "checklist":
      if (!checkKeys(value, at, errors, "layout.checklist")) return;
      ["items", "text", "done"].forEach(path);
      return;
    case "text":
      if (!checkKeys(value, at, errors, "layout.text")) return;
      path("text");
      return;
    case "keyValue": {
      if (!checkKeys(value, at, errors, "layout.keyValue")) return;
      const fields = value.fields;
      if (!Array.isArray(fields) || fields.length === 0 || fields.length > MAX_FIELDS) {
        errors.push({ path: `${at}.fields`, message: `must list 1 to ${MAX_FIELDS} fields` });
        return;
      }
      fields.forEach((field, i) => {
        const where = `${at}.fields[${i}]`;
        if (!checkKeys(field, where, errors, "labelled")) return;
        checkText(field.label, `${where}.label`, errors, MAX_LABEL);
        checkPath(field.field, `${where}.field`, errors);
      });
      return;
    }
    case "progress":
      if (!checkKeys(value, at, errors, "layout.progress")) return;
      path("value");
      if (typeof value.max === "number") {
        if (!Number.isFinite(value.max) || value.max <= 0) errors.push({ path: `${at}.max`, message: "must be a number above 0, or a field path" });
      } else {
        path("max");
      }
      if ("label" in value) checkText(value.label, `${at}.label`, errors, MAX_LABEL);
      return;
  }
}

function checkAccount(value: unknown, errors: Errors): void {
  const at = "account";
  if (!isPlainObject(value)) {
    errors.push({ path: at, message: `must be an object, not ${describe(value)}` });
    return;
  }
  if (value.kind === "auto") checkKeys(value, at, errors, "account.auto");
  else if (value.kind === "pinned") {
    if (checkKeys(value, at, errors, "account.pinned")) checkText(value.account, `${at}.account`, errors, 128);
  } else errors.push({ path: `${at}.kind`, message: "must be auto or pinned" });
}

/** The serialized size of `value`, or Infinity when it isn't JSON (a cycle, a BigInt). */
/**
 * The spec as plain JSON: serialized once, then parsed back. This is what gets validated and
 * returned, so nothing that changes during serialization (a hidden `toJSON`, an accessor, a
 * sparse array's holes) can differ between what was checked and what is kept. Null when it
 * isn't JSON (a cycle, a BigInt, a throwing getter) or is over the size limit.
 */
function snapshot(raw: unknown): { ok: true; value: unknown } | { ok: false; error: SpecError } {
  let text: string | undefined;
  try {
    text = JSON.stringify(raw);
  } catch {
    return { ok: false, error: { path: "spec", message: "must be plain JSON" } };
  }
  if (text === undefined) return { ok: false, error: { path: "spec", message: "must be plain JSON" } };
  if (new TextEncoder().encode(text).length > MAX_SPEC_BYTES) return { ok: false, error: { path: "spec", message: `must be plain JSON under ${MAX_SPEC_BYTES / 1024} KB` } };
  return { ok: true, value: JSON.parse(text) as unknown };
}

/**
 * The strict validator. It takes a JSON snapshot of `raw` first and checks only that: every key
 * known, every value of its type and within its limits, nothing that reads as HTML or a script
 * URL, links https only. The snapshot is what it returns. Never throws: whatever an agent
 * returns, the answer is a spec or a list of errors.
 */
export function validateSpec(raw: unknown): SpecResult {
  const taken = snapshot(raw);
  if (!taken.ok) return { ok: false, errors: [taken.error] };
  const spec = taken.value;
  const errors: Errors = [];
  try {
    const pushed = isPlainObject(spec) && isPlainObject(spec.source) && spec.source.kind === "pushed";
    if (!checkKeys(spec, "", errors, pushed ? "spec.pushed" : "spec")) return { ok: false, errors };
    if (spec.specVersion !== WIDGET_SPEC_VERSION) errors.push({ path: "specVersion", message: `must be ${WIDGET_SPEC_VERSION}` });
    if (typeof spec.id !== "string" || !ID.test(spec.id) || spec.id === "host") errors.push({ path: "id", message: "must be 1-64 letters, digits, - or _" });
    checkText(spec.title, "title", errors, MAX_TITLE);
    if ("icon" in spec) checkEnum(spec.icon, "icon", errors, WIDGET_ICONS);
    if ("source" in spec) checkSource(spec.source, errors);
    if ("refresh" in spec && checkKeys(spec.refresh, "refresh", errors, "refresh")) {
      const every = spec.refresh.everyMin;
      if (typeof every !== "number" || !Number.isInteger(every) || every < MIN_REFRESH_MIN || every > MAX_REFRESH_MIN) {
        errors.push({ path: "refresh.everyMin", message: `must be a whole number of minutes from ${MIN_REFRESH_MIN} to ${MAX_REFRESH_MIN}` });
      }
    }
    if ("mode" in spec) checkEnum(spec.mode, "mode", errors, ["silent", "loud"] as const);
    if ("account" in spec) checkAccount(spec.account, errors);
    if ("link" in spec && !safeLink(spec.link)) errors.push({ path: "link", message: "must be an https link" });
    if ("layout" in spec) checkLayout(spec.layout, errors);
    if ("empty" in spec) checkText(spec.empty, "empty", errors, MAX_TEXT);
  } catch {
    return { ok: false, errors: [{ path: "spec", message: "couldn't be read" }] };
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, spec: spec as unknown as WidgetSpec };
}

/** Parses spec JSON (Developer mode's editor) and validates it. */
export function parseSpec(text: string): SpecResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [{ path: "spec", message: `isn't valid JSON: ${(error as Error).message}` }] };
  }
  return validateSpec(raw);
}

/** The layout's display name, for the Edit form and Developer mode. */
export const LAYOUT_LABELS: Record<LayoutKind, string> = {
  list: "List",
  table: "Table",
  metric: "Number",
  chart: "Chart",
  checklist: "Checklist",
  text: "Text",
  keyValue: "Key–value",
  progress: "Progress",
};
