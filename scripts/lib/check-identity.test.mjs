// The checks' own app identity (scripts/lib/check-identity.sh): every scripts/mac-*.sh runs the
// check build (studio.aisquare.rlx.check), never rlx itself (studio.aisquare.rlx), whose
// identifier keys the owner's app data. These run the lib and each script on throwaway fakes
// in a temp folder: a fake rlx bundle and binary that would leave a mark if anything ran them,
// and fake open, lsappinfo, pgrep, osascript, tmux and npm on PATH. Nothing real is launched,
// built or read. macOS only, as the scripts are.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeLines, commands, readState, scan } from "./shell-code.mjs";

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

  it("pause: a TERM ends the run at once, not after the sleep, and the sleep holds none of its output", () => {
    const start = Date.now();
    const result = run("trap 'echo cleaned' EXIT; (sleep 0.3; kill -TERM $$) </dev/null >/dev/null 2>&1 & pause 6; echo went on");
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 143, stdout: "cleaned\n" });
    expect(Date.now() - start).toBeLessThan(3000);
    expect(run("pause 0.1; echo slept").stdout).toBe("slept\n");
  });

  it("ends a run on HUP, INT or TERM after the command it came in, as an exit (128 + its number), so the cleanup's vetting runs as on any exit", () => {
    const check = fakeBinary(work, "check-rlxapp", `the config: ${CHECK_ID}`);
    for (const [signal, status] of [
      ["HUP", 129],
      ["INT", 130],
      ["TERM", 143],
    ]) {
      const result = run(`cleanup() { require_check_app cleanup "$CHECK"; echo vetted; }; trap cleanup EXIT; kill -${signal} $$; echo went on`, { CHECK: check });
      expect({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }).toEqual({ status, signal: null, stdout: "vetted\n", stderr: "" });
    }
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
    "mac-native-check.sh": [["--app", stock.app], ["--app", stock.app, "--dry-run"], ["--app", stock.app, "--skip", "menu"]],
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
  // before its first launch (open_check_app or start_check_app, which check it again).
  for (const script of macScripts) {
    it(`${script}: checks the app's identity before its first launch`, () => {
      const lines = readFileSync(join(scripts, script), "utf8").split("\n");
      const at = (re) => lines.findIndex((l) => !/^\s*#/.test(l) && re.test(l));
      const sources = at(/^source "\$ROOT\/scripts\/lib\/check-identity\.sh"$/);
      const required = at(/^\s*require_check_app\s/);
      const launch = at(/^\s*(open_check_app|start_check_app)\s/);
      expect(sources).toBeGreaterThanOrEqual(0);
      expect(required).toBeGreaterThan(sources);
      expect(launch).toBeGreaterThan(required);
      // Never rlx's identifier in a script's own code: only the lib names it.
      const named = lines.filter((l) => !/^\s*#/.test(l) && /studio\.aisquare\.rlx\b(?!\.check)/.test(l));
      expect(named).toEqual([]);
    });
  }
});

// A script launches, finds, drives and signals the app only through the lib, which vets what it
// is given each time: a path of rlx's, an option that picks another app, or a text that names one
// is refused. So a script runs only these commands, read as the shell splits them (shell-code.mjs),
// those inside $( ) too: the builtins and tools below, the lib's functions and the script's own.
// A word as written: a quoted or escaped command, a path or a variable is none of them, and nor is
// a wrapper that would run another command (env, exec, nohup, command, builtin, eval, sh -c,
// xargs with a command). Some may take only the forms the scripts use (FORMS).
const LIB_FUNCTIONS = new Set([...readFileSync(lib, "utf8").matchAll(/^([a-z_]+)\(\) \{/gm)].map((m) => m[1]));
const BUILTINS = new Set([":", "true", "false", "echo", "printf", "read", "local", "readonly", "declare", "export", "unset", "set", "shift", "return", "exit", "break", "continue", "cd", "pwd", "wait", "disown", "test", "["]);
const TOOLS = new Set(["awk", "basename", "cat", "chmod", "cmp", "cp", "diff", "dirname", "footprint", "grep", "head", "ls", "mkdir", "mktemp", "plutil", "rm", "screencapture", "sed", "seq", "sips", "sleep", "sort", "sw_vers", "sysctl", "tail", "tr", "uname", "uniq", "wc"]);
const LIBS = ['"$ROOT/scripts/lib/quit-app.sh"', '"$ROOT/scripts/lib/check-identity.sh"'];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VALUE = /^"?[A-Za-z_][A-Za-z0-9_]*=/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
// A System Events text names a process only as ($SE_PROCESS), whose pid the lib checks runs a
// check build; no other process or app, and no script or shell. Nor does it send input to
// whichever app is frontmost, but for the Escape that closes the check app's menu.
const NAMES_ANOTHER = /(^|[^a-z])(process|processes|app|apps|application|applications|script|shell)([^a-z]|$)/i;
const FRONTMOST_INPUT = /(^|[^a-z])(keystroke|key code|key down|key up|click at)([^a-z]|$)/i;
const unquote = (word) => word.replace(/^(['"])([\s\S]*)\1$/, "$2");

/** Whether a[from..end) are env arguments only: -u NAME, NAME=value. */
function envWords(a, from, end = a.length) {
  for (let k = from; k < end; k++) {
    if (a[k] === "-u" && NAME.test(a[k + 1] ?? "")) k++;
    else if (!ENV_VALUE.test(a[k])) return false;
  }
  return true;
}

const FORMS = {
  kill: (a) => a.length === 2 && a[0] === "-0",
  pgrep: (a) => a.join(" ") === '-P "$app_pid" -x tmux',
  ps: (a) => a.length >= 2 && a.length % 2 === 0 && a.every((w, k) => k % 2 === 1 || w === "-o" || w === "-p") && a.includes("-p"),
  launchctl: (a) => a.join(" ") === 'print "pid/$app_pid"',
  osascript: (a) => a.slice(0, 3).join(" ") === '-l JavaScript "$JXA"',
  // The action is code the shell runs: only a function the script defines (read like any
  // other), or none. And only on EXIT: the lib owns HUP, INT and TERM (a run ends after the
  // command they came in) and USR1 (a refusal ends the run).
  trap: (a, state) => a.length >= 2 && (["-", "''", '""'].includes(a[0]) || state.defined.has(a[0])) && a.slice(1).every((signal) => signal === "EXIT"),
  source: (a) => a.length === 1 && LIBS.includes(a[0]),
  ".": (a) => a.length === 1 && LIBS.includes(a[0]),
  command: (a) => a.length === 2 && a[0] === "-v" && NAME.test(a[1]),
  xargs: (a) => a.length === 0,
  npm: (a) => a.slice(0, 3).join(" ") === "run tauri build",
  node: (a) => a[0] === "-e" && /^'[^']*'$/.test(a[1] ?? "") && !/child_process|\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|process\.(binding|dlopen|kill)\s*\(|\bFunction\s*\(|\bimport\s*\(|\beval\s*\(|require\s*\((?!"fs"\))/.test(a[1]),
  awk: (a) => !a.some((w) => /\bsystem\s*\(|\bgetline\b|(^|[^|])\|(?!\|)/.test(w)),
  open_check_app: (a) => {
    for (let k = 1; k < a.length; k++) {
      if (a[k] === "--env" && ENV_VALUE.test(a[k + 1] ?? "")) k++;
      else if (a[k] !== "-n" && a[k] !== "-F") return false;
    }
    return a.length >= 1;
  },
  start_check_app: (a) => a.length >= 2 && envWords(a, 2),
  // A private server or home only: tmux -L "$SERVER", or -S with a socket in the run's own
  // "$tmux_dir"; rlxd with AISQUARE_HOME unset and its own RLX_HOME.
  run_test_tool: (a) => {
    const end = a.indexOf("--");
    if (!["tmux", "rlxd"].includes(a[0]) || end < 2 || !envWords(a, 2, end)) return false;
    const envs = a.slice(2, end);
    if (a[0] === "tmux") return (a[end + 1] === "-L" && a[end + 2] === '"$SERVER"') || (a[end + 1] === "-S" && /^"\$tmux_dir\/[^"]+"$/.test(a[end + 2] ?? ""));
    return envs.join(" ").includes("-u AISQUARE_HOME") && envs.some((w) => /^"?RLX_HOME=/.test(w));
  },
  system_events: (a) => {
    const text = a.length === 2 && /^\d+$/.test(a[0]) ? unquote(a[1]) : null;
    if (text === null) return false;
    if (text !== "count processes" && NAMES_ANOTHER.test(text.replaceAll("($SE_PROCESS)", ""))) return false;
    return text === "key code 53" || !FRONTMOST_INPUT.test(text);
  },
};

// What each form takes, and where to go instead, for a finding's message.
const THROUGH_THE_LIB = "launch, find, drive or signal the app through the lib (open_check_app, start_check_app, check_app_pids, is_check_app, stop_check_app, end_check_app, check_app_do, system_events, run_test_tool, end_test_server)";
const HINTS = {
  kill: "kill takes only -0 here: end the app with stop_check_app or end_check_app, a test server with end_test_server",
  pgrep: 'pgrep takes only -P "$app_pid" -x tmux: find the app with check_app_pids',
  ps: "ps takes only -o/-p pairs, with -p",
  launchctl: 'launchctl takes only print "pid/$app_pid"',
  osascript: 'osascript takes only -l JavaScript "$JXA": tell System Events through system_events, hide or show the app with check_app_do',
  trap: "trap takes only a function the script defines, on EXIT: the lib owns HUP, INT, TERM and USR1",
  source: "source only the two libs",
  ".": "source only the two libs",
  command: "command takes only -v NAME",
  xargs: "xargs runs no command here",
  npm: "npm takes only run tauri build",
  node: "node takes only -e '<literal>', with no child process, process.kill, eval, Function( or import(",
  awk: "awk takes no system(, getline or pipe",
  open_check_app: "open_check_app takes the bundle, then only -n, -F and --env NAME=value",
  start_check_app: "start_check_app takes the binary and its log, then only -u NAME and NAME=value",
  run_test_tool: 'run_test_tool runs tmux only on -L "$SERVER" or -S "$tmux_dir/…", and rlxd only with -u AISQUARE_HOME and RLX_HOME=',
  system_events: "system_events names a process only as ($SE_PROCESS), and sends no keystroke, click or key code but 53",
};

/** Each command of a script's source outside what it may run, as `line: command (what to do instead)`. */
function outsideTheLib(source) {
  const out = [];
  const state = readState();
  const found = [];
  for (const [n, text] of codeLines(source)) {
    const { backticks, heredocs } = scan(text);
    if (backticks) out.push(`${n}: a backtick`);
    if (heredocs) out.push(`${n}: a heredoc`);
    for (const words of commands(text, state)) found.push([n, words]);
  }
  for (const name of state.defined) if (LIB_FUNCTIONS.has(name)) out.push(`defines the lib's ${name}`);
  for (const [n, [word, ...args]] of found) {
    if (args.length === 0 && ASSIGNMENT.test(word)) continue;
    const form = Object.hasOwn(FORMS, word) ? FORMS[word] : null;
    const known = form || BUILTINS.has(word) || TOOLS.has(word) || LIB_FUNCTIONS.has(word) || state.defined.has(word) || /^(\[\[|\(\()/.test(word);
    const hint = !known ? `not on the allow-list: ${THROUGH_THE_LIB}, or add a tool that can't reach an app to TOOLS` : HINTS[word];
    if (!known || (form && !form(args, state))) out.push(`${n}: ${[word, ...args].join(" ").replace(/\s+/g, " ").slice(0, 160)} (${hint})`);
  }
  return out;
}

describe("every scripts/mac-*.sh launches, finds, drives and signals the app only through the lib", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  it("says, for a finding, what its form takes or where to go instead", () => {
    expect(Object.keys(FORMS).filter((word) => !HINTS[word])).toEqual([]);
    expect(outsideTheLib("kill \"$app_pid\"\npkill -x rlxapp\n")).toEqual([
      `1: kill "$app_pid" (${HINTS.kill})`,
      `2: pkill -x rlxapp (not on the allow-list: ${THROUGH_THE_LIB}, or add a tool that can't reach an app to TOOLS)`,
    ]);
  });

  for (const script of macScripts) {
    it(`${script}: runs nothing else`, () => {
      expect(outsideTheLib(read(script))).toEqual([]);
      const state = readState();
      const code = codeLines(read(script)).flatMap(([, text]) => commands(text, state).map(([word]) => word));
      expect(code.filter((word) => word === "open_check_app" || word === "start_check_app").length).toBeGreaterThan(0);
      expect(code.filter((word) => word === "stop_check_app" || word === "end_check_app").length).toBeGreaterThan(0);
    });
  }

  // Each change launches, finds, drives or signals an app other than through the lib, or past
  // what the lib vets: each is found. [what, script, the text it replaces, the text it puts there]
  const OWNERS = "/Applications/rlx.app/Contents/MacOS/rlxapp";
  const LAUNCH = 'open_check_app "$APP_BUNDLE" --env "RLXAPP_TMUX_SOCKET=$fleet_socket"';
  const FRONT = '  front=$(system_events 10 "get frontmost of ($SE_PROCESS)" || true)\n';
  const add = (anchor, line) => [anchor, `${anchor}${line}\n`];
  const mutants = [
    ["open", "mac-native-check.sh", '  open_check_app "$APP_BUNDLE"\n', '  open "$APP_BUNDLE"\n'],
    ["open rlx by name", "mac-native-check.sh", '  open_check_app "$APP_BUNDLE"\n', "  open -a rlx\n"],
    ["run rlx's build", "mac-native-check.sh", '  open_check_app "$APP_BUNDLE"\n', '  "$STOCK_BUNDLE/Contents/MacOS/rlxapp" &\n'],
    ["tell rlx to start", "mac-native-check.sh", '  open_check_app "$APP_BUNDLE"\n', "  osascript -e 'tell application \"rlx\" to activate'\n"],
    ["a lookup by pgrep", "mac-native-check.sh", 'app_pids() { check_app_pids "$EXE"; }', `app_pids() { check_app_pids "$EXE"; pgrep -f "^${OWNERS}"; }`],
    ["a lookup by ps", "mac-native-check.sh", 'app_pids() { check_app_pids "$EXE"; }', "app_pids() { ps -axo pid=,comm= | awk '/rlxapp/ { print $1 }'; }"],
    ["is_app on the cleanup's line", "mac-native-check.sh", '    stop_check_app "$pid" "$EXE"\n', '    stop_check_app "$pid" "$EXE"; is_app "$pid" "$STOCK_BUNDLE""/Contents/MacOS/rlxapp" && kill "$pid"\n'],
    ["kill instead of end_check_app", "mac-native-check.sh", 'end_check_app "$pid" "$EXE" || true', 'kill -TERM "$pid" || true'],
    ["the abort on a refusal undone", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' USR1\nfailures=0\n"],
    ["run rlx's installed app", "mac-terminal-check.sh", "app_pid=$CHECK_APP_PID\n", `exec ${OWNERS} &\napp_pid=$!\n`],
    ["end_app_pid", "mac-terminal-check.sh", 'end_check_app "$app_pid" "$app" || ended=$?', 'end_app_pid "$app_pid" "$app" || ended=$?'],
    ["pkill inside $( )", "mac-fleet-idle.sh", "app_pid=$CHECK_APP_PID\n", "app_pid=$CHECK_APP_PID\ngone=$(pkill -f rlxapp)\n"],
    ["kill the app", "mac-dashboard-idle.sh", '  stop_check_app "$app_pid" "$app"\n', '  kill "$app_pid"\n'],
    ["a lookup of rlx", "mac-window-shot.sh", 'app_pid=$(check_app_pids "$bin" | head -1)', "app_pid=$(pgrep -nf rlx.app)"],
    ["open", "mac-window-shot.sh", 'open_check_app "$app" -n -F', 'open -n -F "$app"'],
    // Past what the lib passes on: another file or app to open, or a command for env to run.
    ["rlx's build as open_check_app's second file", "mac-native-check.sh", LAUNCH, `${LAUNCH} "$STOCK_BUNDLE"`],
    ["open_check_app -a rlx", "mac-native-check.sh", LAUNCH, `${LAUNCH} -a rlx`],
    ["open_check_app -b rlx's id", "mac-window-shot.sh", 'open_check_app "$app" -n -F', 'open_check_app "$app" -n -F -b "$STOCK_ID"'],
    ["start_check_app with rlx's binary for env to run", "mac-terminal-check.sh", '    RLXAPP_TERMINAL_DRIVE_OUT="$notes"\n', `    RLXAPP_TERMINAL_DRIVE_OUT="$notes" ${OWNERS}\n`],
    ["start_check_app with rlx's binary for env to run", "mac-dashboard-idle.sh", '  RLXAPP_TERMINAL_DRIVE_OUT="$notes"\n', `  RLXAPP_TERMINAL_DRIVE_OUT="$notes" ${OWNERS}\n`],
    // osascript and System Events.
    ["tell app rlx", "mac-native-check.sh", ...add(FRONT, "  osascript -e 'tell app \"rlx\" to activate' >/dev/null 2>&1 || true")],
    ["quit app rlx", "mac-native-check.sh", ...add(FRONT, "  osascript -e 'quit app \"rlx\"' || true")],
    ["System Events driving rlx's process", "mac-native-check.sh", ...add(FRONT, "  system_events 10 'tell process \"rlx\" to click menu item \"Quit rlx\" of menu 1 of menu bar item 2 of menu bar 1' || true")],
    ["System Events with a shell", "mac-native-check.sh", ...add(FRONT, "  system_events 10 'do shell script \"open -a rlx\"' || true")],
    ["a se of its own", "mac-native-check.sh", ...add(FRONT, '  se() { with_timeout 10 osascript -e "tell application \\"System Events\\" to $1"; }')],
    ["inline JXA", "mac-fleet-idle.sh", ...add("app_pid=$CHECK_APP_PID\n", "osascript -l JavaScript -e 'Application(\"rlx\").activate()'")],
    // Wrappers, and a command word as written.
    ["xargs open", "mac-native-check.sh", ...add(FRONT, '  echo "$STOCK_BUNDLE" | xargs open || true')],
    ['"open"', "mac-native-check.sh", ...add(FRONT, '  "open" "$STOCK_BUNDLE" || true')],
    ["\\open", "mac-native-check.sh", ...add(FRONT, '  \\open "$STOCK_BUNDLE" || true')],
    ["op''en", "mac-native-check.sh", ...add(FRONT, "  op''en \"$STOCK_BUNDLE\" || true")],
    ["sh -c", "mac-native-check.sh", ...add(FRONT, "  sh -c 'open -a rlx' || true")],
    ["bash -c", "mac-native-check.sh", ...add(FRONT, "  bash -c 'open -a rlx' || true")],
    ["sh reading a here-string", "mac-native-check.sh", ...add(FRONT, "  sh <<<'open -a rlx' || true")],
    ["env --", "mac-native-check.sh", ...add(FRONT, '  env -- open "$STOCK_BUNDLE" || true')],
    ["env -S", "mac-native-check.sh", ...add(FRONT, "  env -S 'open \"$STOCK_BUNDLE\"' || true")],
    ["command -p", "mac-native-check.sh", ...add(FRONT, '  command -p open "$STOCK_BUNDLE" || true')],
    ["nohup --", "mac-native-check.sh", ...add(FRONT, '  nohup -- open "$STOCK_BUNDLE" || true')],
    ["eval", "mac-native-check.sh", ...add(FRONT, "  eval 'open -a rlx' || true")],
    ["tmux run directly", "mac-native-check.sh", ...add(FRONT, '  "$TMUX_BIN" -L "$SERVER" kill-server || true')],
    // Lookups and signals.
    ["pgrep inside ${…:=…}, then kill", "mac-native-check.sh", ...add(FRONT, '  : "${watchdog:=$(pgrep -nf /rlx.app/Contents/MacOS/ || true)}"; [[ -z "$watchdog" ]] || kill "$watchdog"')],
    ["pgrep inside $((…))", "mac-native-check.sh", ...add(FRONT, "  n=$(( $(pgrep -nf /rlx.app/Contents/MacOS/ || echo 0) + 0 ))")],
    ["a backtick", "mac-native-check.sh", ...add(FRONT, "  owner=`pgrep -nf /rlx.app/Contents/MacOS/`")],
    ["a heredoc", "mac-native-check.sh", ...add(FRONT, "  cat <<EOF\nEOF")],
    ["ps -p with -ax", "mac-native-check.sh", ...add(FRONT, "  ps -p 1 -axo pid=,comm=")],
    ["launchctl print gui/", "mac-native-check.sh", ...add(FRONT, '  launchctl print "gui/$UID"')],
    ["kill the server's pid itself", "mac-dashboard-idle.sh", '  end_test_server "$server_pid" "$SERVER"\n', '  kill "$server_pid" 2>/dev/null || true\n'],
    ["trap '' SIGUSR1", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' SIGUSR1\nfailures=0\n"],
    ["trap : usr1", "mac-native-check.sh", "\nfailures=0\n", "\ntrap : usr1\nfailures=0\n"],
    ["trap '' 30", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' 30\nfailures=0\n"],
    ["a lib function redefined", "mac-window-shot.sh", "\ncleanup() {", "\nstop_check_app() { :; }\ncleanup() {"],
    // A trap's action is code too.
    ...macScripts.map((script) => [`pkill in the trap's action`, script, "trap cleanup EXIT", "trap 'cleanup; pkill -x rlxapp || true' EXIT"]),
    ["a pkill as the trap's action", "mac-native-check.sh", "trap cleanup EXIT", "trap 'pkill -x rlxapp' EXIT"],
    ["a kill as the trap's action", "mac-dashboard-idle.sh", "trap cleanup EXIT", "trap 'kill \"$app_pid\"' EXIT"],
    ["an open as the trap's action", "mac-fleet-idle.sh", "trap cleanup EXIT", 'trap "open -a rlx" EXIT'],
    ["an open after the cleanup in the trap", "mac-terminal-check.sh", "trap cleanup EXIT", "trap 'cleanup; open -a rlx' EXIT"],
    ["a function the script doesn't define as the trap's action", "mac-window-shot.sh", "trap cleanup EXIT", "trap end_all EXIT"],
    // The lib owns HUP, INT and TERM: a script's trap would keep the run going after them.
    ["the cleanup trapped on INT and TERM too", "mac-native-check.sh", "trap cleanup EXIT", "trap cleanup EXIT INT TERM"],
    ["the cleanup trapped on HUP", "mac-dashboard-idle.sh", "trap cleanup EXIT", "trap cleanup EXIT\ntrap cleanup HUP"],
    ["process.kill in node", "mac-native-check.sh", ...add(FRONT, "  node -e 'process.kill(Number(process.argv[1]))' \"$APP_PID\"")],
    ["code built at run time in node", "mac-native-check.sh", ...add(FRONT, "  node -e 'new Function(process.argv[1])()' 'x'")],
    // Input to whichever app is frontmost.
    ["Cmd-Q to the frontmost app", "mac-native-check.sh", ...add(FRONT, "  system_events 10 'keystroke \"q\" using command down' || true")],
    ["a key code to the frontmost app", "mac-native-check.sh", ...add(FRONT, "  system_events 10 \"tell ($SE_PROCESS) to key code 12 using command down\" || true")],
    ["a click at a point", "mac-native-check.sh", ...add(FRONT, "  system_events 10 'click at {10, 10}' || true")],
    // The owner's tmux server or rlx home.
    ["tmux without -L", "mac-dashboard-idle.sh", '-- -L "$SERVER" -f /dev/null "$@"; }', '-- -f /dev/null "$@"; }'],
    ["tmux on -L asq, even under its own TMUX_TMPDIR", "mac-terminal-check.sh", '-- -S "$tmux_dir/tmux-$UID/asq"', "-- -L asq"],
    ["tmux on a socket outside the run's folder", "mac-terminal-check.sh", '-- -S "$tmux_dir/tmux-$UID/asq"', '-- -S "/tmp/tmux-$UID/default"'],
    ["tmux on another named server", "mac-native-check.sh", '-- -L "$SERVER" -f', "-- -L default -f"],
    ["rlxd on the owner's home", "mac-terminal-check.sh", 'run_test_tool rlxd "$rlxd_bin" -u AISQUARE_HOME RLX_HOME="$rlxd_home"', 'run_test_tool rlxd "$rlxd_bin" RLX_HOME="$rlxd_home"'],
  ];

  for (const [what, script, from, to] of mutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(outsideTheLib(source.replace(from, to))).not.toEqual([]);
    });
  }
});

/** A fake app's executable: a bash script whose bytes hold `id`; once started it runs `body`. */
function fakeApp(path, id, body) {
  writeExecutable(path, `#!/bin/bash\n# ${id}\n${body}\n`);
  return path;
}

/** Whether the pid is alive. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The lib's own launch, lookup, UI and kill: each vets the exact path it is given, every time,
// and passes on only the words listed. rlx's bundle, its binary or a running rlx's executable, an
// option or a text that reaches another app, and a tool that is an app's binary are refused: the
// whole script ends with 2, from inside $( ) too, and nothing is launched, found, told or signalled.
describe.skipIf(process.platform !== "darwin")("check-identity.sh launches, finds, drives and signals only a check build", () => {
  let work;
  let marks;
  let path;
  let stock;
  let stockBare;
  let decoy;
  let decoyExe;
  let started;

  beforeEach(async () => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-vet-")));
    marks = join(work, "marks");
    const bin = join(work, "bin");
    for (const dir of [marks, bin]) mkdirSync(dir);
    path = `${bin}:${process.env.PATH}`;
    started = [];
    // open says what it was asked, and opens nothing.
    writeExecutable(join(bin, "open"), `#!/bin/sh\necho "$*" >> "${marks}/open"\n`);
    stock = fakeBundle(work, "rlx", STOCK_ID, `${STOCK_ID}\necho "$$" >> "${marks}/stock"`);
    stockBare = fakeBinary(work, "rlxapp", `${STOCK_ID}\necho "$$" >> "${marks}/stock"`);
    // The owner's rlx, running: /bin/sleep under its rlx.app executable's path.
    const owners = fakeBundle(join(work, "Applications"), "rlx", STOCK_ID, STOCK_ID);
    decoyExe = fakeApp(owners.exe, STOCK_ID, 'exec -a "$0" /bin/sleep 600');
    decoy = spawn(decoyExe, [], { stdio: "ignore" });
    started.push(decoy);
    for (let i = 0; i < 100 && spawnSync("ps", ["-o", "comm=", "-p", String(decoy.pid)], { encoding: "utf8" }).stdout.trim() !== decoyExe; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  afterEach(() => {
    for (const child of started) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(work, { recursive: true, force: true });
  });

  /** A bash that sources the lib and runs `body`, with "$@" the args. */
  const run = (body, args) =>
    spawnSync("bash", ["-c", `set -euo pipefail; source "$LIB"; ${body}`, "bash", ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: path, LIB: lib },
    });

  it("refuses rlx's bundle, its binary and a running rlx: the script ends with 2, and nothing is launched, found or signalled", () => {
    const calls = [
      ["open_check_app", stock.app, "--env", "A=1"],
      ["start_check_app", stock.exe, join(work, "log")],
      ["start_check_app", stockBare, join(work, "log"), "A=1"],
      ["check_app_pids", decoyExe],
      ["is_check_app", String(decoy.pid), decoyExe],
      ["stop_check_app", String(decoy.pid), decoyExe],
      ["end_check_app", String(decoy.pid), decoyExe, "5"],
    ];
    const results = calls.map((call) => {
      const result = run('"$@"; echo went on', call);
      return { call: call[0], status: result.status, out: result.stdout, refused: result.stderr.includes(REFUSED) };
    });
    expect(results).toEqual(calls.map(([call]) => ({ call, status: 2, out: "", refused: true })));
    expect(readdirSync(marks)).toEqual([]);
    expect(alive(decoy.pid)).toBe(true);
  });

  it("a refusal inside $( ) ends the script that asked, too", () => {
    for (const body of ['for p in $(check_app_pids "$1"); do kill "$p"; done; echo went on', 'set +e; found=$(check_app_pids "$1"); echo "went on: $found"']) {
      const result = run(body, [decoyExe]);
      expect([result.status, result.stdout]).toEqual([2, ""]);
    }
    expect(alive(decoy.pid)).toBe(true);
  });

  it("opens, starts, finds and ends a check build, by its own path", () => {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    const exe = fakeApp(join(work, "check-rlxapp"), CHECK_ID, 'echo "$A" >> "$0.env"\nexec -a "$0" /bin/sleep 600');
    const result = run(
      `open_check_app "$1" -n --env A=1
      start_check_app "$2" "$3" A=2
      pid=$CHECK_APP_PID
      for _ in $(seq 1 100); do [[ "$(check_app_pids "$2")" == "$pid" ]] && break; sleep 0.05; done
      echo "found $(check_app_pids "$2") of $pid"
      if is_check_app "$pid" "$2"; then echo "is it"; fi
      end_check_app "$pid" "$2" 50 && echo ended
      if ! is_check_app "$pid" "$2"; then echo gone; fi
      start_check_app "$2" "$3"
      pid=$CHECK_APP_PID
      for _ in $(seq 1 100); do [[ "$(check_app_pids "$2")" == "$pid" ]] && break; sleep 0.05; done
      stop_check_app "$pid" "$2"
      for _ in $(seq 1 100); do is_check_app "$pid" "$2" || break; sleep 0.05; done
      if ! is_check_app "$pid" "$2"; then echo stopped; fi`,
      [check.app, exe, join(work, "log")],
    );
    const pid = result.stdout.match(/of (\d+)/)?.[1];
    expect({ status: result.status, out: result.stdout }).toEqual({ status: 0, out: `found ${pid} of ${pid}\nis it\nended\ngone\nstopped\n` });
    expect(readFileSync(join(marks, "open"), "utf8")).toBe(`-n --env A=1 ${check.app}\n`);
    // Started under env with the arguments given: A=2, then none.
    expect(readFileSync(`${exe}.env`, "utf8")).toBe("2\n\n");
    expect(alive(decoy.pid)).toBe(true);
  });

  /** ps's executable path for the pid. */
  const comm = (pid) => spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  const until = async (done) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
  };
  /** A check build, running: /bin/sleep under its bundle executable's path. */
  async function runningCheck() {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    fakeApp(check.exe, CHECK_ID, 'exec -a "$0" /bin/sleep 600');
    const child = spawn(check.exe, [], { stdio: "ignore" });
    started.push(child);
    await until(() => comm(child.pid) === check.exe);
    return { ...check, pid: child.pid };
  }
  /** Each call's status, output and refusal, with `; echo went on` after it. */
  const outcomes = (calls) =>
    calls.map((call) => {
      const result = run('"$@"; echo went on', call);
      return { call: call.slice(0, 3).join(" "), status: result.status, out: result.stdout, refused: result.stderr.includes(REFUSED) };
    });
  const refusedAll = (calls) => calls.map((call) => ({ call: call.slice(0, 3).join(" "), status: 2, out: "", refused: true }));

  it("passes on only the options and env arguments the scripts use: another app or file, an option that picks one, or a command for env is refused, and nothing is opened or started", () => {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    const exe = fakeApp(join(work, "check-rlxapp"), CHECK_ID, 'echo "$$" >> "$0.ran"\nexec -a "$0" /bin/sleep 600');
    const log = join(work, "log");
    const calls = [
      ["open_check_app", check.app, stock.app],
      ["open_check_app", check.app, "--env", "A=1", stock.app],
      ["open_check_app", check.app, "-a", "rlx"],
      ["open_check_app", check.app, "-b", STOCK_ID],
      ["open_check_app", check.app, "-e"],
      ["open_check_app", check.app, "-R"],
      ["open_check_app", check.app, "--args", "x"],
      ["open_check_app", check.app, "--env", "-a"],
      ["open_check_app", check.app, "--env"],
      ["start_check_app", exe, log, stockBare],
      ["start_check_app", exe, log, "-u", "TMUX", "A=1", stock.exe],
      ["start_check_app", exe, log, "-i"],
      ["start_check_app", exe, log, "-S", "x"],
      ["start_check_app", exe, log, "-P", "/bin"],
      ["start_check_app", exe, log, "--"],
      ["start_check_app", exe, log, "-u"],
      ["start_check_app", exe, log, "/bin/sh", "-c", "x"],
    ];
    expect(outcomes(calls)).toEqual(refusedAll(calls));
    expect(readdirSync(marks)).toEqual([]);
    expect(existsSync(`${exe}.ran`)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
  });

  it("runs only a check's own tmux or rlxd, on a private server or home, never an app's binary under their name, and a command for env is refused", () => {
    const tools = join(work, "tools");
    mkdirSync(tools);
    const tmux = join(tools, "tmux");
    writeExecutable(tmux, '#!/bin/sh\necho "tmux $* [$A] [${TMUX-unset}]"\n');
    const rlxd = join(tools, "rlxd");
    writeExecutable(rlxd, '#!/bin/sh\necho "rlxd $* [$RLX_HOME] [${AISQUARE_HOME-unset}]"\n');
    // rlx's executable, by the name tmux, in its bundle.
    const inApp = fakeBinary(join(stock.app, "Contents", "MacOS"), "tmux", `${STOCK_ID}\necho "$$" >> "${marks}/stock"`);
    const calls = [
      ["run_test_tool", "tmux", stock.exe, "--", "ls"],
      ["run_test_tool", "rlxd", stock.exe, "--", "status"],
      ["run_test_tool", "tmux", inApp, "--", "ls"],
      ["run_test_tool", "rlxd", tmux, "--", "status"],
      ["run_test_tool", "sh", "/bin/sh", "--", "-c", "x"],
      ["run_test_tool", "tmux", "tmux", "--", "ls"],
      ["run_test_tool", "tmux", tmux, "ls"],
      ["run_test_tool", "tmux", tmux, "-u", "TMUX", stock.exe, "--", "ls"],
      // Not a private server, or home: the owner's.
      ["run_test_tool", "tmux", tmux, "--", "-L", "asq", "kill-server"],
      ["run_test_tool", "tmux", tmux, "TMUX_TMPDIR=/tmp/rlxapp-tmux.Ab12Cd", "--", "-L", "asq", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "kill-server"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "default", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x/../../asq", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-f", "/dev/null", "-L", "rlxapp-test-x", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-S", "/tmp/tmux-501/default", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-S", "/tmp/rlxapp-tmux.Ab12Cd/../tmux-501/default", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-S", "/tmp/rlxapp-tmux.Ab12Cd", "ls"],
      ["run_test_tool", "rlxd", rlxd, "RLX_HOME=/tmp/rlxapp-rlxd.Ab12Cd", "--", "status"],
      ["run_test_tool", "rlxd", rlxd, "-u", "AISQUARE_HOME", `RLX_HOME=${work}/.rlx`, "--", "status"],
      ["run_test_tool", "rlxd", rlxd, "-u", "AISQUARE_HOME", "--", "status"],
    ];
    expect(outcomes(calls)).toEqual(refusedAll(calls));
    expect(readdirSync(marks)).toEqual([]);
    const result = run(
      `TMUX=x run_test_tool tmux "$1" -u TMUX A=7 -- -L rlxapp-test-x ls
      run_test_tool tmux "$1" -u TMUX A=8 -- -S /tmp/rlxapp-tmux.Ab12Cd/tmux-501/asq ls
      AISQUARE_HOME=y run_test_tool rlxd "$2" -u AISQUARE_HOME RLX_HOME=/tmp/rlxapp-rlxd.Ab12Cd -- status`,
      [tmux, rlxd],
    );
    expect({ status: result.status, out: result.stdout }).toEqual({
      status: 0,
      out: "tmux -L rlxapp-test-x ls [7] [unset]\ntmux -S /tmp/rlxapp-tmux.Ab12Cd/tmux-501/asq ls [8] [unset]\nrlxd status [/tmp/rlxapp-rlxd.Ab12Cd] [unset]\n",
    });
  });

  it("ends only a check's private tmux server, by the -L name on its command line", async () => {
    // A private server's stand-in: /bin/sleep whose command line names rlxapp-test-vet.
    const server = spawn("/bin/bash", ["-c", 'exec -a "tmux -L rlxapp-test-vet new-session" /bin/sleep 600'], { stdio: "ignore" });
    started.push(server);
    const command = () => spawnSync("ps", ["-o", "command=", "-p", String(server.pid)], { encoding: "utf8" }).stdout;
    await until(() => command().includes("-L rlxapp-test-vet "));
    const asq = run('end_test_server "$1" asq; echo went on', [String(server.pid)]);
    expect({ status: asq.status, out: asq.stdout, refused: asq.stderr.includes(REFUSED) }).toEqual({ status: 2, out: "", refused: true });
    // rlx's decoy, and the server under another name: nothing sent.
    for (const [pid, name] of [
      [decoy.pid, "rlxapp-test-vet"],
      [server.pid, "rlxapp-test-other"],
    ]) {
      expect(run('end_test_server "$1" "$2"; echo went on', [String(pid), name]).stdout).toBe("went on\n");
    }
    expect([alive(decoy.pid), alive(server.pid)]).toEqual([true, true]);
    expect(run('end_test_server "$1" rlxapp-test-vet; echo went on', [String(server.pid)]).stdout).toBe("went on\n");
    await until(() => server.exitCode !== null || server.signalCode !== null);
    expect(server.signalCode).toBe("SIGTERM");
    expect(alive(decoy.pid)).toBe(true);
  });

  it("tells System Events only about the check app, by its pid: another process, an app, a script or a shell is refused, and nothing is told", async () => {
    writeExecutable(join(work, "bin", "osascript"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${marks}/osascript"\necho said\n`);
    const check = await runningCheck();
    const texts = [
      'tell process "rlx" to get name of window 1',
      'tell application "rlx" to activate',
      'quit app "rlx"',
      'do shell script "open -a rlx"',
      'run script "x"',
      "get name of every application process",
      `tell (first process whose unix id is ${decoy.pid}) to get name of window 1`,
      `tell (first process whose unix id is ${check.pid} or name is "rlx") to get name of window 1`,
      // Input to whichever app is frontmost.
      'keystroke "q" using command down',
      `tell (first process whose unix id is ${check.pid}) to keystroke "q" using command down`,
      "key code 12 using command down",
      "key down command",
      "click at {10, 10}",
    ];
    const calls = texts.map((text) => ["system_events", "5", text]);
    expect(outcomes(calls)).toEqual(refusedAll(calls));
    expect(readdirSync(marks)).toEqual([]);
    const told = run(
      `system_events 5 'count processes'
      system_events 5 "tell (first process whose unix id is $1) to get name of window 1"
      system_events 5 "get frontmost of (first process whose unix id is 999999)" || echo "gone: $?"`,
      [String(check.pid)],
    );
    expect({ status: told.status, out: told.stdout }).toEqual({ status: 0, out: "said\nsaid\ngone: 1\n" });
    expect(readFileSync(join(marks, "osascript"), "utf8")).toBe(
      `-e tell application "System Events" to count processes\n-e tell application "System Events" to tell (first process whose unix id is ${check.pid}) to get name of window 1\n`,
    );
    expect(alive(decoy.pid)).toBe(true);
  });

  it("hides and shows only the check app, while its pid runs it", async () => {
    writeExecutable(join(work, "bin", "osascript"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${marks}/osascript"\n`);
    const check = await runningCheck();
    const calls = [
      ["check_app_do", String(decoy.pid), decoyExe, "hide"],
      ["check_app_do", String(check.pid), check.exe, "activate"],
      ["check_app_do", String(check.pid), check.exe, "hide; Application('rlx').activate()"],
    ];
    expect(outcomes(calls)).toEqual(refusedAll(calls));
    // Not the app's pid (rlx's decoy, or no pid): nothing sent, status 1.
    for (const pid of [String(decoy.pid), "1); x(", ""]) {
      expect(run('check_app_do "$1" "$2" hide || echo "not it: $?"', [pid, check.exe]).stdout).toBe("not it: 1\n");
    }
    expect(readdirSync(marks)).toEqual([]);
    expect(run('check_app_do "$1" "$2" hide && check_app_do "$1" "$2" unhide && echo done', [String(check.pid), check.exe]).stdout).toBe("done\n");
    const said = readFileSync(join(marks, "osascript"), "utf8");
    expect(said.match(/runningApplicationWithProcessIdentifier\((\d+)\)/g)).toEqual([
      `runningApplicationWithProcessIdentifier(${check.pid})`,
      `runningApplicationWithProcessIdentifier(${check.pid})`,
    ]);
    expect(said.match(/a\.(\w+);/g)).toEqual(["a.hide;", "a.unhide;"]);
  });
});

// Each test build's script, run up to its launch on fakes: it launches the check binary it vetted
// (vetted again by start_check_app), on its private server's socket. The fake app then ends the
// script (SIGTERM to its parent, as Ctrl-C would): what follows the launch is the script's own
// run's to check.
describe.skipIf(process.platform !== "darwin")("the test builds' scripts launch the binary they vetted", () => {
  let work;
  let marks;
  let check;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-launch-")));
    marks = join(work, "marks");
    const bin = join(work, "bin");
    for (const dir of [marks, bin, join(work, "tmp")]) mkdirSync(dir);
    // A private tmux server that is only a socket path and a pid; nothing else runs or answers.
    writeExecutable(
      join(bin, "tmux"),
      `#!/bin/sh\ncase "$*" in *socket_path*) echo "${work}/rlxapp-test-fake" ;; *'#{pid}'*) echo 999999 ;; *list-panes*) echo "%1 1 0" ;; esac\nexit 0\n`,
    );
    for (const tool of ["open", "osascript", "npm", "screencapture"]) writeExecutable(join(bin, tool), `#!/bin/sh\necho "$*" >> "${marks}/${tool}"\nexit 1\n`);
    writeExecutable(join(bin, "lsappinfo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    check = fakeApp(join(work, "rlxapp"), CHECK_ID, `echo "$RLXAPP_TMUX_SOCKET" >> "${marks}/app"\nkill -TERM "$PPID"`);
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  for (const script of ["mac-dashboard-idle.sh", "mac-fleet-idle.sh", "mac-terminal-check.sh"]) {
    it(`${script}: launches the check binary it was given, on the private server`, () => {
      const result = spawnSync("bash", [join(scripts, script), "--app", check], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp") },
      });
      expect(result.stderr).not.toContain(REFUSED);
      expect(existsSync(join(marks, "app")) ? readFileSync(join(marks, "app"), "utf8") : "").toBe(`${work}/rlxapp-test-fake\n`);
      // Ended by the fake app's SIGTERM, after its launch (exit 143, as the lib ends a run on
      // SIGTERM), and cleaned up after.
      expect({ status: result.status, signal: result.signal }).toEqual({ status: 143, signal: null });
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
    });
  }
});

describe("shell-code.mjs reads code as the shell splits it", () => {
  it("splits command lists, and reads into $(…), past quotes, [[ … ]] and redirections", () => {
    expect(commands('x=$(open -a rlx) && [[ -n "$(app_pids)" || $a == b ]] && "$app" >"$log" 2>&1 &')).toEqual([
      ["x=$(open -a rlx)"],
      ["[[", "-n", '"$(app_pids)"', "||", "$a", "==", "b", "]]"],
      ['"$app"'],
      ["open", "-a", "rlx"],
      ["app_pids"],
    ]);
    expect(commands('>"$t" echo x 2>&1 > out; wc -l <<<"$x"')).toEqual([
      ["echo", "x"],
      ["wc", "-l"],
    ]);
  });

  it("takes off only what frames a command, not what runs another, and reads past arrays, arithmetic, ${…} and comments", () => {
    expect(commands('FOO=1 with_timeout 5 exec "$bin" --x; if ! env -u TMUX open x; then :; fi; missing+=("a (b)" c) ; echo "$(( 1 + 2 )) ${x:-y}" # done')).toEqual([
      ["exec", '"$bin"', "--x"],
      ["env", "-u", "TMUX", "open", "x"],
      [":"],
      ["echo", '"$(( 1 + 2 )) ${x:-y}"'],
    ]);
    expect(commands('for p in $(app_pids); do nohup "$p"; done')).toEqual([["nohup", '"$p"'], ["app_pids"]]);
  });

  it("reads a $(…) inside ${…} and arithmetic as code", () => {
    expect(commands(': "${w:=$(pgrep -f rlx)}"; n=$(( $(ps -p 1) + 1 )); ((x = $(id -u)))')).toEqual([
      [":", '"${w:=$(pgrep -f rlx)}"'],
      ["n=$(( $(ps -p 1) + 1 ))"],
      ["((x = $(id -u)))"],
      ["pgrep", "-f", "rlx"],
      ["ps", "-p", "1"],
      ["id", "-u"],
    ]);
  });

  it("knows a definition and a case item's pattern from a command, across lines", () => {
    const state = readState();
    const source = 'f() { is_app "$p" && kill "$p"; }\nfunction g {\n  :\n}\ncase "$1" in\n  -a | --all) a=1 ;;\n  open) b=1\n    ;;\n  *) c ;;\nesac\nd';
    const found = codeLines(source).flatMap(([, text]) => commands(text, state));
    expect(found).toEqual([["is_app", '"$p"'], ["kill", '"$p"'], [":"], ["a=1"], ["b=1"], ["c"], ["d"]]);
    expect([...state.defined]).toEqual(["f", "g"]);
    expect(state.cases).toBe(0);
  });

  it("drops a bare < and its file, and reads { } as words of their own only", () => {
    expect(commands('while read -r l; do :; done < "$f"; sort <"$f"')).toEqual([["read", "-r", "l"], [":"], ["sort"]]);
    expect(commands('mkdir -p "$work"/{a,b} x{1..3}; { echo a; } >/dev/null; f(){ g;}')).toEqual([
      ["mkdir", "-p", '"$work"/{a,b}', "x{1..3}"],
      ["echo", "a"],
      ["g"],
    ]);
  });

  it("notes a backtick and a heredoc, not a here-string or one in quotes", () => {
    expect(["a=`b`", 'x="`b`"', "cat <<EOF", "cat <<-EOF", 'wc -l <<<"$x"', "echo '`' '<<'", 'echo "<<"'].map((text) => {
      const { backticks, heredocs } = scan(text);
      return [backticks, heredocs];
    })).toEqual([
      [true, false],
      [true, false],
      [false, true],
      [false, true],
      [false, false],
      [false, false],
      [false, false],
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
