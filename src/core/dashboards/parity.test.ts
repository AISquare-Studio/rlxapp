/**
 * The TS checks and the Rust store's agree: ./fixtures/specs.json and ./fixtures/configs.json hold
 * every case with the TS answer, and ./fixtures/spec-keys.json every object's allowed keys;
 * this test keeps them current, and the Rust tests (src-tauri/src/dashboards/tests.rs) give the
 * same answers and allow the same keys. `UPDATE_FIXTURES=1` rewrites them.
 */
import { describe, expect, it } from "vitest";
import { EXAMPLE_SPECS } from "../widgetExamples.ts";
import { SPEC_KEYS, validateSpec, type SpecError } from "../widgetSpec.ts";
import { checkConfig, checkState, type SchemaError } from "./catalog.ts";
import { configCases } from "./configCases.ts";
import configsJson from "./fixtures/configs.json?raw";
import specKeysJson from "./fixtures/spec-keys.json?raw";
import specsJson from "./fixtures/specs.json?raw";
import { specCases } from "./specCases.ts";

const stored: Record<string, string> = { "specs.json": specsJson, "spec-keys.json": specKeysJson, "configs.json": configsJson };
const env = (globalThis as { process?: { env: Record<string, string | undefined>; cwd: () => string } }).process;

/** Errors in a stable order: the Rust side keeps object keys sorted, so order isn't compared. */
const sorted = <T extends { path: string; message: string }>(errors: T[]): T[] =>
  [...errors].map(({ path, message }) => ({ path, message }) as T).sort((a, b) => (a.path + a.message < b.path + b.message ? -1 : a.path + a.message > b.path + b.message ? 1 : 0));

function specFixtures() {
  return specCases().map(({ name, spec }) => {
    const result = validateSpec(spec);
    return { name, spec, errors: result.ok ? [] : sorted<SpecError>(result.errors) };
  });
}

function configFixtures() {
  return configCases().map((entry) => {
    if (entry.check === "state") return { ...entry, errors: sorted<SchemaError>(checkState(entry.type, entry.value)) };
    const result = checkConfig(entry.type, entry.value);
    return result.ok ? { ...entry, errors: [], config: result.config } : { ...entry, errors: sorted<SchemaError>(result.errors) };
  });
}

/** The fixture file's text, rewritten first under UPDATE_FIXTURES, and what it should be. */
async function current(name: string, fixtures: unknown): Promise<{ stored: string | undefined; text: string }> {
  const text = `${JSON.stringify(fixtures, null, 1)}\n`;
  if (!env?.env.UPDATE_FIXTURES) return { stored: stored[name], text };
  const fs = (await import(/* @vite-ignore */ "node:fs" as string)) as { writeFileSync: (path: string, text: string) => void };
  fs.writeFileSync(`${env.cwd()}/src/core/dashboards/fixtures/${name}`, text);
  return { stored: text, text };
}

const OUT_OF_DATE = "out of date: UPDATE_FIXTURES=1 npx vitest run src/core/dashboards";

describe("the spec fixtures both validators are held to", () => {
  it("are current: every case with the TS validator's answer", async () => {
    const { stored: file, text } = await current("specs.json", specFixtures());
    expect(file, `specs.json is ${OUT_OF_DATE}`).toBe(text);
  });

  it("hold every example spec, accepted, and rejections of every kind", () => {
    const fixtures = specFixtures();
    for (const spec of EXAMPLE_SPECS) expect(fixtures.find((f) => f.name === `example ${spec.id}`)?.errors).toEqual([]);
    expect(fixtures.filter((f) => f.errors.length === 0).length).toBeGreaterThan(20);
    expect(fixtures.filter((f) => f.errors.length > 0).length).toBeGreaterThan(300);
  });
});

describe("the allowed keys both validators are held to", () => {
  it("are current: every object's required and optional keys, by shape", async () => {
    const { stored: file, text } = await current("spec-keys.json", SPEC_KEYS);
    expect(file, `spec-keys.json is ${OUT_OF_DATE}`).toBe(text);
  });
});

describe("the config fixtures both stores are held to", () => {
  it("are current: every case with the TS answer", async () => {
    const { stored: file, text } = await current("configs.json", configFixtures());
    expect(file, `configs.json is ${OUT_OF_DATE}`).toBe(text);
  });
});
