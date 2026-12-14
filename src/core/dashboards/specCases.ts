/**
 * The spec cases both validators are held to: the TS one (../widgetSpec.ts) and the Rust port the
 * store gates every write with (src-tauri/src/dashboards/spec.rs). They are every spec fixture the
 * validator's own tests use that JSON can carry (the examples, one per layout, and each rejection),
 * plus a seeded set of random and mutated specs. ./fixtures/specs.json is these cases with the TS
 * validator's answers; parity.test.ts checks it is current, and the Rust tests check the port
 * gives the same answers. Regenerate it with `UPDATE_FIXTURES=1 npx vitest run src/core/dashboards`.
 */
import { CLAUDE_AI_PREFIX } from "../connectors.ts";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../widgetExamples.ts";
import type { WidgetSpec } from "../widgetSpec.ts";

export interface SpecCase {
  name: string;
  spec: unknown;
}

const base = (): Record<string, unknown> => structuredClone(OPEN_PRS_SPEC) as unknown as Record<string, unknown>;
const table = (): WidgetSpec => structuredClone(EXAMPLE_SPECS.find((s) => s.layout.kind === "table")) as WidgetSpec;
const source = OPEN_PRS_SPEC.source;
const layout = OPEN_PRS_SPEC.layout;

/** The cases from widgetSpec.test.ts, by its test names. */
function fromTheValidatorTests(): SpecCase[] {
  const t = table();
  const cases: [string, unknown][] = [
    ["html key", { ...base(), html: "<p>hi</p>" }],
    ["script key", { ...base(), script: "alert(1)" }],
    ["style key", { ...base(), style: { color: "red" } }],
    ["css key", { ...base(), css: "body{}" }],
    ["event-handler key inside the layout", { ...base(), layout: { ...layout, onClick: "x()" } }],
    ["srcdoc key", { ...base(), srcdoc: "<b>x</b>" }],
    ["html key in a tool's input", { ...base(), source: { ...source, input: { html: "<p>" } } }],
    ["script key nested in a tool's input", { ...base(), source: { ...source, input: { nested: { script: "x" } } } }],
    ["markup in the title", { ...base(), title: "<b>PRs</b>" }],
    ["markup in the empty state", { ...base(), empty: "Nothing <script>alert(1)</script>" }],
    ["a comment in the title", { ...base(), title: "Hi <!-- x -->" }],
    ["markup in a column label", { ...t, layout: { ...t.layout, columns: [{ label: "<img src=x>", field: "service" }] } }],
    ["markup in tool input", { ...base(), source: { ...source, input: { query: "<svg onload=x>" } } }],
    ["a plain less-than", { ...base(), title: "PRs < 3 days old" }],
    ["unknown key at the top", { ...base(), colour: "teal" }],
    ["unknown key in the source", { ...base(), source: { ...source, extra: 1 } }],
    ["unknown key in the layout", { ...base(), layout: { ...layout, width: 3 } }],
    ["unknown key in a table column", { ...t, layout: { ...t.layout, columns: [{ label: "A", field: "a", align: "left" }] } }],
    ["unknown key in refresh", { ...base(), refresh: { everyMin: 15, cron: "* * * * *" } }],
    ["unknown key in account", { ...base(), account: { kind: "auto", hint: "x" } }],
    ["a key from another layout", { ...base(), layout: { ...layout, columns: [] } }],
    ["no layout", (({ layout: _layout, ...rest }) => rest)(base())],
    ["javascript: link", { ...base(), link: "javascript:alert(1)" }],
    ...["JavaScript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)"].map((link, i): [string, unknown] => [`javascript: link, spelled ${i + 1}`, { ...base(), link }]),
    ["javascript: in the title", { ...base(), title: "javascript:alert(1)" }],
    ["javascript: in the empty state", { ...base(), empty: "Click javascript:void(0)" }],
    ["JAVA SCRIPT: in tool input", { ...base(), source: { ...source, input: { next: "JAVA SCRIPT:x" } } }],
    ["vbscript: in the title", { ...base(), title: "vbscript:msgbox" }],
    ...["data:text/html,<p>x</p>", "http://example.com", "/pulls", "//example.com", "https://user:pw@localhost", "https://", "file:///etc/passwd"].map((link): [string, unknown] => [`link ${link}`, { ...base(), link }]),
    ["an https link", { ...base(), link: "https://github.com/pulls" }],
    ["specVersion 2", { ...base(), specVersion: 2 }],
    ["an id with spaces", { ...base(), id: "has spaces" }],
    ["the id host", { ...base(), id: "host" }],
    ["a 1-minute interval", { ...base(), refresh: { everyMin: 1 } }],
    ["a 7.5-minute interval", { ...base(), refresh: { everyMin: 7.5 } }],
    ["mode noisy", { ...base(), mode: "noisy" }],
    ["layout carousel", { ...base(), layout: { kind: "carousel" } }],
    ["icon skull", { ...base(), icon: "skull" }],
    ...["__proto__", "items.__proto__", "constructor", "a..b", "a.b.c.d.e", "items[0]", ""].map((items): [string, unknown] => [`items path ${JSON.stringify(items)}`, { ...base(), layout: { ...layout, items } }]),
    ["connector GitHub", { ...base(), source: { ...source, connector: "GitHub" } }],
    ["tool rm -rf /", { ...base(), source: { ...source, tool: "rm -rf /" } }],
    ["source kind shell", { ...base(), source: { kind: "shell", command: "ls" } }],
    ["__proto__ in input", { ...base(), source: { ...source, input: JSON.parse('{"__proto__": {"x": 1}}') as unknown } }],
    ["input nested 5 deep", { ...base(), source: { ...source, input: { a: { b: { c: { d: { e: 1 } } } } } } }],
    ["a spec over 16 KB", { ...base(), empty: "x".repeat(17 * 1024) }],
    ["null", null],
    ["a number", 1],
    ["a string", "spec"],
    ["an empty list", []],
    ["a list of a spec", [base()]],
    ["a column that is null", { ...t, layout: { ...t.layout, columns: [null, { label: "Service", field: "service" }] } }],
    ["a bidi override in the title", { ...base(), title: "Invoice ‮gnp.exe" }],
    ["a zero-width space in the empty state", { ...base(), empty: "zero​width" }],
  ];
  return cases.map(([name, spec]) => ({ name, spec }));
}

/**
 * A spec `JSON.stringify` writes in exactly `size` bytes, with 32 copies of `number`: both sides
 * must measure the app's text, and read each number as the app wrote it. 1e20 is 21 digits in
 * JS where serde writes 1e20; a 17-digit number reads back 1 ULP off without serde's
 * float_roundtrip, and then writes shorter.
 */
function numbersSized(size: number, number: number): Record<string, unknown> {
  const strings: string[] = [];
  const input = { n: Array.from({ length: 32 }, () => number), s: strings, p: "", q: "" };
  const spec = { ...base(), source: { ...source, input } };
  const length = () => new TextEncoder().encode(JSON.stringify(spec)).length;
  // Strings of at most 500 characters, at most 32 of them (the input's limits), make up the rest.
  while (length() + 503 <= size) strings.push("x".repeat(500));
  input.p = "x".repeat(Math.min(500, size - length()));
  input.q = "x".repeat(size - length());
  if (length() !== size) throw new Error(`numbersSized(${size}, ${number}) is ${length()} bytes`);
  return spec;
}

/** More edges the port must get the same: whitespace, lengths, numbers, accounts, layouts. */
function edges(): SpecCase[] {
  const cases: [string, unknown][] = [
    ["numbers JS writes in full, 16 KB in all", numbersSized(16 * 1024, 1e20)],
    ["numbers JS writes in full, a byte over 16 KB", numbersSized(16 * 1024 + 1, 1e20)],
    ["17-digit numbers, 16 KB in all", numbersSized(16 * 1024, 934802809.1504499)],
    ["17-digit numbers, a byte over 16 KB", numbersSized(16 * 1024 + 1, 934802809.1504499)],
    ["title of only spaces", { ...base(), title: "   " }],
    ["title of a no-break space", { ...base(), title: " " }],
    ["title with a BOM", { ...base(), title: "﻿PRs" }],
    ["title with a newline", { ...base(), title: "a\nb" }],
    ["title with a tab", { ...base(), title: "a\tb" }],
    ["title of 80 characters", { ...base(), title: "x".repeat(80) }],
    ["title of 81 characters", { ...base(), title: "x".repeat(81) }],
    ["title of 80 emoji", { ...base(), title: "🙂".repeat(40) }],
    ["title of 41 emoji", { ...base(), title: "🙂".repeat(41) }],
    ["title is a number", { ...base(), title: 7 }],
    ["title is a list", { ...base(), title: ["a"] }],
    ["title is an object", { ...base(), title: { a: 1 } }],
    ["title is true", { ...base(), title: true }],
    ["title is null", { ...base(), title: null }],
    ["< followed by a space and a letter", { ...base(), title: "a < b" }],
    ["< followed by a slash", { ...base(), title: "a </b" }],
    ["< with a tab before a letter", { ...base(), title: "a <\tb" }],
    ["livescript:", { ...base(), title: "livescript:x" }],
    ["data: at the start", { ...base(), empty: "data:text/plain" }],
    ["data: later on", { ...base(), empty: "see data:text/plain" }],
    ["blob: at the start", { ...base(), empty: "blob:x" }],
    ["filesystem: at the start", { ...base(), empty: "FileSystem:x" }],
    ["file: at the start after spaces", { ...base(), empty: "  file:x" }],
    ["refresh 5", { ...base(), refresh: { everyMin: 5 } }],
    ["refresh 1440", { ...base(), refresh: { everyMin: 1440 } }],
    ["refresh 1441", { ...base(), refresh: { everyMin: 1441 } }],
    ["refresh as text", { ...base(), refresh: { everyMin: "15" } }],
    ["refresh missing everyMin", { ...base(), refresh: {} }],
    ["refresh is a list", { ...base(), refresh: [15] }],
    ["account auto", { ...base(), account: { kind: "auto" } }],
    ["account pinned", { ...base(), account: { kind: "pinned", account: "work" } }],
    ["account pinned without an account", { ...base(), account: { kind: "pinned" } }],
    ["account pinned to markup", { ...base(), account: { kind: "pinned", account: "<b>" } }],
    ["account kind other", { ...base(), account: { kind: "other" } }],
    ["account is text", { ...base(), account: "auto" }],
    ["agent source", { ...base(), source: { kind: "agent", agentId: "coder-1" } }],
    ["agent source with a bad id", { ...base(), source: { kind: "agent", agentId: "a b" } }],
    ["agent source with an extra key", { ...base(), source: { kind: "agent", agentId: "a", x: 1 } }],
    ["source is null", { ...base(), source: null }],
    // A pushed source: its creator's pushed data; no refresh of its own (optional, still checked) and no account.
    ["pushed source", { ...base(), source: { kind: "pushed" } }],
    ["pushed source without a refresh", (({ refresh: _refresh, ...rest }) => ({ ...rest, source: { kind: "pushed" } }))(base())],
    ["pushed source with a bad refresh", { ...base(), source: { kind: "pushed" }, refresh: { everyMin: 1 } }],
    ["pushed source with an account", { ...base(), source: { kind: "pushed" }, account: { kind: "auto" } }],
    ["pushed source with an extra key", { ...base(), source: { kind: "pushed", url: "https://example.com" } }],
    ["pushed source without a mode or layout", (({ mode: _mode, layout: _layout, ...rest }) => ({ ...rest, source: { kind: "pushed" } }))(base())],
    ["connector source without a refresh", (({ refresh: _refresh, ...rest }) => rest)(base())],
    ["connector prefix only", { ...base(), source: { ...source, connector: CLAUDE_AI_PREFIX } }],
    ["connector of 65 characters", { ...base(), source: { ...source, connector: `${CLAUDE_AI_PREFIX}${"x".repeat(55)}` } }],
    ["connector with markup", { ...base(), source: { ...source, connector: `${CLAUDE_AI_PREFIX}<b>` } }],
    ["tool with dots and colons", { ...base(), source: { ...source, tool: "a.b:c-d_e" } }],
    ["tool of 129 characters", { ...base(), source: { ...source, tool: "t".repeat(129) } }],
    ["input is a list", { ...base(), source: { ...source, input: [] } }],
    ["input of 33 keys", { ...base(), source: { ...source, input: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i])) } }],
    ["input list of 33 items", { ...base(), source: { ...source, input: { list: Array.from({ length: 33 }, (_, i) => i) } } }],
    ["input key with a dash", { ...base(), source: { ...source, input: { "a-b": 1 } } }],
    ["input key starting with a digit", { ...base(), source: { ...source, input: { "1a": 1 } } }],
    ["input key onclick", { ...base(), source: { ...source, input: { onclick: "x" } } }],
    ["input key className", { ...base(), source: { ...source, input: { className: "x" } } }],
    ["input string of 501 characters", { ...base(), source: { ...source, input: { q: "x".repeat(501) } } }],
    ["input empty string", { ...base(), source: { ...source, input: { q: "" } } }],
    ["input with a newline", { ...base(), source: { ...source, input: { q: "a\nb" } } }],
    ["input floats and booleans", { ...base(), source: { ...source, input: { n: 1.5, b: false, z: null } } }],
    ["link with a space", { ...base(), link: "https://x.example/a b" }],
    ["link with a trailing space", { ...base(), link: "https://x.example/ " }],
    ["link to an IP", { ...base(), link: "https://127.0.0.1/x" }],
    ["link with a port and query", { ...base(), link: "https://x.example:8443/a?b=c#d" }],
    ["link in upper case", { ...base(), link: "HTTPS://X.EXAMPLE/A" }],
    ["link is a number", { ...base(), link: 1 }],
    ["table with no columns", { ...table(), layout: { ...table().layout, columns: [] } }],
    ["table with 7 columns", { ...table(), layout: { ...table().layout, columns: Array.from({ length: 7 }, (_, i) => ({ label: `C${i}`, field: `c${i}` })) } }],
    ["table column label of 41", { ...table(), layout: { ...table().layout, columns: [{ label: "x".repeat(41), field: "a" }] } }],
    ["table column without a field", { ...table(), layout: { ...table().layout, columns: [{ label: "A" }] } }],
    ["metric with a long unit", { ...base(), layout: { kind: "metric", value: "n", unit: "x".repeat(13) } }],
    ["metric better sideways", { ...base(), layout: { kind: "metric", value: "n", better: "sideways" } }],
    ["chart pie", { ...base(), layout: { kind: "chart", chart: "pie", points: "p", x: "x", y: "y" } }],
    ["checklist without done", { ...base(), layout: { kind: "checklist", items: "i", text: "t" } }],
    ["keyValue with 9 fields", { ...base(), layout: { kind: "keyValue", fields: Array.from({ length: 9 }, (_, i) => ({ label: `L${i}`, field: `f${i}` })) } }],
    ["keyValue fields not a list", { ...base(), layout: { kind: "keyValue", fields: {} } }],
    ["progress max 0", { ...base(), layout: { kind: "progress", value: "v", max: 0 } }],
    ["progress max -1", { ...base(), layout: { kind: "progress", value: "v", max: -1 } }],
    ["progress max 10", { ...base(), layout: { kind: "progress", value: "v", max: 10 } }],
    ["progress max a path", { ...base(), layout: { kind: "progress", value: "v", max: "total" } }],
    ["progress max a bad path", { ...base(), layout: { kind: "progress", value: "v", max: "a b" } }],
    ["layout kind is a number", { ...base(), layout: { kind: 1 } }],
    ["layout is text", { ...base(), layout: "list" }],
    ["path of 4 parts", { ...base(), layout: { ...layout, items: "a.b.c.d" } }],
    ["path segment of 65", { ...base(), layout: { ...layout, items: "a".repeat(65) } }],
    ["path segment starting with a digit", { ...base(), layout: { ...layout, items: "1a" } }],
    ["path prototype", { ...base(), layout: { ...layout, title: "prototype" } }],
    ["empty is empty", { ...base(), empty: "" }],
    ["empty of 201", { ...base(), empty: "x".repeat(201) }],
    ["everything missing", {}],
    ["specVersion as text", { ...base(), specVersion: "1" }],
    ["id of 64", { ...base(), id: "a".repeat(64) }],
    ["id of 65", { ...base(), id: "a".repeat(65) }],
    ["id empty", { ...base(), id: "" }],
    ["mode missing", (({ mode: _mode, ...rest }) => rest)(base())],
  ];
  return cases.map(([name, spec]) => ({ name, spec }));
}

/** The validator tests' random and mutated specs (same generator), a seeded few hundred of them. */
function fuzz(count: number): SpecCase[] {
  let seed = 11;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
  const atoms = [null, true, 0, -1, 1e308, "", "x", "<b>", "javascript:x", "https://ok.example", "__proto__", [], {}, "items", "a.b", 15, "list", "connector"];
  const junk = (depth: number): unknown => {
    if (depth > 3 || rand() < 0.4) return pick(atoms);
    if (rand() < 0.3) return Array.from({ length: Math.floor(rand() * 4) }, () => junk(depth + 1));
    const out: Record<string, unknown> = {};
    for (let i = 0; i < Math.floor(rand() * 5); i += 1) out[pick(["kind", "items", "title", "html", "style", "x", "layout", "source", "link", "columns", "fields", "everyMin", "label", "field"])] = junk(depth + 1);
    return out;
  };
  const mutate = (spec: WidgetSpec): unknown => {
    const copy = structuredClone(spec) as unknown as Record<string, unknown>;
    const key = pick(Object.keys(copy));
    copy[rand() < 0.2 ? pick(["html", "script", "extra"]) : key] = junk(0);
    return copy;
  };
  const out: SpecCase[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = i % 3 === 0 ? junk(0) : mutate(pick(EXAMPLE_SPECS));
    out.push({ name: `fuzz ${i}`, spec: JSON.parse(JSON.stringify(raw)) as unknown });
  }
  return out;
}

export function specCases(): SpecCase[] {
  return [...EXAMPLE_SPECS.map((spec) => ({ name: `example ${spec.id}`, spec })), ...fromTheValidatorTests(), ...edges(), ...fuzz(400)];
}
