/**
 * Repository-wide rules the acceptance criteria state as greps, checked on every test run.
 */
import { describe, expect, it } from "vitest";
import appCss from "./App.css?raw";
import tokensCss from "./theme/tokens.css?raw";

const sources = import.meta.glob<string>(["/src/**/*.{ts,tsx}", "/index.html"], { query: "?raw", import: "default", eager: true });
const files = Object.entries(sources).filter(([path]) => !/\.test\.tsx?$/.test(path));

describe("source rules", () => {
  it("defines APP_HOMEPAGE_URL exactly once, as the repository URL", () => {
    const definitions = files.flatMap(([path, text]) =>
      [...text.matchAll(/APP_HOMEPAGE_URL\s*=\s*"([^"]+)"/g)].map((m) => [path, m[1]] as const),
    );
    expect(definitions).toEqual([["/src/brand/homepage.ts", "https://github.com/AISquare-Studio/rlxapp"]]);
    const raw = files.filter(([path, text]) => path !== "/src/brand/homepage.ts" && text.includes("github.com/AISquare-Studio/rlxapp"));
    expect(raw.map(([path]) => path)).toEqual([]);
  });

  it("calls the core only from the engine adapter", () => {
    const callers = files.filter(([, text]) => text.includes("invoke(")).map(([path]) => path);
    expect(callers).toEqual(["/src/engine/adapter/native.ts"]);
  });

  it("never shows the repo name rlxapp to users", () => {
    const offenders = files.flatMap(([path, text]) =>
      text
        .split("\n")
        .filter((line) => /rlxapp/.test(line))
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .filter((line) => !/github\.com\/AISquare-Studio\/rlxapp/.test(line))
        .map((line) => `${path}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  it("respects prefers-reduced-motion and shows a focus ring on every control", () => {
    expect(tokensCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation-duration: 0ms !important/);
    expect(appCss).toMatch(/:focus-visible\s*\{\s*outline: var\(--rlx-focus-width\) solid var\(--rlx-focus-color\)/);
    expect(tokensCss).toMatch(/--rlx-focus-width: 2px;/);
    expect(tokensCss).toMatch(/--rlx-focus-color: var\(--rlx-primary\);/);
  });
});

describe("fixtures", () => {
  it("hold no email addresses anywhere in the source or its tests: accounts are labels only (task #23)", () => {
    const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
    const all = Object.entries(import.meta.glob<string>(["/src/**/*.{ts,tsx}", "/e2e/web/**/*.ts", "/index.html"], { query: "?raw", import: "default", eager: true }));
    expect(all.some(([path]) => path === "/src/engine/fake/data.ts")).toBe(true);
    expect(all.filter(([, text]) => email.test(text)).map(([path]) => path)).toEqual([]);
  });
});

describe("engine home", () => {
  it("never names the owner's real rlx home in source, outside the guard that refuses it", () => {
    const real = new RegExp(["\\.", "aisquare\\b"].join(""));
    const offenders = files.filter(([path, text]) => path !== "/src/engine/adapter/home.ts" && real.test(text)).map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});

describe("the core seam", () => {
  it("builds the fakes only in the composition root: the UI compiles against Engine, DeveloperEngine, DemoControls and Core", () => {
    const tsx = files.filter(([path]) => path.endsWith(".tsx"));
    expect(tsx.filter(([, text]) => /\bFake(Engine|Core|Ssh)\b|\bfakeHosts\b/.test(text)).map(([path]) => path)).toEqual(["/src/main.tsx"]);
  });

  it("identifies runs by jobId and agentId, never by parsing a run's title or prompt", () => {
    const parsing = /AGENT_PREFIX|CHAT_PREFIX|BRIEFING_ROLE|agentOfRun|\btitle\.(startsWith|endsWith|slice|split|indexOf|match)\(|\bprompt\.(startsWith|endsWith|slice|indexOf|includes)\(/;
    const offenders = files.flatMap(([path, text]) =>
      text
        .split("\n")
        .filter((line) => parsing.test(line))
        .map((line) => `${path}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  it("writes to this device's storage only through the device store (fakes aside: the preview's fake host)", () => {
    const writers = files.filter(([path, text]) => !path.includes("/fake/") && /\.(setItem|removeItem)\(/.test(text)).map(([path]) => path);
    expect(writers).toEqual(["/src/core/device.ts"]);
  });

  it("runs widget data jobs only in the core, never from React", () => {
    const react = files.filter(([path]) => path.endsWith(".tsx") || path === "/src/engine/hooks.ts");
    const offenders = react.filter(([, text]) => /widget_refresh|useEngineData/.test(text)).map(([path]) => path);
    expect(offenders).toEqual([]);
    // React keeps no widget data of its own: it reads the core's snapshot. The Ask flow's
    // WidgetAuthor run is the core's too (Core.proposeWidget).
    expect(react.filter(([, text]) => /engine\.run\(/.test(text)).map(([path]) => path).sort()).toEqual(["/src/screens/Runs.tsx"]);
  });

  it("keeps the fakes' data out of the UI: components import the core's contracts, never engine/fake or core/fake", () => {
    const ui = files.filter(([path]) => /^\/src\/(widgets|screens|shell|chat|agents|ui|brand|state)\//.test(path));
    expect(ui.filter(([, text]) => /from "[^"]*\/(engine|core)\/fake\//.test(text)).map(([path]) => path)).toEqual([]);
  });
});

describe("links", () => {
  it("never opens a window from main: links go through the core and the engine (Engine.openLink)", () => {
    const opening = /\bwindow\.open\(|globalThis\.open\b|\bopen\?\.\(/;
    expect(files.filter(([, text]) => opening.test(text)).map(([path]) => path)).toEqual([]);
  });
});

describe("declarative widgets", () => {
  it("render as escaped React in main: no frame, no widgets webview, no HTML sink, no raw URL", () => {
    const declarative = files.filter(([path]) => path.startsWith("/src/widgets/declarative/"));
    expect(declarative.length).toBeGreaterThanOrEqual(4);
    const banned = /<iframe|srcDoc|srcdoc|widgetSource|widgetHost|dangerouslySetInnerHTML|innerHTML|\bhref=|window\.open|location\.href/;
    expect(declarative.filter(([, text]) => banned.test(text)).map(([path]) => path)).toEqual([]);
  });
});

