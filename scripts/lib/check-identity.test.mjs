// The checks' own app identity (scripts/lib/check-identity.sh): every scripts/mac-*.sh runs the
// check build (studio.aisquare.rlx.check), never rlx itself (studio.aisquare.rlx), whose
// identifier keys the owner's app data. These run the lib and each script on throwaway fakes
// in a temp folder: a fake rlx bundle and binary that would leave a mark if anything ran them,
// and fake open, lsappinfo, pgrep, osascript, tmux and npm on PATH. Nothing real is launched,
// built or read. macOS only, as the scripts are.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..");
const scripts = resolve(root, "scripts");
const lib = resolve(__dirname, "check-identity.sh");
const CHECK_ID = "studio.aisquare.rlx.check";
const STOCK_ID = "studio.aisquare.rlx";
const REFUSED = "never rlx itself (studio.aisquare.rlx)";

const macScripts = readdirSync(scripts)
  .filter((f) => /^mac-.*\.sh$/.test(f))
  .sort();

/** A value the lib sets (`NAME=value` on a line of its own), read as text: this part runs on every OS. */
function libValue(name) {
  return readFileSync(lib, "utf8").match(new RegExp(`^${name}=(\\S+)$`, "m"))?.[1];
}

describe("the check build's identity", () => {
  const overlay = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.check.conf.json"), "utf8"));
  const stock = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));

  it("is the overlay's, apart from rlx's own", () => {
    expect(libValue("CHECK_CONFIG")).toBe("src-tauri/tauri.check.conf.json");
    expect(libValue("CHECK_ID")).toBe(overlay.identifier);
    expect(libValue("CHECK_NAME")).toBe(overlay.productName);
    expect(libValue("STOCK_ID")).toBe(stock.identifier);
    expect(overlay.identifier).toBe(CHECK_ID);
    expect(stock.identifier).toBe(STOCK_ID);
    expect(overlay.productName).not.toBe(stock.productName);
    // Only the identity: the app under check is the same app.
    expect(Object.keys(overlay).sort()).toEqual(["$schema", "identifier", "productName"]);
  });

  it("is named by nothing rlx itself is built from, so a release binary never holds it", () => {
    const sources = readdirSync(join(root, "src-tauri", "src"), { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".rs"))
      .map((d) => join(d.parentPath, d.name))
      .concat([join(root, "src-tauri", "tauri.conf.json"), join(root, "src-tauri", "tauri.macos.conf.json")]);
    expect(sources.length).toBeGreaterThan(5);
    expect(sources.filter((file) => readFileSync(file, "utf8").includes(CHECK_ID))).toEqual([]);
  });
});

describe.skipIf(process.platform !== "darwin")("check-identity.sh", () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-check-identity-"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const run = (body, env = {}) =>
    spawnSync("bash", ["-c", `set -euo pipefail; source "$LIB"; ${body}`], {
      encoding: "utf8",
      env: { ...process.env, LIB: lib, ...env },
    });

  it("requires a check bundle, and a check binary in it", () => {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    const stock = fakeBundle(work, "rlx", STOCK_ID, `${STOCK_ID} ${STOCK_ID}.service`);
    const relabelled = fakeBundle(work, "relabelled", CHECK_ID, STOCK_ID);
    expect(run(`require_check_app t "${check.app}"; echo ok`).stdout.trim()).toBe("ok");
    expect(run(`require_check_app t "${check.app}/"; echo ok`).stdout.trim()).toBe("ok");
    expect(run(`require_check_app t "${check.exe}"; echo ok`).stdout.trim()).toBe("ok");
    for (const target of [stock.app, stock.exe, relabelled.app, relabelled.exe, join(work, "none.app")]) {
      const result = run(`require_check_app t "${target}"; echo went on`);
      expect([result.status, result.stdout]).toEqual([2, ""]);
      expect(result.stderr).toContain(REFUSED);
    }
  });

  it("requires a bare binary to be built as the check build", () => {
    const check = fakeBinary(work, "check-rlxapp", `the config: ${CHECK_ID}`);
    const stock = fakeBinary(work, "stock-rlxapp", `the config: ${STOCK_ID}, ${STOCK_ID}.service`);
    expect(run(`require_check_app t "${check}"; echo ok`).stdout.trim()).toBe("ok");
    for (const target of [stock, join(work, "missing")]) {
      const result = run(`require_check_app t "${target}"; echo went on`);
      expect([result.status, result.stdout]).toEqual([2, ""]);
      expect(result.stderr).toContain(`wasn't built as ${CHECK_ID}`);
    }
  });

  it("lists the owner's app data with each file's hash, and every place that isn't there", () => {
    const home = join(work, "home");
    const support = join(home, "Library", "Application Support", STOCK_ID);
    mkdirSync(join(support, "nested"), { recursive: true });
    writeFileSync(join(support, "dashboards.json"), '{"version":1}');
    writeFileSync(join(support, "nested", "b"), "b");
    // The check build's own data is not the owner's.
    mkdirSync(join(home, "Library", "Application Support", CHECK_ID), { recursive: true });
    writeFileSync(join(home, "Library", "Application Support", CHECK_ID, "dashboards.json"), "{}");
    const listing = () => run("app_data_listing", { HOME: home }).stdout;

    const before = listing();
    const lines = before.trim().split("\n");
    expect(lines.filter((l) => l.startsWith("absent "))).toHaveLength(6);
    expect(lines).toContain(`entry ${support}`);
    expect(lines).toContain(`entry ${join(support, "nested")}`);
    const file = lines.find((l) => l.endsWith(`${support}/dashboards.json`));
    expect(file).toMatch(/^[0-9a-f]{64} 13 \d+ /);
    expect(before).not.toContain(CHECK_ID);
    expect(listing()).toBe(before);

    writeFileSync(join(support, "dashboards.json"), '{"version":2}');
    expect(listing()).not.toBe(before);
  });
});

// Each mac-*.sh, handed rlx itself, refuses (exit 2) before it launches, builds or asks anything.
describe.skipIf(process.platform !== "darwin")("every scripts/mac-*.sh refuses rlx's own identity", () => {
  let work;
  let marks;
  let stock;
  let bare;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-check-scripts-"));
    marks = join(work, "marks");
    mkdirSync(marks);
    const bin = join(work, "bin");
    mkdirSync(bin);
    // Anything that would launch, build or drive leaves a mark; lsappinfo and pgrep find nothing.
    for (const tool of ["open", "osascript", "tmux", "npm", "screencapture"]) {
      writeExecutable(join(bin, tool), `#!/bin/sh\necho "$0 $*" >> "${marks}/${tool}"\nexit 1\n`);
    }
    writeExecutable(join(bin, "lsappinfo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    stock = fakeBundle(work, "rlx", STOCK_ID, `${STOCK_ID}\necho ran >> "${marks}/app"`);
    bare = fakeBinary(work, "rlxapp", `${STOCK_ID}\necho ran >> "${marks}/app"`);
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** Each script, and the ways it can be handed an app. */
  const cases = () => ({
    "mac-dashboard-idle.sh": [["--app", bare], ["--app", stock.exe]],
    "mac-fleet-idle.sh": [["--app", bare], ["--app", stock.exe]],
    "mac-native-check.sh": [["--app", stock.app], ["--app", stock.app, "--dry-run"], ["--app", stock.app, "--install"]],
    "mac-terminal-check.sh": [["--app", bare], ["--app", stock.exe], ["--app", bare, "--no-measure"]],
    "mac-window-shot.sh": [[stock.app, join(work, "shot.png")]],
  });

  it("covers every mac-*.sh", () => {
    expect(Object.keys(cases()).sort()).toEqual(macScripts);
  });

  for (const script of macScripts) {
    it(`${script}: refuses rlx itself before launching anything`, () => {
      const runs = cases()[script];
      expect(runs?.length).toBeGreaterThan(0);
      for (const args of runs) {
        const result = spawnSync("bash", [join(scripts, script), ...args], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, RLX_INSTALL_DIR: join(work, "Applications") },
        });
        expect({ args, status: result.status }).toEqual({ args, status: 2 });
        expect(result.stderr).toContain(REFUSED);
        expect(readdirSync(marks)).toEqual([]);
        expect(existsSync(join(work, "shot.png"))).toBe(false);
      }
    });
  }

  // The same, read from each script: it takes the identity from the lib and checks the app
  // before its first launch (`open`, or the binary run directly).
  for (const script of macScripts) {
    it(`${script}: checks the app's identity before its first launch`, () => {
      const lines = readFileSync(join(scripts, script), "utf8").split("\n");
      const at = (re) => lines.findIndex((l) => !/^\s*#/.test(l) && re.test(l));
      const sources = at(/^source "\$ROOT\/scripts\/lib\/check-identity\.sh"$/);
      const required = at(/^\s*require_check_app\s/);
      const launch = at(/^\s*(open\s|"\$(app|EXE|APP_BUNDLE)"\s)/);
      expect(sources).toBeGreaterThanOrEqual(0);
      expect(required).toBeGreaterThan(sources);
      expect(launch).toBeGreaterThan(required);
      // Never rlx's identifier in a script's own code: only the lib names it.
      const named = lines.filter((l) => !/^\s*#/.test(l) && /studio\.aisquare\.rlx\b(?!\.check)/.test(l));
      expect(named).toEqual([]);
    });
  }
});

function writeExecutable(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** A fake binary: a shell script whose text (so its bytes) holds `body`. */
function fakeBinary(dir, name, body) {
  const path = join(dir, name);
  writeExecutable(path, `#!/bin/sh\n# ${body}\n`);
  return path;
}

/** A fake bundle <name>.app with that identifier, and an executable whose bytes hold `body`. */
function fakeBundle(dir, name, id, body) {
  const app = join(dir, `${name}.app`);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${id}</string>
  <key>CFBundleExecutable</key><string>rlxapp</string>
  <key>CFBundleName</key><string>${name}</string>
</dict></plist>
`,
  );
  const exe = fakeBinary(join(app, "Contents", "MacOS"), "rlxapp", body);
  return { app, exe };
}
