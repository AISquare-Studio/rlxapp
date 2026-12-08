/**
 * No demo data in the app (task #53): the native composition builds no FakeEngine, no made-up
 * fleet and no demo controls, and its code can't reach them.
 */
import { describe, expect, it, vi } from "vitest";
import { DeviceStore } from "../core/device.ts";
import { NativeEngine, NO_RUNS } from "../engine/adapter/nativeEngine.ts";
import { nativeFleetBackend } from "../fleet/backend.ts";

const built = vi.hoisted(() => ({ fakeEngine: 0, previewFleet: 0 }));

vi.mock("../engine/fake/FakeEngine.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../engine/fake/FakeEngine.ts")>();
  class CountedFakeEngine extends real.FakeEngine {
    constructor(...args: ConstructorParameters<typeof real.FakeEngine>) {
      super(...args);
      built.fakeEngine += 1;
    }
  }
  return { ...real, FakeEngine: CountedFakeEngine };
});

vi.mock("../fleet/preview.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../fleet/preview.ts")>();
  return {
    ...real,
    previewFleetBackend: (...args: Parameters<typeof real.previewFleetBackend>) => {
      built.previewFleet += 1;
      return real.previewFleetBackend(...args);
    },
  };
});

const sources = import.meta.glob<string>(["/src/**/*.{ts,tsx}"], { query: "?raw", import: "default", eager: true });

/**
 * The modules `entry` reaches at run time through static imports, bare side-effect ones
 * (`import "./x"`) included: type-only imports and dynamic import() aside.
 */
function reach(entry: string, files: Record<string, string> = sources): Set<string> {
  const seen = new Set<string>();
  // A spec as written (`./x.ts`), or without its extension (`./x`, `./dir` for its index).
  const resolve = (target: string) => [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`, `${target}/index.tsx`].find((path) => files[path] !== undefined);
  const walk = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const text = files[path] ?? "";
    for (const match of text.matchAll(/^\s*(?:(?:import|export)\s(?!type\s)[^;]*?from\s+|import\s*)"(\.{1,2}\/[^"]+)"/gm)) {
      const spec = match[1] ?? "";
      const dir = path.slice(0, path.lastIndexOf("/"));
      const parts = `${dir}/${spec}`.split("/");
      const out: string[] = [];
      for (const part of parts) {
        if (part === "..") out.pop();
        else if (part !== ".") out.push(part);
      }
      const target = resolve(out.join("/"));
      if (target) walk(target);
    }
  };
  walk(entry);
  return seen;
}

const FAKES = /\/engine\/fake\/|\/fleet\/preview\.ts$|\/core\/fake\/(hosts|FakeSsh)\.ts$|\/compose\/preview\.ts$|\/test\//;

describe("the native composition", () => {
  it("builds no FakeEngine and no made-up fleet, and passes no demo controls", async () => {
    const { nativeServices } = await import("./native.ts");
    const services = nativeServices(null, new DeviceStore(null));
    expect(services.engine).toBeInstanceOf(NativeEngine);
    expect(services.fleet).toBe(nativeFleetBackend);
    expect(services.demo).toBeUndefined();
    expect(built).toEqual({ fakeEngine: 0, previewFleet: 0 });
    // Nothing made up: no runs, and a run is refused in words.
    await expect(services.engine.runs()).resolves.toEqual([]);
    await expect(services.engine.run({ id: "r", kind: "task", prompt: "x", mount: { kind: "no_tools" }, needsConnectors: [], persist: false })).rejects.toThrow(NO_RUNS);
  });

  it("can't reach the fakes: neither from its module nor from main.tsx's static imports", () => {
    for (const entry of ["/src/compose/native.ts", "/src/main.tsx"]) {
      const reached = [...reach(entry)];
      expect(reached.length).toBeGreaterThan(3);
      expect(reached.filter((path) => FAKES.test(path))).toEqual([]);
    }
    // The preview's hosts load on demand, only off the native runtime.
    expect(sources["/src/main.tsx"]).toMatch(/platform\.runtime === "native"[\s\S]*import\("\.\/compose\/preview\.ts"\)/);
  });

  it("the walk does find the fakes where they are (the check can fail)", () => {
    expect([...reach("/src/compose/preview.ts")].some((path) => FAKES.test(path))).toBe(true);
  });

  it("the walk follows bare side-effect imports, with or without the extension, and not type-only ones", () => {
    const files = {
      "/src/a.ts": 'import "./b.ts";\nimport "./c";\nimport "./a.css";\nimport type { D } from "./d.ts";\n',
      "/src/b.ts": 'import "./dir";\n',
      "/src/c.tsx": "export {};\n",
      "/src/d.ts": "export type D = 1;\n",
      "/src/dir/index.ts": "export {};\n",
    };
    expect([...reach("/src/a.ts", files)].sort()).toEqual(["/src/a.ts", "/src/b.ts", "/src/c.tsx", "/src/dir/index.ts"]);
  });
});
