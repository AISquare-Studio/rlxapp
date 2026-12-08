/**
 * The built-in widget catalog: one exported list (./catalog.json) with each widget's id, title,
 * description, search keywords, default size, how often it repaints, and JSON Schemas for its
 * config and its own state. The app's Add widget searches it, and the agents' tools will return
 * the same list. The Rust store reads the same file (src-tauri/src/dashboards/catalog.rs) and
 * checks configs and states with the same subset of JSON Schema as here; ./fixtures/configs.json
 * holds both sides to the same answers.
 */
import catalogJson from "./catalog.json";
import { hasScriptUrl } from "../widgetSpec.ts";
import type { Size } from "./types.ts";

export type SchemaType = "object" | "boolean" | "integer" | "string" | "array" | "null";

/** The subset of JSON Schema the catalog uses. */
export interface Schema {
  type: SchemaType | SchemaType[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  /** "time": 24-hour HH:MM. "time-zone": an IANA zone's name, like Europe/London. */
  format?: "time" | "time-zone";
  enum?: string[];
  items?: Schema;
  uniqueItems?: boolean;
  maxItems?: number;
  default?: unknown;
  title?: string;
  description?: string;
}

export interface CatalogEntry {
  /** A built-in widget's `type`. */
  id: string;
  title: string;
  description: string;
  keywords: string[];
  /** Its size when placed without one. */
  size: Size;
  /** How often its tile repaints while it shows: at most once a second. */
  ticks: "second" | "minute";
  config: Schema;
  state: Schema;
}

export const CATALOG_VERSION = catalogJson.version;
export const CATALOG: readonly CatalogEntry[] = catalogJson.widgets as unknown as CatalogEntry[];

export function catalogEntry(id: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.id === id);
}

/** The entries whose id, title, description or keywords hold every word of `query`, in catalog order. */
export function searchCatalog(query: string): CatalogEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...CATALOG];
  return CATALOG.filter((entry) => {
    const text = [entry.id, entry.title, entry.description, ...entry.keywords].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// ---- checking a config or a state against its schema -------------------------------------

export interface SchemaError {
  path: string;
  message: string;
}

const MARKUP_TEXT = /<\s*[a-z!/?]/i;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁦-⁩﻿\n\t]/;
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9][A-Za-z0-9_+-]*){0,2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** Characters, as code points: the same count Rust's `chars()` gives. */
const length = (text: string): number => [...text].length;

function check(value: unknown, schema: Schema, path: string, errors: SchemaError[]): void {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = types.find((t) => t !== "null") ?? "null";
  if (value === null) {
    if (!types.includes("null")) errors.push({ path, message: `must be ${expected(type, schema)}, not null` });
    return;
  }
  switch (type) {
    case "null":
      errors.push({ path, message: `must be null, not ${describe(value)}` });
      return;
    case "object": {
      if (!isPlainObject(value)) {
        errors.push({ path, message: `must be an object, not ${describe(value)}` });
        return;
      }
      const properties = schema.properties ?? {};
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) errors.push({ path: `${path}.${key}`, message: "is not a known key" });
      }
      for (const key of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push({ path: `${path}.${key}`, message: "is required" });
      }
      for (const [key, inner] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) check(value[key], inner, `${path}.${key}`, errors);
      }
      return;
    }
    case "boolean":
      if (typeof value !== "boolean") errors.push({ path, message: `must be true or false, not ${describe(value)}` });
      return;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value) || value < (schema.minimum ?? 0) || value > (schema.maximum ?? Number.MAX_SAFE_INTEGER)) {
        errors.push({ path, message: `must be ${expected(type, schema)}` });
      }
      return;
    case "string": {
      if (typeof value !== "string") {
        errors.push({ path, message: `must be text, not ${describe(value)}` });
        return;
      }
      const n = length(value);
      if (schema.minLength && n < schema.minLength) errors.push({ path, message: "can't be empty" });
      else if (schema.maxLength !== undefined && n > schema.maxLength) errors.push({ path, message: `is longer than ${schema.maxLength} characters` });
      else if (CONTROL.test(value)) errors.push({ path, message: "can't contain control characters" });
      else if (MARKUP_TEXT.test(value)) errors.push({ path, message: "can't contain HTML" });
      else if (hasScriptUrl(value)) errors.push({ path, message: "can't contain a script URL" });
      else if (schema.enum && !schema.enum.includes(value)) errors.push({ path, message: `must be one of ${schema.enum.join(", ")}` });
      else if (schema.format === "time" && !TIME.test(value)) errors.push({ path, message: "must be a time like 07:30" });
      else if (schema.format === "time-zone" && !TIME_ZONE.test(value)) errors.push({ path, message: "must be a time zone like Europe/London" });
      return;
    }
    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, message: `must be a list, not ${describe(value)}` });
        return;
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push({ path, message: `has more than ${schema.maxItems} items` });
        return;
      }
      value.forEach((item, i) => {
        if (schema.items) check(item, schema.items, `${path}[${i}]`, errors);
      });
      if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) errors.push({ path, message: "can't list the same value twice" });
      return;
    }
  }
}

function expected(type: SchemaType, schema: Schema): string {
  switch (type) {
    case "integer":
      return `a whole number from ${schema.minimum ?? 0} to ${schema.maximum ?? Number.MAX_SAFE_INTEGER}`;
    case "boolean":
      return "true or false";
    case "string":
      return "text";
    case "array":
      return "a list";
    case "object":
      return "an object";
    case "null":
      return "null";
  }
}

export function checkSchema(value: unknown, schema: Schema, path: string): SchemaError[] {
  const errors: SchemaError[] = [];
  check(value, schema, path, errors);
  return errors;
}

export type ConfigResult = { ok: true; config: Record<string, unknown> } | { ok: false; errors: SchemaError[] };

/**
 * A built-in's config, checked against its schema, with the defaults of the optional keys it
 * leaves out filled in. A missing config is `{}`.
 */
export function checkConfig(type: string, raw: unknown): ConfigResult {
  const entry = catalogEntry(type);
  if (!entry) return { ok: false, errors: [{ path: "type", message: "is not a built-in widget" }] };
  const value = raw === undefined ? {} : raw;
  const errors = checkSchema(value, entry.config, "config");
  if (errors.length) return { ok: false, errors };
  return { ok: true, config: withDefaults(entry, value as Record<string, unknown>) };
}

/** A built-in's state: absent or null is a fresh one; anything else must fit its schema. */
export function checkState(type: string, raw: unknown): SchemaError[] {
  const entry = catalogEntry(type);
  if (!entry) return [{ path: "type", message: "is not a built-in widget" }];
  if (raw === undefined || raw === null) return [];
  return checkSchema(raw, entry.state, "state");
}

function withDefaults(entry: CatalogEntry, config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  const required = new Set(entry.config.required ?? []);
  for (const [key, schema] of Object.entries(entry.config.properties ?? {})) {
    if (!(key in out) && !required.has(key) && schema.default !== undefined) out[key] = structuredClone(schema.default);
  }
  return out;
}

/** The config the Add form starts from: every default, required ones too. */
export function defaultConfig(type: string): Record<string, unknown> {
  const entry = catalogEntry(type);
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(entry?.config.properties ?? {})) {
    if (schema.default !== undefined) out[key] = structuredClone(schema.default);
  }
  return out;
}

/** "config.minutes must be …; config.days[0] must be …": errors in one line. */
export function errorLine(errors: SchemaError[]): string {
  return errors.map((e) => `${e.path} ${e.message}`).join("; ");
}
