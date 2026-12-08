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
import { codeLines, commands } from "./shell-code.mjs";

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

// A script launches, finds and signals the app only through the lib (open_check_app,
// start_check_app, check_app_pids, is_check_app, stop_check_app, end_check_app), which vets the
// exact path it is given every time: a path of rlx's is refused however the script came by it.
// So none of the bare commands that would do it otherwise appears in a script, read as the
// shell splits it (shell-code.mjs), command by command, those inside $( ) too. The private tmux
// server's own (its kill, the app's tmux clients) and with_timeout's job stay the scripts'.
const RUNS = ['"$TMUX_BIN"', '"$@"', '"$rlxd_bin"'];
const KILLS = ['"$server_pid"', '"$job"', '"$watchdog"'];
const LIBS = ['"$ROOT/scripts/lib/quit-app.sh"', '"$ROOT/scripts/lib/check-identity.sh"'];
const DENIED = ["open", "is_app", "end_app_pid", "quit_app_pid", "pkill", "killall", "pidof", "lsappinfo", "lsof", "eval"];

/** Each bare launch, lookup or signal in a script's source, as `line: command`. */
function bareUses(source) {
  const out = [];
  for (const [n, text] of codeLines(source)) {
    for (const words of commands(text)) {
      const [word, ...rest] = words;
      const args = rest.filter((a) => !/^\d*(>>?|<)|^&>/.test(a));
      const bare =
        DENIED.includes(word) ||
        (word === "pgrep" && args.join(" ") !== '-P "$app_pid" -x tmux') ||
        (word === "ps" && !args.includes("-p")) ||
        (word === "kill" && args[0] !== "-0" && !args.every((a) => KILLS.includes(a))) ||
        (word === "launchctl" && args[0] !== "print") ||
        (word === "osascript" && /tell application (?!\\?"System Events)/.test(args.join(" "))) ||
        (word === "trap" && args.includes("USR1")) ||
        ((word === "source" || word === ".") && !LIBS.includes(args.join(" "))) ||
        (word !== "." && /^["']?[$/~.]/.test(word) && !RUNS.includes(word));
      if (bare) out.push(`${n}: ${words.join(" ").replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  return out;
}

describe("every scripts/mac-*.sh launches, finds and signals the app only through the lib", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  for (const script of macScripts) {
    it(`${script}: no bare launch, lookup or signal`, () => {
      expect(bareUses(read(script))).toEqual([]);
      const code = codeLines(read(script)).flatMap(([, text]) => commands(text).map(([word]) => word));
      expect(code.filter((word) => word === "open_check_app" || word === "start_check_app").length).toBeGreaterThan(0);
      expect(code.filter((word) => word === "stop_check_app" || word === "end_check_app").length).toBeGreaterThan(0);
    });
  }

  // Each change launches, finds or signals an app other than through the lib: each is found.
  // [what, script, the text it replaces, the text it puts there]
  const OWNERS = "/Applications/rlx.app/Contents/MacOS/rlxapp";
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
  ];

  for (const [what, script, from, to] of mutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(bareUses(source.replace(from, to))).not.toEqual([]);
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

// The lib's own launch, lookup and kill: each vets the exact path it is given, every time. rlx's
// bundle, its binary or a running rlx's executable is refused: the whole script ends with 2,
// from inside $( ) too, and nothing is launched, found or signalled.
describe.skipIf(process.platform !== "darwin")("check-identity.sh launches, finds and signals only a check build", () => {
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
      // Ended by the fake app's SIGTERM, after its launch, and cleaned up after.
      expect(result.signal).toBe("SIGTERM");
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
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
