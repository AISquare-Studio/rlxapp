import { describe, expect, it } from "vitest";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "./widgetExamples.ts";
import { LAYOUT_KINDS, hasScriptUrl, linksIn, parseSpec, readPath, safeLink, validateSpec, type SpecError, type WidgetSpec } from "./widgetSpec.ts";

const base = (): Record<string, unknown> => structuredClone(OPEN_PRS_SPEC) as unknown as Record<string, unknown>;

function errorsFor(raw: unknown): SpecError[] {
  const result = validateSpec(raw);
  return result.ok ? [] : result.errors;
}

/** The error the validator should give: at `path`, saying `message`. */
const error = (path: string, message: RegExp) => ({ path, message: expect.stringMatching(message) });

describe("the widget spec validator", () => {
  it("accepts every example spec, one per layout, and returns a copy", () => {
    expect(new Set(EXAMPLE_SPECS.map((s) => s.layout.kind))).toEqual(new Set(LAYOUT_KINDS));
    for (const spec of EXAMPLE_SPECS) {
      const result = validateSpec(spec);
      expect(result).toEqual({ ok: true, spec });
      expect(result.ok && result.spec !== spec).toBe(true);
    }
  });

  describe("no HTML, scripts or styles", () => {
    it("rejects an html key", () => expect(errorsFor({ ...base(), html: "<p>hi</p>" })).toContainEqual(error("html", /no HTML, scripts or styles/)));
    it("rejects a script key", () => expect(errorsFor({ ...base(), script: "alert(1)" })).toContainEqual(error("script", /no HTML, scripts or styles/)));
    it("rejects a style key", () => expect(errorsFor({ ...base(), style: { color: "red" } })).toContainEqual(error("style", /no HTML, scripts or styles/)));
    it("rejects a css key", () => expect(errorsFor({ ...base(), css: "body{}" })).toContainEqual(error("css", /no HTML, scripts or styles/)));
    it("rejects an event-handler key inside the layout", () => expect(errorsFor({ ...base(), layout: { ...OPEN_PRS_SPEC.layout, onClick: "x()" } })).toContainEqual(error("layout.onClick", /no HTML, scripts or styles/)));
    it("rejects a srcdoc key", () => expect(errorsFor({ ...base(), srcdoc: "<b>x</b>" })).toContainEqual(error("srcdoc", /no HTML, scripts or styles/)));
    it("rejects HTML keys in a tool's input", () => {
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { html: "<p>" } } })).toContainEqual(error("source.input.html", /no HTML, scripts or styles/));
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { nested: { script: "x" } } } })).toContainEqual(error("source.input.nested.script", /no HTML, scripts or styles/));
    });
    it("rejects markup in any text: the title, labels, the empty state, tool input", () => {
      expect(errorsFor({ ...base(), title: "<b>PRs</b>" })).toContainEqual(error("title", /HTML/));
      expect(errorsFor({ ...base(), empty: "Nothing <script>alert(1)</script>" })).toContainEqual(error("empty", /HTML/));
      expect(errorsFor({ ...base(), title: "Hi <!-- x -->" })).toContainEqual(error("title", /HTML/));
      const table = EXAMPLE_SPECS.find((s) => s.layout.kind === "table") as WidgetSpec;
      expect(errorsFor({ ...table, layout: { ...table.layout, columns: [{ label: "<img src=x>", field: "service" }] } })).toContainEqual(error("layout.columns[0].label", /HTML/));
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { query: "<svg onload=x>" } } })).toContainEqual(error("source.input.query", /HTML/));
    });
    it("lets a plain less-than through", () => {
      expect(validateSpec({ ...base(), title: "PRs < 3 days old" }).ok).toBe(true);
    });
  });

  describe("unknown keys", () => {
    it("rejects an unknown key at the top", () => expect(errorsFor({ ...base(), colour: "teal" })).toContainEqual(error("colour", /not a known key/)));
    it("rejects an unknown key in the source", () => expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, extra: 1 } })).toContainEqual(error("source.extra", /not a known key/)));
    it("rejects an unknown key in the layout", () => expect(errorsFor({ ...base(), layout: { ...OPEN_PRS_SPEC.layout, width: 3 } })).toContainEqual(error("layout.width", /not a known key/)));
    it("rejects an unknown key in a table column", () => {
      const table = EXAMPLE_SPECS.find((s) => s.layout.kind === "table") as WidgetSpec;
      expect(errorsFor({ ...table, layout: { ...table.layout, columns: [{ label: "A", field: "a", align: "left" }] } })).toContainEqual(error("layout.columns[0].align", /not a known key/));
    });
    it("rejects an unknown key in refresh and account", () => {
      expect(errorsFor({ ...base(), refresh: { everyMin: 15, cron: "* * * * *" } })).toContainEqual(error("refresh.cron", /not a known key/));
      expect(errorsFor({ ...base(), account: { kind: "auto", hint: "x" } })).toContainEqual(error("account.hint", /not a known key/));
    });
    it("rejects a key from another layout", () => expect(errorsFor({ ...base(), layout: { ...OPEN_PRS_SPEC.layout, columns: [] } })).toContainEqual(error("layout.columns", /not a known key/)));
    it("requires every required key", () => {
      const { layout: _layout, ...rest } = base();
      expect(errorsFor(rest)).toContainEqual(error("layout", /required/));
    });
  });

  describe("URLs: https source links only", () => {
    it("rejects a javascript: link", () => expect(errorsFor({ ...base(), link: "javascript:alert(1)" })).toContainEqual(error("link", /https/)));
    it("rejects a javascript: link in any case, with spaces or controls inside", () => {
      for (const link of ["JavaScript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)"]) {
        expect({ link, ok: validateSpec({ ...base(), link }).ok }).toEqual({ link, ok: false });
      }
    });
    it("rejects javascript: anywhere in the spec's text", () => {
      expect(errorsFor({ ...base(), title: "javascript:alert(1)" })).toContainEqual(error("title", /script URL/));
      expect(errorsFor({ ...base(), empty: "Click javascript:void(0)" })).toContainEqual(error("empty", /script URL/));
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { next: "JAVA SCRIPT:x" } } })).toContainEqual(error("source.input.next", /script URL/));
      expect(errorsFor({ ...base(), title: "vbscript:msgbox" })).toContainEqual(error("title", /script URL/));
    });
    it("rejects data:, http:, relative and credentialed links", () => {
      for (const link of ["data:text/html,<p>x</p>", "http://example.com", "/pulls", "//example.com", "https://user:pw@localhost", "https://", "file:///etc/passwd"]) {
        expect({ link, ok: validateSpec({ ...base(), link }).ok }).toEqual({ link, ok: false });
      }
    });
    it("accepts an https link", () => {
      expect(validateSpec({ ...base(), link: "https://github.com/pulls" }).ok).toBe(true);
    });
  });

  describe("types and limits", () => {
    it("rejects a wrong version, id, interval, mode, layout or icon", () => {
      expect(errorsFor({ ...base(), specVersion: 2 })).toContainEqual(error("specVersion", /must be 1/));
      expect(errorsFor({ ...base(), id: "has spaces" })).toContainEqual(error("id", /letters/));
      expect(errorsFor({ ...base(), id: "host" })).toContainEqual(error("id", /letters/));
      expect(errorsFor({ ...base(), refresh: { everyMin: 1 } })).toContainEqual(error("refresh.everyMin", /from 5 to 1440/));
      expect(errorsFor({ ...base(), refresh: { everyMin: 7.5 } })).toContainEqual(error("refresh.everyMin", /whole number/));
      expect(errorsFor({ ...base(), mode: "noisy" })).toContainEqual(error("mode", /silent, loud/));
      expect(errorsFor({ ...base(), layout: { kind: "carousel" } })).toContainEqual(error("layout.kind", /one of/));
      expect(errorsFor({ ...base(), icon: "skull" })).toContainEqual(error("icon", /one of/));
    });
    it("rejects field paths that could reach a prototype, or aren't paths", () => {
      for (const items of ["__proto__", "items.__proto__", "constructor", "a..b", "a.b.c.d.e", "items[0]", ""]) {
        expect({ items, ok: validateSpec({ ...base(), layout: { ...OPEN_PRS_SPEC.layout, items } }).ok }).toEqual({ items, ok: false });
      }
    });
    it("rejects a connector that isn't a connector id, or a tool name with spaces", () => {
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, connector: "GitHub" } })).toContainEqual(error("source.connector", /connector id/));
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, tool: "rm -rf /" } })).toContainEqual(error("source.tool", /tool name/));
      expect(errorsFor({ ...base(), source: { kind: "shell", command: "ls" } })).toContainEqual(error("source.kind", /connector, agent or pushed/));
    });
    it("rejects prototype keys and deep nesting in input, and keeps only what JSON keeps", () => {
      const polluted = JSON.parse('{"__proto__": {"x": 1}}') as unknown;
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: polluted } })).toContainEqual(error("source.input.__proto__", /input name/));
      expect(errorsFor({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { a: { b: { c: { d: { e: 1 } } } } } } })).toContainEqual(error("source.input.a.b.c.d", /deeper/));
      // What is checked is the JSON snapshot: a Date is its string, NaN is null, a function is gone.
      const result = validateSpec({ ...base(), source: { ...OPEN_PRS_SPEC.source, input: { when: new Date(0), n: Number.NaN, f: () => 1 } } });
      expect(result.ok && result.spec.source).toEqual({ ...OPEN_PRS_SPEC.source, input: { when: "1970-01-01T00:00:00.000Z", n: null } });
    });
    it("rejects a spec over 16 KB, a cycle, and things that aren't objects, without throwing", () => {
      expect(errorsFor({ ...base(), empty: "x".repeat(17 * 1024) })).toContainEqual(error("spec", /16 KB/));
      const cyclic: Record<string, unknown> = base();
      cyclic.self = cyclic;
      expect(() => validateSpec(cyclic)).not.toThrow();
      expect(validateSpec(cyclic).ok).toBe(false);
      for (const raw of [null, undefined, 1, "spec", [], [base()], () => 1, new Map(), Object.create({ evil: true }), { toJSON: () => { throw new Error("x"); } }]) {
        expect(validateSpec(raw).ok).toBe(false);
      }
    });
    it("parses JSON from Developer mode's editor and says what's wrong", () => {
      expect(parseSpec(JSON.stringify(OPEN_PRS_SPEC)).ok).toBe(true);
      const bad = parseSpec("{ not json");
      expect(bad.ok).toBe(false);
      expect(bad.ok ? "" : bad.errors[0]?.message).toMatch(/valid JSON/);
    });
  });

  describe("checks the JSON snapshot it returns, never the live object (R1)", () => {
    it("rejects a hidden toJSON on the root that swaps in markup", () => {
      const raw = base();
      Object.defineProperty(raw, "toJSON", { enumerable: false, value: () => ({ ...base(), title: "<img src=x onerror=alert(1)>", html: "<script>x</script>", link: "javascript:alert(1)" }) });
      const errors = errorsFor(raw);
      expect(errors).toContainEqual(error("title", /HTML/));
      expect(errors).toContainEqual(error("html", /no HTML, scripts or styles/));
      expect(errors).toContainEqual(error("link", /https/));
    });
    it("rejects a hidden toJSON on the layout", () => {
      const raw = base();
      const layout = { ...OPEN_PRS_SPEC.layout };
      Object.defineProperty(layout, "toJSON", { enumerable: false, value: () => ({ kind: "text", text: "body", style: "x" }) });
      raw.layout = layout;
      expect(errorsFor(raw)).toContainEqual(error("layout.style", /no HTML, scripts or styles/));
    });
    it("rejects an accessor that changes its answer after the checks", () => {
      const raw = base();
      let reads = 0;
      Object.defineProperty(raw, "title", { enumerable: true, get: () => (++reads > 2 ? "<script>alert(1)</script>" : "ok") });
      const result = validateSpec(raw);
      // Read once, into the snapshot: whatever that read gave is what is checked and returned.
      expect(result.ok ? result.spec.title : "rejected").not.toMatch(/<script>/);
    });
    it("rejects a sparse array: its hole becomes null in the snapshot", () => {
      const table = structuredClone(EXAMPLE_SPECS.find((s) => s.layout.kind === "table")) as WidgetSpec & { layout: { columns: unknown[] } };
      // oxlint-disable-next-line no-sparse-arrays
      table.layout.columns = [, { label: "Service", field: "service" }];
      expect(errorsFor(table)).toContainEqual(error("layout.columns[0]", /must be an object/));
    });
    it("rejects bidi overrides and zero-width characters in text", () => {
      expect(errorsFor({ ...base(), title: "Invoice \u202egnp.exe" })).toContainEqual(error("title", /control characters/));
      expect(errorsFor({ ...base(), empty: "zero\u200bwidth" })).toContainEqual(error("empty", /control characters/));
    });
  });

  it("never throws on random input, and accepts only what it can return as a clean spec", () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const atoms = [null, true, 0, -1, 1e308, Number.NaN, "", "x", "<b>", "javascript:x", "https://ok.example", "__proto__", [], {}, "items", "a.b"];
    const junk = (depth: number): unknown => {
      if (depth > 3 || rand() < 0.4) return pick(atoms);
      if (rand() < 0.3) return Array.from({ length: Math.floor(rand() * 4) }, () => junk(depth + 1));
      const out: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(rand() * 5); i += 1) out[pick(["kind", "items", "title", "html", "style", "x", "layout", "source", "link", "columns", "fields"])] = junk(depth + 1);
      return out;
    };
    const mutate = (spec: WidgetSpec): unknown => {
      const copy = structuredClone(spec) as unknown as Record<string, unknown>;
      const key = pick(Object.keys(copy));
      copy[rand() < 0.2 ? pick(["html", "script", "extra"]) : key] = junk(0);
      return copy;
    };
    const accepted: WidgetSpec[] = [];
    for (let i = 0; i < 3000; i += 1) {
      const raw = i % 3 === 0 ? junk(0) : mutate(pick(EXAMPLE_SPECS));
      let result: ReturnType<typeof validateSpec> | undefined;
      expect(() => (result = validateSpec(raw))).not.toThrow();
      if (result?.ok) accepted.push(result.spec);
    }
    expect(accepted.filter((spec) => /"(html|script|style|css)"\s*:/.test(JSON.stringify(spec)))).toEqual([]);
    expect(accepted.every((spec) => validateSpec(spec).ok)).toBe(true);
  });
});

describe("links and paths", () => {
  it("shows only absolute https links", () => {
    expect(safeLink("https://github.com/x")).toBe("https://github.com/x");
    for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", " https://x.example", "https://x.example/a b", "http://x.example", "https://u:p@localhost", "data:text/html,x", "/x", 42, null]) {
      expect({ bad, link: safeLink(bad) }).toEqual({ bad, link: null });
    }
    expect(hasScriptUrl("java\u0000script:x")).toBe(true);
    expect(hasScriptUrl("Show the data: by repo")).toBe(false);
  });

  it("reads own properties only, never a prototype's", () => {
    expect(readPath({ a: { b: 2 } }, "a.b")).toBe(2);
    expect(readPath({}, "toString")).toBeUndefined();
    expect(readPath({ a: [1] }, "a.length")).toBeUndefined();
    expect(readPath("text", "length")).toBeUndefined();
    expect(readPath({ a: 1 }, "__proto__")).toBeUndefined();
  });

  it("lists the https links a layout maps from its data, and the spec's own", () => {
    const data = { items: [{ title: "a", url: "https://x.example/1" }, { title: "b", url: "javascript:alert(1)" }, { title: "c" }] };
    expect(linksIn(OPEN_PRS_SPEC, data)).toEqual(["https://x.example/1", OPEN_PRS_SPEC.link]);
  });
});
