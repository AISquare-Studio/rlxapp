/**
 * Repository-wide rules the acceptance criteria state as greps, checked on every test run.
 */
import { describe, expect, it } from "vitest";
import appCss from "./App.css?raw";
import tokensCss from "./theme/tokens.css?raw";
import oxlintrc from "../.oxlintrc.json?raw";
import tsconfigApp from "../tsconfig.app.json?raw";
import tsconfigNode from "../tsconfig.node.json?raw";
import viteConfig from "../vite.config.ts?raw";
import cargoToml from "../src-tauri/Cargo.toml?raw";
import ciYml from "../.github/workflows/ci.yml?raw";
import tauriConf from "../src-tauri/tauri.conf.json?raw";
import tauriMacosConf from "../src-tauri/tauri.macos.conf.json?raw";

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
        // The executable's own path: the agents' register command must name the real file.
        .filter((line) => !/\/Contents\/MacOS\/rlxapp"/.test(line))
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
  it("builds the fakes only in the composition root: the UI compiles against Engine, FleetBackend, DemoControls and Core", () => {
    const tsx = files.filter(([path]) => path.endsWith(".tsx"));
    expect(tsx.filter(([, text]) => /\bFake(Engine|Core|Ssh)\b|\bfakeHosts\b|\bpreviewFleetBackend\b/.test(text)).map(([path]) => path)).toEqual([]);
    const builders = files.filter(([path, text]) => !path.includes("/fake/") && /\bnew Fake(Engine|Ssh)\(|\bfakeHosts\(|\bpreviewFleetBackend\(/.test(text)).map(([path]) => path);
    expect(builders.sort()).toEqual(["/src/compose/preview.ts", "/src/fleet/preview.ts", "/src/test/fakeServices.ts"]);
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
    const ui = files.filter(([path]) => /^\/src\/(widgets|screens|shell|sessions|ui|brand|state|theme|fleet)\//.test(path));
    expect(ui.length).toBeGreaterThan(20);
    expect(ui.filter(([, text]) => /from "[^"]*\/(engine|core)\/fake\//.test(text)).map(([path]) => path)).toEqual([]);
  });
});

describe("links", () => {
  it("never opens a window from main: links go through the core and the engine (Engine.openLink)", () => {
    const opening = /\bwindow\.open\(|globalThis\.open\b|\bopen\?\.\(/;
    expect(files.filter(([, text]) => opening.test(text)).map(([path]) => path)).toEqual([]);
  });
});

/**
 * The webview is the system's WebKit, as old as the Mac's Safari. The app sets no minimum macOS
 * (bundle.macOS.minimumSystemVersion), so Tauri's floor, 10.13, applies, and Safari before 16
 * lacks ES2023's array methods: calling one throws there. Copy first instead
 * (`[...list].reverse()`, `[...list].sort()`). Once the minimum is macOS 13 (Ventura shipped
 * Safari 16), this rule stops applying.
 *
 * Safari before 15.4 lacks ES2022's `.at()` (arrays and strings) too. Index instead
 * (`list[list.length - 1]`, or `.pop()` on a fresh `split()`). Once the minimum is macOS 12.3
 * (Monterey 12.3 shipped Safari 15.4; 12.0 to 12.2 had 15.0 to 15.3), that rule stops applying.
 *
 * Regex lookbehind, `(?<=…)` and `(?<!…)`, came later still, with Safari 16.4 (macOS 13.3): before
 * it, a script holding one doesn't even parse. Scan or split instead (FleetScreen's wordPieces).
 * Once the minimum is macOS 13.3, that rule stops applying.
 */
describe("the oldest WebKit the app allows", () => {
  const ES2023_ARRAY = /\.\s*(toReversed|toSorted|toSpliced|with|findLast|findLastIndex)\s*\(/;
  // Comments out, keeping their line breaks, so a line number is the file's.
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, "")).replace(/(^|[^:])\/\/.*$/gm, "$1");
  const minimum = (JSON.parse(tauriMacosConf).bundle?.macOS?.minimumSystemVersion ?? JSON.parse(tauriConf).bundle?.macOS?.minimumSystemVersion) as
    | string
    | undefined;
  /** Whether a floor (minimumSystemVersion; none is Tauri's, 10.13) lets a macOS before major.minor run the app. A missing minor is 0: "12" is 12.0. */
  const allowsBefore = (floor: string | undefined, major: number, minor: number) => {
    const [floorMajor = 0, floorMinor = 0] = (floor ?? "10.13").split(".").map(Number);
    return floorMajor < major || (floorMajor === major && floorMinor < minor);
  };
  const allowsBefore13 = allowsBefore(minimum, 13, 0);
  // `.at(`, an array's or a string's: ES2022, Safari 15.4.
  const ES2022_AT = /\.\s*at\s*\(/;
  const allowsBefore12_3 = allowsBefore(minimum, 12, 3);
  // A regex lookbehind: Safari 16.4.
  const LOOKBEHIND = /\(\?<[=!]/;
  const allowsBefore13_3 = allowsBefore(minimum, 13, 3);
  // The calm lint runs under Node (`npm run lint`) and in vitest, never in the webview.
  const NOT_IN_THE_APP = ["/src/theme/calmLint.ts"];

  it("reads a floor's missing minor as 0, and no floor as Tauri's 10.13", () => {
    // "12" is 12.0, before 12.3: the .at( rule still applies.
    expect(allowsBefore("12", 12, 3)).toBe(true);
    expect(allowsBefore("12.2", 12, 3)).toBe(true);
    expect(allowsBefore("12.3", 12, 3)).toBe(false);
    expect(allowsBefore("13", 12, 3)).toBe(false);
    expect(allowsBefore("13", 13, 0)).toBe(false);
    expect(allowsBefore("13", 13, 3)).toBe(true);
    expect(allowsBefore("13.3", 13, 3)).toBe(false);
    expect(allowsBefore("11", 12, 3)).toBe(true);
    for (const [major, minor] of [[12, 3], [13, 0], [13, 3]] as const) expect(allowsBefore(undefined, major, minor)).toBe(true);
    expect(allowsBefore("10.13", 10, 14)).toBe(true);
    expect(allowsBefore("10.13", 10, 13)).toBe(false);
  });

  it("finds each ES2023 array method, and not its ES2022 form or a comment", () => {
    for (const call of ["a.toReversed()", "a.toSorted((x, y) => x - y)", "a.toSpliced(0, 1)", "a.with(0, 1)", "a?.findLast(f)", "a\n  .findLastIndex(f)"]) {
      expect(ES2023_ARRAY.test(code(call))).toBe(true);
    }
    for (const fine of ["[...a].reverse()", "a.slice().sort()", "a.find(f)", "// a.toSorted()", "/* a.with(0, 1) */", "withRetry()", "a.within(1)"]) {
      expect(ES2023_ARRAY.test(code(fine))).toBe(false);
    }
  });

  it("finds .at(, an array's or a string's, and not a word that ends in at, a property or a comment", () => {
    for (const call of ["a.at(-1)", "a?.at(0)", 's.split("/").at(-1)', "a . at (1)", "x = list.at(i) ?? y"]) {
      expect(ES2022_AT.test(code(call))).toBe(true);
    }
    for (const fine of ["a[a.length - 1]", 's.split("/").pop()', "a.flat()", "a.atan(1)", "e.at >= t0", "format(x)", "// a.at(-1)", "/* a.at(-1) */"]) {
      expect(ES2022_AT.test(code(fine))).toBe(false);
    }
  });

  it.skipIf(!allowsBefore12_3)("uses no .at( in app code while macOS before 12.3 may run it", () => {
    const offenders = files.flatMap(([path, text]) =>
      code(text)
        .split("\n")
        .flatMap((line, i) => (ES2022_AT.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  it.skipIf(!allowsBefore13)("uses no ES2023 array method in app code while macOS before 13 may run it", () => {
    const offenders = files.flatMap(([path, text]) =>
      code(text)
        .split("\n")
        .flatMap((line, i) => (ES2023_ARRAY.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  it("finds a regex lookbehind, and not a lookahead, a named group or a comment", () => {
    for (const re of ["/(?<=\\/)/", "/(?<![\\w-])\\d/g", 'new RegExp("(?<=a)b")']) {
      expect(LOOKBEHIND.test(code(re))).toBe(true);
    }
    for (const fine of ["/(?=a)/", "/(?!a)/", "/(?<year>\\d{4})/", "// (?<=a)", "/* (?<!a) */"]) {
      expect(LOOKBEHIND.test(code(fine))).toBe(false);
    }
  });

  it.skipIf(!allowsBefore13_3)("uses no regex lookbehind in app code while macOS before 13.3 may run it", () => {
    const app = files.filter(([path]) => !NOT_IN_THE_APP.includes(path));
    const offenders = app.flatMap(([path, text]) =>
      code(text)
        .split("\n")
        .flatMap((line, i) => (LOOKBEHIND.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(app.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
    // What's left out stays out of the app: no other file names it.
    const names = NOT_IN_THE_APP.map((path) => path.slice(path.lastIndexOf("/") + 1).replace(/\.ts$/, ""));
    expect(app.filter(([, text]) => names.some((name) => text.includes(name))).map(([path]) => path)).toEqual([]);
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


/**
 * The developer pivot (2026-12-05) moved the general-user app to deprecated/: kept, out of every
 * build and check. Nothing that builds may reach into it (deprecated/README.md says how to bring a
 * piece back).
 */
describe("deprecated/", () => {
  // Every file that builds, tests or configures something: the web UI, its tests, scripts and
  // configs, CI, and the Rust core with its manifest and configs. (This file is left out: its
  // self-test below holds paths into deprecated/, as strings.)
  const web = Object.entries(
    import.meta.glob<string>(["/src/**/*.{ts,tsx,css}", "/index.html", "/e2e/**/*.{ts,mjs}", "/scripts/**/*.{mjs,js,sh}", "/vite.config.ts", "/playwright.config.ts", "/package.json", "/tsconfig*.json"], {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )
    .filter(([path]) => path !== "/src/repo.test.ts")
    .concat([
      ["/.oxlintrc.json", oxlintrc],
      ["/.github/workflows/ci.yml", ciYml],
    ]);
  const rust = Object.entries(
    import.meta.glob<string>(["/src-tauri/src/**/*.{rs,js,html}", "/src-tauri/build.rs", "/src-tauri/*.{toml,json}", "/src-tauri/capabilities/*.json", "/src-tauri/linux/*"], {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  );

  /** A file's comment lines, by its kind: they may name deprecated/ (that's prose, not a path). */
  const commentLine = (path: string): RegExp =>
    /\.(sh|ya?ml|toml)$|\/linux\//.test(path) ? /^\s*#/ : /\.html$/.test(path) ? /^\s*(<!--|\/\/|\/\*|\*)/ : /\.rs$/.test(path) ? /^\s*\/\// : /^\s*(\/\/|\/\*|\*)/;
  /** The string literals a file's language has: Rust and JSON quote only with ", TOML with " and '. */
  const quotes = (path: string) => (/\.(rs|json)$/.test(path) ? `"` : /\.toml$/.test(path) ? `"'` : `"'\``);
  /** Shell words need no quotes: in a script, any mention outside a comment is a path. */
  const shell = (path: string) => /\.sh$|\/linux\//.test(path);
  /** The globs that exclude the whole folder, and the one file each may sit in. */
  const EXCLUDES: Record<string, string[]> = { "/vite.config.ts": ["**/deprecated/**", "deprecated/**"], "/.oxlintrc.json": ["deprecated/**"] };

  /**
   * Every path into deprecated/ a file holds outside its comments: an import, an include!, a
   * #[path], a manifest's path or build, a config's path (testDir, an alias, a tsconfig path,
   * frontendDist, resources), an HTML src or href, a CSS url(), a script's command. Each is a
   * string literal (or an unquoted url(), or any word of a shell script) that names deprecated/;
   * prose in a comment is not.
   */
  function pathsIntoDeprecated(path: string, text: string): string[] {
    const comment = commentLine(path);
    const q = quotes(path);
    const literal = new RegExp(`([${q}])((?:\\\\.|(?!\\1)[^\\\\\\n])*)\\1`, "g");
    const into = /(^|[^\w-])deprecated\//;
    const allowed = EXCLUDES[path] ?? [];
    const hits: string[] = [];
    for (const line of text.split("\n")) {
      if (comment.test(line)) continue;
      if (shell(path)) {
        if (into.test(line)) hits.push(`${path}: ${line.trim()}`);
        continue;
      }
      for (const m of line.matchAll(literal)) {
        const value = m[2] ?? "";
        if (into.test(value) && !allowed.includes(value)) hits.push(`${path}: ${value}`);
      }
      const url = /url\(\s*([^"'\s)][^)]*)\)/.exec(line)?.[1];
      if (url && into.test(url)) hits.push(`${path}: url(${url})`);
    }
    return hits;
  }

  it("is reachable from nothing in src/, e2e/, scripts/, CI or the web configs", () => {
    expect(web.length).toBeGreaterThan(80);
    expect(web.some(([path]) => path === "/src/core/fake/FakeCore.ts")).toBe(true);
    expect(web.some(([path]) => path === "/index.html")).toBe(true);
    expect(web.flatMap(([path, text]) => pathsIntoDeprecated(path, text))).toEqual([]);
  });

  it("is reachable from nothing in src-tauri/: no module path, include, manifest or config path", () => {
    for (const file of ["/src-tauri/src/lib.rs", "/src-tauri/build.rs", "/src-tauri/Cargo.toml", "/src-tauri/tauri.conf.json", "/src-tauri/capabilities/default.json"]) {
      expect({ file, found: rust.some(([path]) => path === file) }).toEqual({ file, found: true });
    }
    expect(rust.flatMap(([path, text]) => pathsIntoDeprecated(path, text))).toEqual([]);
    // The moved modules are gone from the crate: nothing declares them any more.
    const lib = rust.find(([path]) => path === "/src-tauri/src/lib.rs")?.[1] ?? "";
    expect(lib).not.toMatch(/\bmod (widget_host|e2e)\b/);
  });

  it("the check above catches every kind of path into it, and not prose about it (it tests something)", () => {
    const caught: [string, string][] = [
      ["/src/x.ts", 'import { route } from "../../deprecated/src/core/accounts.ts";'],
      ["/src/x.ts", "export * from '../deprecated/src/core/pending.ts';"],
      ["/src/x.ts", 'const m = await import("../deprecated/src/screens/Pending.tsx");'],
      ["/src/x.ts", 'import.meta.glob(["/deprecated/src/**/*.ts"]);'],
      ["/src/x.ts", "const at = `${root}/deprecated/src/App.css`;"],
      ["/src/App.css", '@import "../deprecated/src/App.css";'],
      ["/src/App.css", ".x { background: url(../deprecated/docs/gallery/rlx-05-home.png); }"],
      ["/index.html", '<script type="module" src="/deprecated/src/main.tsx"></script>'],
      ["/index.html", '<link rel="stylesheet" href="/deprecated/src/App.css">'],
      ["/playwright.config.ts", '  testDir: "deprecated/e2e/web",'],
      ["/vite.config.ts", '    alias: { "@old": "/deprecated/src" },'],
      ["/vite.config.ts", '    include: ["deprecated/src/**/*.test.{ts,tsx}"],'],
      ["/tsconfig.app.json", '  "include": ["src", "deprecated/src"]'],
      ["/scripts/x.sh", 'node "$ROOT/deprecated/e2e/native/probe.mjs"'],
      ["/scripts/x.sh", "if node deprecated/e2e/native/probe.mjs; then"],
      ["/src-tauri/linux/rlx.desktop", "Icon=../deprecated/src-tauri/icons/rlx.png"],
      ["/src-tauri/src/lib.rs", '#[path = "../../deprecated/src-tauri/src/widget_host/mod.rs"]'],
      ["/src-tauri/src/lib.rs", 'const HOST: &str = include_str!("../../deprecated/src-tauri/src/widget_host/host.html");'],
      ["/src-tauri/src/lib.rs", 'include!("../../deprecated/src-tauri/src/e2e/mod.rs");'],
      ["/src-tauri/build.rs", '    println!("cargo:rerun-if-changed=../deprecated/src-tauri/build.rs");'],
      ["/src-tauri/Cargo.toml", 'build = "../deprecated/src-tauri/build.rs"'],
      ["/src-tauri/Cargo.toml", 'old = { path = "../deprecated/src-tauri" }'],
      ["/src-tauri/Cargo.toml", "old = { path = '../deprecated/src-tauri' }"],
      ["/src-tauri/Cargo.toml", "build = '../deprecated/src-tauri/build.rs'"],
      ["/src-tauri/tauri.conf.json", '    "frontendDist": "../deprecated/dist",'],
      ["/src-tauri/tauri.conf.json", '    "resources": ["../deprecated/docs/gallery/*.png"]'],
    ];
    for (const [path, line] of caught) expect({ path, line, caught: pathsIntoDeprecated(path, line).length > 0 }).toEqual({ path, line, caught: true });
    const prose: [string, string][] = [
      ["/src/x.ts", "// the old Home is in deprecated/src/screens/Home.tsx"],
      ["/src/x.ts", " * are in deprecated/src/engine/demo.ts."],
      ["/src/x.ts", ' * connector widget, "Using account") are in deprecated/src/screens/Home.tsx.'],
      ["/src/x.ts", 'toast("Moved"); // see deprecated/README.md'],
      ["/src-tauri/src/lib.rs", "//! kept in deprecated/src-tauri/ (the developer pivot)"],
      ["/src-tauri/Cargo.toml", "# app's widgets webview, kept in deprecated/src-tauri/src/widget_host/."],
      ["/scripts/x.sh", "# The probe is kept in deprecated/e2e/native/."],
      ["/vite.config.ts", '      ignored: ["**/src-tauri/**", "**/deprecated/**"],'],
      ["/vite.config.ts", '    exclude: [...configDefaults.exclude, "deprecated/**"],'],
      ["/.oxlintrc.json", '    "deprecated/**"'],
      ["/src/x.ts", 'const notDeprecated = "undeprecated/thing";'],
    ];
    for (const [path, line] of prose) expect({ path, line, hits: pathsIntoDeprecated(path, line) }).toEqual({ path, line, hits: [] });
    // An exclusion glob counts only in the config that excludes with it.
    expect(pathsIntoDeprecated("/playwright.config.ts", '  testIgnore: ["deprecated/**"],')).not.toEqual([]);
  });

  it("is outside every build and check: tsc, vitest, oxlint, the calm lint, cargo, CI and the bundle", () => {
    // tsc: each project includes only its own folders (the configs are JSON with comments).
    expect(tsconfigApp).toMatch(/"include": \["src"\]/);
    expect(tsconfigNode).toMatch(/"include": \["vite\.config\.ts", "playwright\.config\.ts", "e2e"\]/);
    // vitest: includes start at src/, scripts/ and e2e/native/, and deprecated/ is excluded outright.
    expect(viteConfig).toMatch(/include: \["src\/\*\*\/\*\.test\.\{ts,tsx\}"/);
    expect(viteConfig).toMatch(/exclude: \[[^\]]*"deprecated\/\*\*"/);
    // oxlint lints the whole tree unless told otherwise.
    expect((JSON.parse(oxlintrc) as { ignorePatterns: string[] }).ignorePatterns).toContain("deprecated/**");
    // The calm lint walks src/ only.
    expect(web.find(([path]) => path === "/scripts/lint-calm.mjs")?.[1]).toMatch(/readdirSync\(join\(root, "src"\)/);
    // cargo builds src-tauri/ alone: no workspace that could pull deprecated/src-tauri in.
    expect(cargoToml).not.toMatch(/\[workspace\]/);
    // CI runs no deprecated check (the widget isolation probe moved with its module).
    expect(ciYml).not.toMatch(/deprecated\/|probe\.mjs|--features e2e/);
    // The bundle is what index.html reaches: main.tsx, which reaches nothing in deprecated/ (above).
    expect(web.find(([path]) => path === "/index.html")?.[1]).toMatch(/src="\/src\/main\.tsx"/);
  });
});

describe("CI", () => {
  /** A step of ci.yml by its name: its lines, up to the next step or comment block. */
  const step = (name: string) => {
    const lines = ciYml.split("\n");
    const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
    const end = lines.findIndex((line, i) => i > start && /^ {6}(- |#)/.test(line));
    return start < 0 ? "" : lines.slice(start, end < 0 ? undefined : end).join("\n");
  };

  it("never lets the Linux apt-get hold a job: a time limit, apt's own retries, and one more try of the whole install", () => {
    const apt = step("Install Linux system dependencies (WebKitGTK 4.1, its WebDriver, xvfb)");
    expect(apt).toMatch(/^ {8}timeout-minutes: (\d|10)$/m);
    const calls = apt.match(/sudo apt-get [^\n]*/g) ?? [];
    expect(calls.length).toBe(2);
    for (const call of calls) expect(call).toMatch(/-o Acquire::Retries=[1-9] -o Acquire::http::Timeout=\d+ (update|install)/);
    expect(apt).toMatch(/^ {10}apt_install \|\| \{[^\n]*apt_install; \}$/m);
  });
});
