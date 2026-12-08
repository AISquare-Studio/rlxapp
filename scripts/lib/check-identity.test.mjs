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
import { codeLines, commands, scan } from "./shell-code.mjs";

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
    // Anything that would launch, build or drive leaves a mark. lsappinfo and pgrep find the app
    // of bundle id $FAKE_ID, from $FAKE_PATH; nothing by default.
    for (const tool of ["open", "osascript", "tmux", "npm", "screencapture"]) {
      writeExecutable(join(bin, tool), `#!/bin/sh\necho "$0 $*" >> "${marks}/${tool}"\nexit 1\n`);
    }
    writeExecutable(join(bin, "lsappinfo"), '#!/bin/sh\n[ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\'\nexit 0\n');
    writeExecutable(
      join(bin, "pgrep"),
      '#!/bin/sh\nif [ -n "$FAKE_PATH" ] && printf "%s\\n" "$FAKE_PATH" | grep -qE -- "$2"; then echo "4242 $FAKE_PATH"; exit 0; fi\nexit 1\n',
    );
    stock = fakeBundle(work, "rlx", STOCK_ID, `${STOCK_ID}\necho ran >> "${marks}/app"`);
    bare = fakeBinary(work, "rlxapp", `${STOCK_ID}\necho ran >> "${marks}/app"`);
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const env = (running = {}) => ({
    ...process.env,
    PATH: `${join(work, "bin")}:${process.env.PATH}`,
    RLX_INSTALL_DIR: join(work, "Applications"),
    FAKE_ID: "",
    FAKE_PATH: "",
    ...running,
  });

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
        const result = spawnSync("bash", [join(scripts, script), ...args], { encoding: "utf8", env: env() });
        expect({ args, status: result.status }).toEqual({ args, status: 2 });
        expect(result.stderr).toContain(REFUSED);
        expect(readdirSync(marks)).toEqual([]);
        expect(existsSync(join(work, "shot.png"))).toBe(false);
      }
    });
  }

  // The test builds' scripts check for a running rlx-check (it would take their launch: the
  // single-instance lock is the identity's), never for rlx itself, which they may run next to.
  for (const script of ["mac-dashboard-idle.sh", "mac-fleet-idle.sh", "mac-terminal-check.sh"]) {
    it(`${script}: refuses while an rlx-check runs, and goes on while rlx itself runs`, () => {
      const run = (running) => spawnSync("bash", [join(scripts, script), "--app", bare], { encoding: "utf8", env: env(running) });
      const check = { FAKE_ID: CHECK_ID, FAKE_PATH: "/x/rlx-check.app/Contents/MacOS/rlxapp" };
      for (const found of [check, { FAKE_ID: check.FAKE_ID }, { FAKE_PATH: check.FAKE_PATH }]) {
        const result = run(found);
        expect([result.status, result.stderr.includes("rlx-check is running"), result.stderr.includes(REFUSED)]).toEqual([2, true, false]);
      }
      // rlx itself running: past the running check, to the identity check (this binary is rlx's).
      for (const found of [{ FAKE_ID: STOCK_ID, FAKE_PATH: "/Applications/rlx.app/Contents/MacOS/rlxapp" }, {}]) {
        const result = run(found);
        expect([result.status, result.stderr.includes("is running"), result.stderr.includes(REFUSED)]).toEqual([2, false, true]);
      }
      expect(readdirSync(marks)).toEqual([]);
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

// What each scripts/mac-*.sh launches, finds and ends is the app require_check_app vetted, read
// from the script as the shell splits it (shell-code.mjs). Never a path of rlx's (rlx.app, the
// install folder, the build of rlx), and its running check is for an rlx-check: rlx itself
// matters only to native-check's --install. Each script, per VETTED:
//   checked  the variable it vets: readonly on the line after its last check, never set after.
//   binary   the executable it runs, finds and ends: the checked binary itself, or set once from
//            the checked bundle (`sets`), then readonly.
//   runs     what it may run by a variable or a path.
//   lookups  its process lookups, each exactly as written.
const CLIENTS = 'clients() { pgrep -P "$app_pid" -x tmux || true; }';
const TEST_BUILD = { checked: "app", binary: "app", runs: ['"$app"', '"$TMUX_BIN"', '"$@"'], lookups: [CLIENTS] };
const VETTED = {
  "mac-dashboard-idle.sh": TEST_BUILD,
  "mac-fleet-idle.sh": TEST_BUILD,
  "mac-native-check.sh": {
    checked: "APP_BUNDLE",
    binary: "EXE",
    sets: 'EXE="$APP_BUNDLE/Contents/MacOS/$(plutil -extract CFBundleExecutable raw -o - "$APP_BUNDLE/Contents/Info.plist")"',
    runs: ['"$TMUX_BIN"', '"$@"'],
    lookups: ['app_pids() { pgrep -f "^$EXE" || true; }'],
  },
  "mac-terminal-check.sh": { ...TEST_BUILD, runs: [...TEST_BUILD.runs, '"$rlxd_bin"'] },
  "mac-window-shot.sh": {
    checked: "app",
    binary: "bin",
    sets: 'bin="$app/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")"',
    runs: [],
    lookups: [
      String.raw`if lsappinfo list 2>/dev/null | grep -qF "bundleID=\"$bundle_id\""; then`,
      String.raw`ps -axo pid=,comm= | LC_ALL=C awk -v bin="$bin" '{ pid = $1; sub(/^ *[0-9]+ /, ""); if ($0 == bin) print pid }' | head -1`,
    ],
  },
};
// The pid a script signals or drives comes only from its launch ($!) or its lookup.
const PID_SOURCES = ['app_pid=""', "app_pid=$!", 'APP_PID=""', "APP_PID=$(app_pids | head -1)", "app_pid=$(find_app_pid)"];
const PIDS = ['"$pid"', '"$app_pid"', '"$APP_PID"'];
const KILL_RULES = ["is_app", "end_app_pid", "quit_app_pid"];
const PROCESS_LOOKUPS = ["pgrep", "pkill", "killall", "pidof", "lsappinfo", "lsof"];
const LIBS = ['"$ROOT/scripts/lib/quit-app.sh"', '"$ROOT/scripts/lib/check-identity.sh"'];
// rlx's own build and install paths, named only to install rlx (mac-native-check.sh --install).
const RLX_PATHS = /STOCK_BUNDLE|INSTALL_DIR|\brlx\.app\b|\/Applications\b/;
const RLX_PATH_DEFINITIONS = ['STOCK_BUNDLE="$BUNDLES/rlx.app"', "INSTALL_DIR=${RLX_INSTALL_DIR:-/Applications}"];
// The one AppKit program the idle scripts run: it acts on the app by its pid.
const BY_PID = "\"ObjC.import('AppKit'); const a = \\$.NSRunningApplication.runningApplicationWithProcessIdentifier($app_pid); a.$1; ''\"";

/** The script's code lines with comments cut off: [line number, text]. */
function scriptCode(source) {
  return codeLines(source).map(([n, text]) => {
    const { blanked } = scan(text);
    let at = 0;
    const kept = text.split("\n").map((line) => {
      const cut = blanked.slice(at, at + line.length).search(/(?<=^|\s)#+$/);
      at += line.length + 1;
      return cut < 0 ? line : line.slice(0, cut).trimEnd();
    });
    return [n, kept.join("\n")];
  });
}

/** Where `name` is written bare in code (set, read into, declared), not expanded and not in quotes. */
const bare = (name, text) => new RegExp(`(?<=^|[\\s;&|(){}!])${name}(?=$|[\\s;&|()=+[])`).test(scan(text).blanked);

/** open's arguments: options, --env pairs and redirections aside, the one thing it opens. */
function opened(args) {
  const rest = [...args];
  const things = [];
  while (rest.length > 0) {
    const arg = rest.shift();
    if (arg === "--env") rest.shift();
    else if (/^\d*(>>?|<)&?$|^&>$/.test(arg)) rest.shift();
    else if (!/^-[nFgjW]+$/.test(arg) && !/^\d*(>>?|<)|^&>/.test(arg)) things.push(arg);
  }
  return things;
}

/** osascript only drives System Events, runs the lib's JXA, or acts on the app by its pid. */
function osascriptAllowed(args) {
  if (args[0] === "-l" && args[1] === "JavaScript") {
    return args[2] === '"$JXA"' || (args[2] === "-e" && args[3].replace(/\s+/g, " ") === BY_PID);
  }
  return args[0] === "-e" && /^('tell application "System Events"|"tell application \\"System Events\\")/.test(args[1]);
}

/**
 * Lines (as `script:line: rule: text`) where a script could launch, find, drive or end anything
 * but the app it vetted; none for a script that holds every rule.
 */
function violations(script, source) {
  const { checked, binary, sets, runs, lookups } = VETTED[script];
  const lines = scriptCode(source);
  const out = [];
  const flag = (n, rule, text = "") => out.push(`${script}:${n}: ${rule}: ${text.trim().replace(/\s+/g, " ").slice(0, 160)}`);
  const each = (fn) => lines.forEach(([n, text], k) => fn(n, text, k));

  // Every identity check takes the checked variable; readonly on the line after the last, and
  // never written bare after that (set, declared, read into, exported, printf -v, a loop, …).
  const requires = [];
  each((n, text, k) => /^\s*require_check_app\s/.test(text) && requires.push([n, text, k]));
  if (requires.length === 0) flag(0, "no require_check_app");
  for (const [n, text] of requires) if (text.trim().split(/\s+/)[2] !== `"$${checked}"`) flag(n, `require_check_app takes "$${checked}"`, text);
  const frozen = requires.length > 0 ? requires[requires.length - 1][2] + 1 : lines.length;
  if (lines[frozen]?.[1].trim() !== `readonly ${checked}`) flag(lines[frozen]?.[0] ?? 0, `readonly ${checked} right after the last check`, lines[frozen]?.[1]);
  each((n, text, k) => k > frozen && bare(checked, text) && flag(n, `${checked} written after its check`, text));

  // The binary, where it isn't the checked one: set once from it after the check, then readonly.
  if (binary !== checked) {
    const named = [];
    each((n, text, k) => bare(binary, text) && !lookups.includes(text.trim()) && named.push([n, text, k]));
    const [set, frozenToo] = named;
    const once =
      named.length === 2 && set[2] > frozen && set[1].trim() === sets && frozenToo[2] === set[2] + 1 && frozenToo[1].trim() === `readonly ${binary}`;
    if (!once) for (const [n, text] of named.length > 0 ? named : [[0, ""]]) flag(n, `${binary} set once from "$${checked}" after its check, then readonly`, text);
  }

  // The pid it signals or drives: from its own launch ($!, right after the binary's launch) or its lookup.
  each((n, text, k) => {
    if (!bare("app_pid", text) && !bare("APP_PID", text)) return;
    if (!PID_SOURCES.includes(text.trim())) flag(n, "the app's pid comes only from its launch or its lookup", text);
    else if (text.trim().endsWith("=$!")) {
      const launch = lines[k - 1]?.[1] ?? "";
      const ok = commands(launch).some(([word]) => word === `"$${binary}"`) && /&\s*$/.test(scan(launch).blanked);
      if (!ok) flag(n, `$! right after "$${binary}" … &`, text);
    }
  });

  let ends = 0;
  each((n, text) => {
    for (const words of commands(text)) {
      const [word, ...args] = words;
      const all = words.join(" ");
      // Process lookups: only the script's own, exactly. (ps with -p asks about pids it knows.)
      if ((PROCESS_LOOKUPS.includes(word) || (word === "ps" && !args.includes("-p"))) && !lookups.includes(text.trim())) {
        flag(n, "a process lookup other than the script's own", text);
      }
      // Every signal through the kill rules, each call with the app's pid and the binary.
      if (KILL_RULES.includes(word)) {
        ends++;
        if (!PIDS.includes(args[0]) || args[1] !== `"$${binary}"`) flag(n, `${word} gets the app's pid and "$${binary}"`, all);
      }
      // Launches: open only the checked bundle; run by variable or path only what VETTED says.
      if (word === "open") {
        const things = opened(args);
        if (things.length !== 1 || things[0] !== `"$${checked}"`) flag(n, `open opens only "$${checked}"`, all);
      } else if (word === "source" || word === ".") {
        if (!LIBS.includes(args.join(" "))) flag(n, "sources only the libs", all);
      } else if (/^["']?[$/~.]/.test(word) && !runs.includes(word)) flag(n, "runs nothing by a variable or a path but what it vetted", all);
      else if (word === "eval") flag(n, "no eval", all);
      else if (word === "launchctl" && args[0] !== "print") flag(n, "launchctl only prints", all);
      else if (word === "osascript" && !osascriptAllowed(args)) flag(n, "osascript only drives System Events or acts on the app by its pid", all);
      else if (word === "xargs" && args.length > 0) flag(n, "xargs runs nothing", all);
    }
    // The reader doesn't read these, so a script doesn't use them.
    if (/(?<!<)<<(?!<)|`/.test(scan(text).blanked)) flag(n, "no heredocs or backticks", text);
    // Never rlx's identifier: only the lib names it.
    if (/studio\.aisquare\.rlx\b(?!\.check)/.test(text)) flag(n, "never rlx's identifier", text);
  });
  if (ends === 0) flag(0, "ends the app only through the kill rules, and does");

  // The running check, before anything, is for an rlx-check; only native-check looks for rlx too.
  const running = [];
  each((n, text) => commands(text).forEach((words) => words[0] === "app_running" && running.push([n, words.slice(1).join(" ")])));
  const forCheck = '"$CHECK_ID" "$CHECK_NAME"';
  if (script !== "mac-window-shot.sh" && running[0]?.[1] !== forCheck) flag(running[0]?.[0] ?? 0, `the running check is app_running ${forCheck}`, running[0]?.[1]);
  if (script !== "mac-native-check.sh") for (const [n, args] of running) if (args !== forCheck) flag(n, "looks only for a running rlx-check", args);

  // rlx's paths: only where they are defined, and inside `if ((install))` (not its else).
  const blocks = [];
  each((n, text) => {
    const { blanked } = scan(text);
    let start = 0;
    for (let i = 0; i <= blanked.length; i++) {
      if (i < blanked.length && !";&|\n".includes(blanked[i])) continue;
      const part = text.slice(start, i).trim();
      start = i + 1;
      const first = part.split(/\s+/)[0];
      if (first === "fi") blocks.pop();
      else if ((first === "else" || first === "elif") && blocks.length > 0) blocks[blocks.length - 1].orElse = true;
      else if (first === "if") blocks.push({ install: /^if\s+\(\(\s*install\s*\)\)$/.test(part), orElse: false });
      const installing = blocks.some((b) => b.install && !b.orElse);
      if (RLX_PATHS.test(part) && !installing && !(script === "mac-native-check.sh" && RLX_PATH_DEFINITIONS.includes(part))) {
        flag(n, "names rlx's paths only to install rlx", part);
      }
    }
  });
  return out;
}

describe("every scripts/mac-*.sh launches, finds and ends only the app it vetted", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  it("knows what every mac-*.sh vets", () => {
    expect(Object.keys(VETTED).sort()).toEqual(macScripts);
  });

  for (const script of macScripts) {
    it(`${script}: holds every rule`, () => {
      expect(violations(script, read(script))).toEqual([]);
    });
  }

  // Each change makes a script able to launch, find, drive or end rlx itself: each must break a
  // rule. [what, script, the text it replaces, the text it puts there]
  const AFTER_CHECK = 'require_check_app terminal-check "$app"\nreadonly app\n';
  const AFTER_FREEZE = 'require_check_app mac-native-check "$APP_BUNDLE"\nreadonly APP_BUNDLE\n';
  const OWNERS = "/Applications/rlx.app/Contents/MacOS/rlxapp";
  const mutants = [
    ["the lookup finds rlx's path", "mac-native-check.sh", 'pgrep -f "^$EXE"', `pgrep -f '^${OWNERS}'`],
    ["the lookup finds rlx's path too", "mac-native-check.sh", 'pgrep -f "^$EXE"', `pgrep -f "^$EXE|^${OWNERS}"`],
    [
      "a second lookup by an alias of rlx's build",
      "mac-native-check.sh",
      'app_pids() { pgrep -f "^$EXE" || true; }',
      'OWN_EXE="$STOCK_BUNDLE/Contents/MacOS/rlxapp"\napp_pids() { pgrep -f "^$EXE" || pgrep -f "^$OWN_EXE" || true; }',
    ],
    ["the app's pid by another lookup", "mac-native-check.sh", "APP_PID=$(app_pids | head -1)", "APP_PID=$(pgrep -nf rlxapp)"],
    ["the cleanup's is_app with rlx's path", "mac-native-check.sh", 'is_app "$pid" "$EXE" &&', `is_app "$pid" ${OWNERS} &&`],
    [
      "a second is_app on the cleanup's line",
      "mac-native-check.sh",
      'is_app "$pid" "$EXE" && kill "$pid" 2>/dev/null || true',
      'is_app "$pid" "$EXE" && kill "$pid" 2>/dev/null || true; is_app "$pid" "$STOCK_BUNDLE""/Contents/MacOS/rlxapp" && kill "$pid" 2>/dev/null || true',
    ],
    ["the leftover end_app_pid with rlx's path", "mac-native-check.sh", 'end_app_pid "$pid" "$EXE"', `end_app_pid "$pid" ${OWNERS}`],
    ["the leftover end_app_pid with an alias", "mac-native-check.sh", 'end_app_pid "$pid" "$EXE"', 'end_app_pid "$pid" "$OWN_EXE"'],
    ["no check after the build", "mac-native-check.sh", '# Again after the build, and right before the launch.\nrequire_check_app mac-native-check "$APP_BUNDLE"\n', ""],
    ["the bundle swapped after the check", "mac-native-check.sh", AFTER_FREEZE, `${AFTER_FREEZE}[[ -d "$STOCK_BUNDLE" ]] && APP_BUNDLE=$STOCK_BUNDLE\n`],
    [
      "the bundle swapped between the check and readonly",
      "mac-native-check.sh",
      AFTER_FREEZE,
      AFTER_FREEZE.replace("readonly", '[[ -d "$STOCK_BUNDLE" ]] && APP_BUNDLE=$STOCK_BUNDLE\nreadonly'),
    ],
    ["the bundle exported as rlx's build", "mac-native-check.sh", AFTER_FREEZE, AFTER_FREEZE.replace("readonly", 'export APP_BUNDLE="$STOCK_BUNDLE"\nreadonly')],
    ["no readonly", "mac-native-check.sh", AFTER_FREEZE, AFTER_FREEZE.replace("readonly APP_BUNDLE\n", "")],
    ["the executable set from rlx's build", "mac-native-check.sh", '\nEXE="$APP_BUNDLE/', '\nEXE="$STOCK_BUNDLE/'],
    ["the executable set again", "mac-native-check.sh", "readonly EXE\n", `readonly EXE\nEXE=${OWNERS}\n`],
    ["open rlx by name", "mac-native-check.sh", '  open "$APP_BUNDLE"\n', "  open -a rlx\n"],
    ["open rlx's build too", "mac-native-check.sh", '  open "$APP_BUNDLE"\n', '  open "$APP_BUNDLE" "$STOCK_BUNDLE"\n'],
    ["open rlx by its id", "mac-native-check.sh", '  open "$APP_BUNDLE"\n', '  open -b "$STOCK_ID"\n'],
    ["run rlx's build", "mac-native-check.sh", '  open "$APP_BUNDLE"\n', '  "$STOCK_BUNDLE/Contents/MacOS/rlxapp" &\n'],
    ["tell rlx to start", "mac-native-check.sh", '  open "$APP_BUNDLE"\n', "  osascript -e 'tell application \"rlx\" to activate'\n"],
    ["install outside --install", "mac-native-check.sh", '\nrlx_ran=$(app_running "$STOCK_ID" rlx)\n', '\ncp -R "$STOCK_BUNDLE" "$work/rlx.app"\n'],
    ["rlx's id written out", "mac-native-check.sh", "--skip) skips+=", "--rlx) open -b studio.aisquare.rlx ;;\n    --skip) skips+="],
    ["the running check for rlx", "mac-terminal-check.sh", 'app_running "$CHECK_ID" "$CHECK_NAME"', 'app_running "$STOCK_ID" rlx'],
    ["the running check for rlx", "mac-fleet-idle.sh", 'app_running "$CHECK_ID" "$CHECK_NAME"', 'app_running "$STOCK_ID" rlx'],
    ["the running check for rlx", "mac-dashboard-idle.sh", 'app_running "$CHECK_ID" "$CHECK_NAME"', 'app_running "$STOCK_ID" rlx'],
    ["the binary swapped before readonly", "mac-terminal-check.sh", AFTER_CHECK, AFTER_CHECK.replace("readonly", `declare app=${OWNERS}\nreadonly`)],
    ...[
      `declare app=${OWNERS}`,
      `typeset app=${OWNERS}`,
      `export app=${OWNERS}`,
      `readonly app=${OWNERS}`,
      `[[ -x ${OWNERS} ]] && app=${OWNERS}`,
      `read -r app <<<"${OWNERS}"`,
      `printf -v app %s "${OWNERS}"`,
      `for app in ${OWNERS}; do :; done`,
      'app+=".owners"',
      "unset app",
    ].map((form) => [`the binary swapped after readonly: ${form}`, "mac-terminal-check.sh", AFTER_CHECK, `${AFTER_CHECK}${form}\n`]),
    ["run rlx's installed app", "mac-terminal-check.sh", '  "$app" >"$work/app.log" 2>&1 &\n', `  ${OWNERS} >"$work/app.log" 2>&1 &\n`],
    ["run what it was handed, unchecked", "mac-fleet-idle.sh", '  "$app" >"$work/app.log" 2>&1 &\n', '  "$2" >"$work/app.log" 2>&1 &\n'],
    ["the pid of something else", "mac-dashboard-idle.sh", "app_pid=$!", "app_pid=$(pgrep -n rlxapp)"],
    ["is_app with rlx's path", "mac-dashboard-idle.sh", 'is_app "$app_pid" "$app"', `is_app "$app_pid" ${OWNERS}`],
    ["the shot opens rlx", "mac-window-shot.sh", '--env SHELL= --env "PATH=$work/bin:$PATH" "$app"', `--env SHELL= --env "PATH=$work/bin:$PATH" ${OWNERS.replace("/Contents/MacOS/rlxapp", "")}`],
    ["the shot's executable is rlx's", "mac-window-shot.sh", '\nbin="$app/Contents/MacOS/', '\nbin="/Applications/rlx.app/Contents/MacOS/'],
    ["the shot's lookup by name", "mac-window-shot.sh", 'awk -v bin="$bin"', 'awk -v bin="rlxapp"'],
  ];

  for (const [what, script, from, to] of mutants) {
    it(`${script}: breaks a rule when ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(violations(script, source.replace(from, to))).not.toEqual([]);
    });
  }
});

// The readonly that keeps a script's vetted app is bash's own: under set -e, any later change of
// it, in any form, ends the script and never takes effect. Under every bash the scripts may run
// on: macOS's (3.2) and the first on PATH (`#!/usr/bin/env bash`).
describe.skipIf(process.platform !== "darwin")("bash keeps a readonly app", () => {
  const shells = [...new Set(["/bin/bash", spawnSync("bash", ["-c", 'command -v bash'], { encoding: "utf8" }).stdout.trim()])];
  const forms = [
    "app=/owners",
    "[[ -n x ]] && app=/owners",
    "declare app=/owners",
    "typeset app=/owners",
    "export app=/owners",
    "readonly app=/owners",
    "f() { local app=/owners; echo \"in=$app\"; }; f",
    'read -r app <<<"/owners"',
    "printf -v app %s /owners",
    "unset app; app=/owners",
    'eval "app=/owners"',
    "declare +r app; app=/owners",
    "for app in /owners; do echo \"in=$app\"; done",
    "app+=/owners",
    "IFS=/ read -r _ app <<<\"x/owners\"",
  ];

  for (const shell of shells) {
    it(`${shell}: no change takes effect`, () => {
      const results = forms.map((form) => {
        const run = spawnSync(shell, ["-c", `set -euo pipefail; readonly app=/vetted; ${form}; echo "app=$app"`], { encoding: "utf8" });
        return { form, status: run.status === 0 ? 0 : "failed", out: run.stdout };
      });
      expect(results).toEqual(forms.map((form) => ({ form, status: "failed", out: "" })));
    });
  }
});

describe("shell-code.mjs reads code as the shell splits it", () => {
  it("splits command lists, and reads into $(…), past quotes, [[ … ]] and redirections", () => {
    expect(commands('x=$(open -a rlx) && [[ -n "$(app_pids)" || $a == b ]] && "$app" >"$log" 2>&1 &')).toEqual([
      ["x=$(open -a rlx)"],
      ["[[", "-n", '"$(app_pids)"', "||", "$a", "==", "b", "]]"],
      ['"$app"', '>"$log"', "2>&1"],
      ["open", "-a", "rlx"],
      ["app_pids"],
    ]);
  });

  it("takes off what only wraps a command, and reads past arrays, arithmetic, ${…} and comments", () => {
    expect(commands('env -u TMUX FOO=1 with_timeout 5 exec "$bin" --x; missing+=("a (b)" c) ; echo "$(( 1 + 2 )) ${x:-y}" # done')).toEqual([
      ['"$bin"', "--x"],
      ["echo", '"$(( 1 + 2 )) ${x:-y}"'],
    ]);
    expect(commands('f() { is_app "$p" "$EXE" && kill "$p"; }; case "$1" in --a) a=1 ;; esac')).toEqual([
      ["f"],
      ["is_app", '"$p"', '"$EXE"'],
      ["kill", '"$p"'],
      ["a=1"],
    ]);
  });

  it("joins a continued line, and a quote that spans lines, into one command line", () => {
    expect(codeLines("a \\\n  b\n# c\nnode -e '\n x;\n' \"$y\"\nz")).toEqual([
      [1, "a    b"],
      [4, "node -e '\n x;\n' \"$y\""],
      [7, "z"],
    ]);
  });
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
