// The checks' own app identity (scripts/lib/check-identity.sh): every check script (each
// scripts/mac-*.sh, and scripts/measure-budgets.sh) runs the check build
// (studio.aisquare.rlx.check), never rlx itself (studio.aisquare.rlx), whose identifier keys the
// owner's app data, and gives the app a stand-in rlx and no login shell. These run the lib and each script on throwaway fakes
// in a temp folder: a fake rlx bundle and binary that would leave a mark if anything ran them,
// and fake open, lsappinfo, pgrep, osascript, tmux, rlxd and npm on PATH. Nothing real is launched,
// built or read. macOS only, as the scripts are.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { comm, naming, onlyOwnProcesses, ownProcessList, sleeper, stop, stopAll, until, userTempDir, workDirMktemp } from "./running-fakes.mjs";
import { codeLines, commands, readState, scan } from "./shell-code.mjs";

const root = resolve(__dirname, "..", "..");
const scripts = resolve(root, "scripts");
const lib = resolve(__dirname, "check-identity.sh");
const CHECK_ID = "studio.aisquare.rlx.check";
const STOCK_ID = "studio.aisquare.rlx";
const REFUSED = "never rlx itself (studio.aisquare.rlx)";

/** The check scripts: each launches the app, so each runs only the check build, through the lib. */
const checkScripts = readdirSync(scripts)
  .filter((f) => /^(mac-.*|measure-budgets)\.sh$/.test(f))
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

  it("names the identity's single-instance lock as the plugin makes it, from the identifier", () => {
    // tauri-plugin-single-instance on macOS: /tmp/<identifier, . and - as _>_si.sock, and the
    // app's version in it only with the plugin's semver feature, which the app doesn't use.
    expect(libValue("CHECK_SOCKET")).toBe(`/tmp/${overlay.identifier.replace(/[.-]/g, "_")}_si.sock`);
    const plugin = readFileSync(join(root, "src-tauri", "Cargo.toml"), "utf8").match(/^tauri-plugin-single-instance\b.*$/m)?.[0];
    expect(plugin).toBeTruthy();
    expect(plugin).not.toContain("semver");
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

// A running check build, bundled or bare, from any tree and for any session, holds the identity's
// single-instance lock: a check's launch next to it would go to it. The lib finds each one, by pid
// and executable, and never rlx's own app; the refusal names them and leaves them running. On
// fakes in a temp folder: its ps lists only the test's own processes, and lsappinfo finds only
// what the test says; the lock is the test's own, read with the real lsof. Each test gets 30 s, so
// a wait for one of its processes (until, 5 s) fails first, naming what it waited for.
describe.skipIf(process.platform !== "darwin")("check-identity.sh finds a running check build, bundled or bare", { timeout: 30_000 }, () => {
  let work;
  let started;
  let lock;
  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-running-")));
    const bin = join(work, "bin");
    mkdirSync(bin);
    started = [];
    lock = join(work, "si.sock");
    fakeLaunchServices(bin);
    ownProcessList(bin, work);
  });
  afterEach(async () => {
    await stopAll(started);
    rmSync(work, { recursive: true, force: true });
  });

  const INSTALLED = "/Applications/rlx.app/Contents/MacOS/rlxapp";
  /** A bash that sources the lib, with the test's lock for the identity's, and runs `body`. */
  const run = (body, env = {}) =>
    spawnSync("bash", ["-c", `set -euo pipefail; source "$LIB"; CHECK_SOCKET="$LOCK"; ${body}`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, LIB: lib, LOCK: lock, FAKE_ID: "", FAKE_PID: "", ...env },
    });
  const found = (env) => run("check_builds_running", env).stdout;
  const lines = (...children) =>
    children
      .sort((a, b) => a.pid - b.pid)
      .map((child) => `${child.pid} ${comm(child.pid)}\n`)
      .join("");

  it("finds a check build running bare from a target folder, or bundled under any name, wherever it lies; never rlx's own, bundled or bare, nor the owner's app", async () => {
    const barePath = join(work, "a tree", "src-tauri", "target", "release", "rlxapp");
    const bare = await runningBinary(started, barePath, `the config: ${CHECK_ID}`);
    const copy = fakeBundle(join(work, "some where"), "Check Copy", CHECK_ID, CHECK_ID);
    const bundled = await runningBinary(started, copy.exe, CHECK_ID);
    // Not check builds: rlx's bare build and its bundle; a bundle labelled the check's whose
    // binary was built as rlx; and the owner's rlx.app, running, whose binary even names the
    // check identity (its bundle is rlx's).
    await runningBinary(started, join(work, "b tree", "src-tauri", "target", "release", "rlxapp"), `the config: ${STOCK_ID}, ${STOCK_ID}.service`);
    await runningBinary(started, fakeBundle(join(work, "builds"), "rlx", STOCK_ID, STOCK_ID).exe, STOCK_ID);
    await runningBinary(started, fakeBundle(join(work, "relabelled"), "rlx-check", CHECK_ID, STOCK_ID).exe, STOCK_ID);
    const owners = fakeBundle(join(work, "Applications"), "rlx", STOCK_ID, STOCK_ID);
    const owner = await runningBinary(started, owners.exe, `${STOCK_ID} ${CHECK_ID}`);
    // And a process as the owner's installed app, which ps lists too: its path is never read,
    // neither its binary (stat, grep) nor its bundle (plutil). Each logs what it is handed.
    const installed = await sleeper(started, INSTALLED);
    listedToo(join(work, "bin"), work, installed.pid);
    const reads = join(work, "reads");
    loggedReads(join(work, "bin"), reads);
    expect(spawnSync(join(work, "bin", "ps"), ["-axo", "pid=,comm="], { encoding: "utf8" }).stdout).toContain(`${installed.pid} ${INSTALLED}\n`);

    expect(found()).toBe(lines(bare, bundled));
    expect(found()).toContain(` ${barePath}\n`);
    const logged = readFileSync(reads, "utf8");
    expect(logged).toContain(`stat -L -f %z -- ${barePath}\n`);
    expect(logged).toContain(`grep -qaF ${CHECK_ID} ${barePath}\n`);
    expect(logged).toContain(`plutil -extract CFBundleIdentifier raw -o - ${join(copy.app, "Contents", "Info.plist")}\n`);
    // No path under /Applications/rlx.app (the test's own $work/Applications/rlx.app is read).
    expect(logged.split("\n").filter((call) => call.includes(" /Applications/rlx.app/"))).toEqual([]);
    expect(started.every((child) => alive(child.pid))).toBe(true);
    // Gone, it is no longer found.
    await stop(bare);
    expect(found()).toBe(lines(bundled));
    expect(alive(owner.pid)).toBe(true);
  });

  it("doesn't read a file over CHECK_SCAN_MAX (512 MB) for a process's executable, nor one a link leads to, even if it holds the check identity", async () => {
    const max = Number(libValue("CHECK_SCAN_MAX"));
    expect(max).toBe(512 * 1024 * 1024);
    const smallPath = join(work, "a tree", "src-tauri", "target", "release", "rlxapp");
    const small = await runningBinary(started, smallPath, CHECK_ID);
    // A sparse file one byte over (it takes no room on disk), and a link to it, both running.
    const bigPath = join(work, "big tree", "src-tauri", "target", "release", "rlxapp");
    const big = await runningBinary(started, bigPath, CHECK_ID, max + 1);
    expect(statSync(bigPath).size).toBe(max + 1);
    const linkPath = join(work, "link tree", "rlxapp");
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(bigPath, linkPath);
    const link = await sleeper(started, linkPath);
    const reads = join(work, "reads");
    loggedReads(join(work, "bin"), reads);

    // Both run, as ps lists them, so the lookup below has them to skip.
    expect([comm(big.pid), comm(link.pid)]).toEqual([bigPath, linkPath]);
    expect(found()).toBe(lines(small));
    const logged = readFileSync(reads, "utf8");
    expect(logged).toContain(`grep -qaF ${CHECK_ID} ${smallPath}\n`);
    // Each is sized (stat), and neither is read past that.
    expect(logged).toContain(`stat -L -f %z -- ${bigPath}\n`);
    expect(logged).toContain(`stat -L -f %z -- ${linkPath}\n`);
    const read = logged.split("\n").filter((call) => !call.startsWith("stat "));
    expect(read.filter((call) => call.includes(bigPath) || call.includes(linkPath))).toEqual([]);
  });

  it("finds whatever holds the lock, however it was started, and not a lock file left behind", async () => {
    // A listener on the test's lock, started by node's path: ps names no check build there, and
    // only the lock leads to it. Nothing connects to it.
    const holder = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1])", lock], { stdio: "ignore" });
    started.push(holder);
    await until("the lock's listener to be found", () => existsSync(lock) && found() !== "");
    expect(found()).toBe(`${holder.pid} ${comm(holder.pid)}\n`);
    // Killed, it leaves the socket file: nothing listens on it, so nothing is found.
    await stop(holder);
    expect(existsSync(lock)).toBe(true);
    expect(found()).toBe("");
  });

  it("names a build started by a relative path, which only the lock leads to, with its working directory, so the refusal says which tree", async () => {
    // A listener on the test's lock, started in a tree by the path a script's --app takes, so ps
    // shows that relative path. One started by an absolute path is named by it alone.
    const tree = join(work, "a tree");
    mkdirSync(tree);
    const relative = "src-tauri/target/release/rlxapp";
    const holder = spawn("/bin/bash", ["-c", "exec -a \"$0\" \"$1\" -e \"require('net').createServer().listen(process.argv[1])\" \"$2\"", relative, process.execPath, lock], { stdio: "ignore", cwd: tree });
    started.push(holder);
    await until("the lock's listener to be found", () => existsSync(lock) && found() !== "");
    expect(found()).toBe(`${holder.pid} ${relative}\n`);
    const result = run("refuse_running_check t; echo went on");
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 2, stdout: "" });
    expect(result.stderr).toContain(`\n  pid ${holder.pid}: ${relative} (working directory ${tree})\n`);
    expect(alive(holder.pid)).toBe(true);
  });

  it("finds an app registered as the check identity; never rlx itself", async () => {
    const inBundle = "/x/rlx-check.app/Contents/MacOS/rlxapp";
    const check = await sleeper(started, inBundle);
    const owner = await sleeper(started, "/Applications/rlx.app/Contents/MacOS/rlxapp");
    expect(found({ FAKE_ID: CHECK_ID, FAKE_PID: String(check.pid) })).toBe(`${check.pid} ${inBundle}\n`);
    expect(found({ FAKE_ID: STOCK_ID, FAKE_PID: String(owner.pid) })).toBe("");
    expect(found()).toBe("");
  });

  it("doesn't take a process whose arguments only name a check build's binary for one (a shell, an agent's notes), under the real pgrep", async () => {
    // The real pgrep, which matches a whole command line, first on PATH in place of the fake.
    rmSync(join(work, "bin", "pgrep"));
    const named = "/x/rlx-check.app/Contents/MacOS/rlxapp";
    const shell = join(work, "agent", "zsh");
    const notes = await naming(started, shell, `notes on ${named}`);
    // Its arguments, not its argv[0], name the bundle's binary: pgrep -f finds it by them.
    const byCommandLine = spawnSync("/usr/bin/pgrep", ["-f", "/rlx-check\\.app/Contents/MacOS/"], { encoding: "utf8" }).stdout.split("\n");
    expect(byCommandLine).toContain(String(notes.pid));
    expect(found()).toBe("");
    expect(run("refuse_running_check t; echo went on").stdout).toBe("went on\n");
    expect(alive(notes.pid)).toBe(true);
  });

  // rlx itself, for mac-native-check.sh: --install refuses while it runs, and a change to its app
  // data while it ran isn't counted as the check's. Found by LaunchServices, or by a process's
  // executable inside an rlx.app; never by a command line, which would turn a real-data failure
  // into "not counted" for as long as any shell or agent named the path.
  it("app_running finds rlx itself by LaunchServices or by an executable inside an rlx.app, never by a process's arguments, under the real pgrep", async () => {
    rmSync(join(work, "bin", "pgrep"));
    const named = "/x/rlx.app/Contents/MacOS/rlxapp";
    const notes = await naming(started, join(work, "agent", "zsh"), `notes on ${named}`);
    const byCommandLine = spawnSync("/usr/bin/pgrep", ["-f", "/rlx\\.app/Contents/MacOS/"], { encoding: "utf8" }).stdout.split("\n");
    expect(byCommandLine).toContain(String(notes.pid));
    const running = (env) => run('app_running "$STOCK_ID" rlx', env).stdout.trim();
    expect(running()).toBe("");
    // A process whose executable (argv[0]) is that path, which ps lists: found, by pid and path.
    // Not a check build's (rlx-check.app), nor one in a bundle that only ends in rlx.app.
    const owner = await sleeper(started, named);
    const check = await sleeper(started, "/x/rlx-check.app/Contents/MacOS/rlxapp");
    const other = await sleeper(started, "/x/myrlx.app/Contents/MacOS/rlxapp");
    listedToo(join(work, "bin"), work, owner.pid, check.pid, other.pid);
    expect(running()).toBe(`${owner.pid} ${named}`);
    await stop(owner);
    expect(running()).toBe("");
    // Registered with LaunchServices as rlx's identifier.
    expect(running({ FAKE_ID: STOCK_ID, FAKE_PID: "1" })).toBe('ASN:0x0-0x1-"app":');
    expect(running({ FAKE_ID: CHECK_ID, FAKE_PID: "1" })).toBe("");
    expect(alive(notes.pid)).toBe(true);
  });

  it("refuses while one runs, from inside $( ) too, naming it by pid and path and leaving it running; goes on once none runs", async () => {
    const path = join(work, "a tree", "src-tauri", "target", "release", "rlxapp");
    const bare = await runningBinary(started, path, CHECK_ID);
    for (const body of ["refuse_running_check t; echo went on", "set +e; x=$(refuse_running_check t); echo went on"]) {
      const result = run(body);
      expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 2, stdout: "" });
      expect(result.stderr).toContain("t: an rlx-check is running");
      expect(result.stderr).toContain(`\n  pid ${bare.pid}: ${path}\n`);
      expect(result.stderr).toContain("A check never stops or signals an app it didn't start.");
    }
    expect(alive(bare.pid)).toBe(true);
    await stop(bare);
    expect(run("refuse_running_check t; echo went on").stdout).toBe("went on\n");
    // It looks for every check build itself: handed anything else, it refuses.
    const handed = run(`refuse_running_check t "${STOCK_ID}"; echo went on`);
    expect({ status: handed.status, stdout: handed.stdout, refused: handed.stderr.includes(REFUSED) }).toEqual({ status: 2, stdout: "", refused: true });
  });
});

// Each check script, handed rlx itself, refuses (exit 2) before it launches, builds or asks anything.
describe.skipIf(process.platform !== "darwin")("every check script refuses rlx's own identity", () => {
  let work;
  let marks;
  let stock;
  let bare;
  let started;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-scripts-")));
    marks = join(work, "marks");
    mkdirSync(marks);
    const bin = join(work, "bin");
    mkdirSync(bin);
    started = [];
    // Anything that would launch, build or drive leaves a mark. lsappinfo finds the app of bundle
    // id $FAKE_ID as pid $FAKE_PID; nothing by default. ps lists only
    // the test's own processes, and lsof finds the lock held by $FAKE_LOCK_HOLDER.
    for (const tool of ["open", "osascript", "tmux", "npm", "screencapture"]) {
      writeExecutable(join(bin, tool), `#!/bin/sh\necho "$0 $*" >> "${marks}/${tool}"\nexit 1\n`);
    }
    fakeLaunchServices(bin);
    onlyOwnProcesses(bin, work);
    stock = fakeBundle(work, "rlx", STOCK_ID, `${STOCK_ID}\necho ran >> "${marks}/app"`);
    bare = fakeBinary(work, "rlxapp", `${STOCK_ID}\necho ran >> "${marks}/app"`);
  });
  afterEach(async () => {
    await stopAll(started);
    rmSync(work, { recursive: true, force: true });
  });

  const env = (running = {}) => ({
    ...process.env,
    PATH: `${join(work, "bin")}:${process.env.PATH}`,
    RLX_INSTALL_DIR: join(work, "Applications"),
    FAKE_ID: "",
    FAKE_PID: "",
    FAKE_LOCK_HOLDER: "",
    ...running,
  });

  /** Each script, and the ways it can be handed an app. */
  const cases = () => ({
    "mac-dashboard-idle.sh": [["--app", bare], ["--app", stock.exe]],
    "mac-fleet-idle.sh": [["--app", bare], ["--app", stock.exe]],
    "mac-native-check.sh": [["--app", stock.app], ["--app", stock.app, "--dry-run"], ["--app", stock.app, "--skip", "menu"]],
    "mac-terminal-check.sh": [["--app", bare], ["--app", stock.exe], ["--app", bare, "--no-measure"]],
    "mac-window-shot.sh": [[stock.app, join(work, "shot.png")]],
    "measure-budgets.sh": [["--app", stock.app], ["--app", stock.app, "--runs", "1", "--idle-runs", "1"]],
  });

  it("covers every check script: each mac-*.sh and measure-budgets.sh", () => {
    expect(checkScripts).toContain("measure-budgets.sh");
    expect(Object.keys(cases()).sort()).toEqual(checkScripts);
  });

  for (const script of checkScripts) {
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

  // Every check script checks for a running rlx-check, bundled or bare, from any tree (it would
  // take their launch: the single-instance lock is the identity's), never for rlx itself, which
  // they may run next to. It names what it found by pid and path, and leaves it running.
  for (const script of checkScripts) {
    it(`${script}: refuses while an rlx-check runs, bundled or bare, and goes on while rlx itself runs`, async () => {
      // mac-window-shot.sh vets its bundle first, so it gets a check build's.
      const args = {
        "mac-native-check.sh": ["--app", stock.app],
        "mac-window-shot.sh": [fakeBundle(join(work, "to-shoot"), "rlx-check", CHECK_ID, CHECK_ID).app, join(work, "shot.png")],
        "measure-budgets.sh": ["--app", stock.app],
      }[script] ?? ["--app", bare];
      const run = (running) => spawnSync("bash", [join(scripts, script), ...args], { encoding: "utf8", env: env(running) });
      const refusedFor = async (child, path, running = {}) => {
        const result = run(running);
        expect({ status: result.status, stdout: result.stdout, refused: result.stderr.includes(REFUSED) }).toEqual({ status: 2, stdout: "", refused: false });
        expect(result.stderr).toContain("an rlx-check is running");
        expect(result.stderr).toContain(`\n  pid ${child.pid}: ${path}\n`);
        expect(alive(child.pid)).toBe(true);
      };

      // Bare, as the test builds' scripts run it, from another tree's target folder; and bundled,
      // under another name, elsewhere: each found by its executable.
      const tree = join(work, "other tree", "src-tauri", "target", "release", "rlxapp");
      const bareCheck = await runningBinary(started, tree, CHECK_ID);
      await refusedFor(bareCheck, tree);
      await stop(bareCheck);
      const copy = fakeBundle(join(work, "elsewhere"), "Some Copy", CHECK_ID, CHECK_ID);
      const bundled = await runningBinary(started, copy.exe, CHECK_ID);
      await refusedFor(bundled, copy.exe);
      await stop(bundled);
      // By LaunchServices (lsappinfo), or as the lock's holder, however it was started (here by a
      // bare name, which no path leads back to: named with its working directory).
      const inBundle = "/x/rlx-check.app/Contents/MacOS/rlxapp";
      const registered = await sleeper(started, inBundle);
      await refusedFor(registered, inBundle, { FAKE_ID: CHECK_ID, FAKE_PID: String(registered.pid) });
      const holder = await sleeper(started, "rlxapp", work);
      await refusedFor(holder, `rlxapp (working directory ${work})`, { FAKE_LOCK_HOLDER: String(holder.pid) });
      expect(readdirSync(marks)).toEqual([]);
      if (script === "mac-window-shot.sh") return;

      // rlx itself running, by LaunchServices and from its rlx.app (whose binary even names the
      // check identity), and rlx's bare build: past the running check, to the identity check
      // (this binary is rlx's).
      const owners = fakeBundle(join(work, "Applications"), "rlx", STOCK_ID, `${STOCK_ID} ${CHECK_ID}`);
      const owner = await runningBinary(started, owners.exe, `${STOCK_ID} ${CHECK_ID}`);
      await runningBinary(started, join(work, "stock tree", "src-tauri", "target", "release", "rlxapp"), STOCK_ID);
      for (const found of [{ FAKE_ID: STOCK_ID, FAKE_PID: String(owner.pid) }, {}]) {
        const result = run(found);
        expect([result.status, result.stderr.includes("is running"), result.stderr.includes(REFUSED)]).toEqual([2, false, true]);
      }
      expect(alive(owner.pid)).toBe(true);
      expect(readdirSync(marks)).toEqual([]);
    });
  }

  // The same, read from each script: it takes the identity from the lib and checks the app
  // before its first launch (open_check_app or start_check_app, which check it again).
  for (const script of checkScripts) {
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
// The idle checks' measures (idle-measure.sh) come with the lib: check-identity.sh sources them.
const definedIn = (file) => [...readFileSync(file, "utf8").matchAll(/^([a-z_]+)\(\) \{/gm)].map((m) => m[1]);
const MEASURE_FUNCTIONS = new Set(definedIn(resolve(__dirname, "idle-measure.sh")));
const LIB_FUNCTIONS = new Set([...definedIn(lib), ...MEASURE_FUNCTIONS]);
// idle-measure.sh's finding for one of its own definitions: the lib defines its functions.
const own = (finding) => MEASURE_FUNCTIONS.has(finding.replace(/^defines the lib's /, ""));
const BUILTINS = new Set([":", "true", "false", "echo", "printf", "read", "local", "readonly", "declare", "export", "unset", "set", "shift", "return", "exit", "break", "continue", "cd", "pwd", "wait", "disown", "test", "["]);
const TOOLS = new Set(["awk", "basename", "cat", "chmod", "cmp", "cp", "diff", "dirname", "footprint", "grep", "head", "ls", "mkdir", "mktemp", "plutil", "rm", "screencapture", "sed", "seq", "sips", "sleep", "sort", "stat", "sw_vers", "sysctl", "tail", "tr", "uname", "uniq", "wc"]);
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
  // The app's own tmux clients, or the screen's compositor (its CPU, read-only, by ps).
  pgrep: (a) => a.join(" ") === '-P "$app_pid" -x tmux' || a.join(" ") === "-x WindowServer",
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
  sudo: (a) => a.join(" ") === "purge",
  ditto: (a) => a.length === 5 && a.slice(0, 3).join(" ") === "-c -k --keepParent",
  node: (a) => a[0] === "-e" && /^'[^']*'$/.test(a[1] ?? "") && !/child_process|\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|process\.(binding|dlopen|kill)\s*\(|\bFunction\s*\(|\bimport\s*\(|\beval\s*\(|require\s*\((?!"fs"\))/.test(a[1]),
  awk: (a) => !a.some((w) => /\bsystem\s*\(|\bgetline\b|(^|[^|])\|(?!\|)/.test(w)),
  open_check_app: (a) => {
    for (let k = 1; k < a.length; k++) {
      if (a[k] === "--env" && ENV_VALUE.test(a[k + 1] ?? "")) k++;
      else if (a[k] === "--t0" && /^"?[^-"]/.test(a[k + 1] ?? "")) k++;
      else if (a[k] !== "-n" && a[k] !== "-F") return false;
    }
    return a.length >= 1;
  },
  start_check_app: (a) => a.length >= 2 && envWords(a, 2),
  // The script's name alone: the lib looks for every check build itself.
  refuse_running_check: (a) => a.length === 1 && /^[a-z][a-z-]*$/.test(a[0]),
  // The lib's own, in no form: a script refuses a running check build (refuse_running_check),
  // and never lists one, whose pid and path stop_check_app and end_check_app would take. And it
  // vets a path only to end the run when it isn't a check build (require_check_app).
  check_builds_running: () => false,
  check_build: () => false,
  // A private server or home only: tmux -L "$SERVER", or -S with a socket in the run's own
  // "$tmux_dir"; rlxd with AISQUARE_HOME unset and its own RLX_HOME.
  run_test_tool: (a) => {
    const end = a.indexOf("--");
    if (!["tmux", "rlxd"].includes(a[0]) || end < 2 || !envWords(a, 2, end)) return false;
    const envs = a.slice(2, end);
    // tmux takes the last -L or -S: none after the private server's.
    const later = a.slice(end + 3).some((w) => /^-[A-Za-z0-9]*[LS]/.test(unquote(w)));
    if (a[0] === "tmux") return !later && ((a[end + 1] === "-L" && a[end + 2] === '"$SERVER"') || (a[end + 1] === "-S" && /^"\$tmux_dir\/[^"]+"$/.test(a[end + 2] ?? "")));
    return envs.join(" ").includes("-u AISQUARE_HOME") && !envs.some((w) => /^"?AISQUARE_HOME=/.test(w)) && envs.some((w) => /^"?RLX_HOME=/.test(w));
  },
  system_events: (a) => {
    const text = a.length === 2 && /^\d+$/.test(a[0]) ? unquote(a[1]) : null;
    if (text === null) return false;
    if (text !== "count processes" && NAMES_ANOTHER.test(text.replaceAll("($SE_PROCESS)", ""))) return false;
    return text === "key code 53" || !FRONTMOST_INPUT.test(text);
  },
  // A cleanup step runs its command: one the script may run itself, in its form, read as such.
  // Not through with_timeout or another cleanup_step, which would hide the command they run.
  cleanup_step: (a, state) => a.length >= 1 && a[0] !== "with_timeout" && a[0] !== "cleanup_step" && permitted(a, state),
};

/** Whether a script may run the command (its words): a builtin, a tool, a lib function or one it defines, in its form if it has one. */
function permitted([word, ...args], state) {
  const form = Object.hasOwn(FORMS, word) ? FORMS[word] : null;
  return known(word, state) && (!form || form(args, state));
}
function known(word, state) {
  return Object.hasOwn(FORMS, word) || BUILTINS.has(word) || TOOLS.has(word) || LIB_FUNCTIONS.has(word) || state.defined.has(word) || /^(\[\[|\(\()/.test(word);
}

// What each form takes, and where to go instead, for a finding's message.
const THROUGH_THE_LIB = "launch, find, drive or signal the app through the lib (open_check_app, start_check_app, check_app_pids, is_check_app, await_check_app, stop_check_app, end_check_app, check_app_do, system_events, run_test_tool, end_test_server, refuse_running_check)";
const HINTS = {
  kill: "kill takes only -0 here: end the app with stop_check_app or end_check_app, a test server with end_test_server",
  pgrep: 'pgrep takes only -P "$app_pid" -x tmux or -x WindowServer: find the app with check_app_pids',
  ps: "ps takes only -o/-p pairs, with -p",
  launchctl: 'launchctl takes only print "pid/$app_pid"',
  osascript: 'osascript takes only -l JavaScript "$JXA": tell System Events through system_events, hide or show the app with check_app_do',
  trap: "trap takes only a function the script defines, on EXIT: the lib owns HUP, INT, TERM and USR1",
  source: "source only the two libs",
  ".": "source only the two libs",
  command: "command takes only -v NAME",
  xargs: "xargs runs no command here",
  npm: "npm takes only run tauri build",
  sudo: "sudo takes only purge",
  ditto: "ditto takes only -c -k --keepParent <bundle> <zip>: an archive",
  node: "node takes only -e '<literal>', where require takes only \"fs\", and no child process, process.kill, process.binding or process.dlopen, eval, Function( or import( runs",
  awk: "awk takes no system(, getline or pipe",
  open_check_app: "open_check_app takes the bundle, then only -n, -F, --env NAME=value and --t0 <file>",
  start_check_app: "start_check_app takes the binary and its log, then only -u NAME and NAME=value",
  refuse_running_check: "refuse_running_check takes only the script's name: it looks for every check build itself",
  check_builds_running: "check_builds_running is the lib's own: refuse a running check build with refuse_running_check, and never stop or signal one the check didn't start",
  check_build: "check_build is the lib's own: vet a path with require_check_app, which ends the run when it isn't a check build",
  run_test_tool: 'run_test_tool runs tmux only on -L "$SERVER" or -S "$tmux_dir/…" with no -L or -S after it, and rlxd only with -u AISQUARE_HOME (not set again) and RLX_HOME=',
  system_events: "system_events names a process only as ($SE_PROCESS), and sends no keystroke, click at a point, or key code but 53",
  cleanup_step: "cleanup_step runs one command the script may run itself, in its form, and not through with_timeout or another cleanup_step",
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
    const hint = !known(word, state) ? `not on the allow-list: ${THROUGH_THE_LIB}, or add a tool that can't reach an app to TOOLS` : HINTS[word];
    if (!permitted([word, ...args], state)) out.push(`${n}: ${[word, ...args].join(" ").replace(/\s+/g, " ").slice(0, 160)} (${hint})`);
  }
  return out;
}

describe("every check script launches, finds, drives and signals the app only through the lib", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  it("says, for a finding, what its form takes or where to go instead", () => {
    expect(Object.keys(FORMS).filter((word) => !HINTS[word])).toEqual([]);
    // Each says what its form refuses: node's require and process calls, System Events' input.
    expect(HINTS.node).toContain('require takes only "fs"');
    expect(HINTS.node).toMatch(/process\.binding\b.*process\.dlopen\b/);
    expect(HINTS.system_events).toContain("no keystroke, click at a point, or key code but 53");
    expect(HINTS.run_test_tool).toContain("no -L or -S after it");
    expect(outsideTheLib("node -e 'require(\"child_process\")'\n")).toEqual([`1: node -e 'require("child_process")' (${HINTS.node})`]);
    expect(outsideTheLib("kill \"$app_pid\"\npkill -x rlxapp\n")).toEqual([
      `1: kill "$app_pid" (${HINTS.kill})`,
      `2: pkill -x rlxapp (not on the allow-list: ${THROUGH_THE_LIB}, or add a tool that can't reach an app to TOOLS)`,
    ]);
  });

  it("idle-measure.sh, which check-identity.sh sources: runs nothing else, and no script redefines its functions", () => {
    expect(readFileSync(lib, "utf8")).toMatch(/^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/idle-measure\.sh"$/m);
    // Its own definitions only: none of check-identity.sh's.
    expect([...MEASURE_FUNCTIONS].every((name) => name.startsWith("idle_"))).toBe(true);
    expect(outsideTheLib(read("lib/idle-measure.sh")).filter((finding) => !own(finding))).toEqual([]);
    expect(outsideTheLib("idle_cpu() { :; }\n")).toEqual(["defines the lib's idle_cpu"]);
  });

  for (const script of checkScripts) {
    it(`${script}: runs nothing else`, () => {
      expect(outsideTheLib(read(script))).toEqual([]);
      const state = readState();
      // A cleanup step's command as the command it runs.
      const code = codeLines(read(script)).flatMap(([, text]) => commands(text, state).map(([word, ...args]) => (word === "cleanup_step" ? args[0] : word)));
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
  const AGAIN = '  open_check_app "$APP_BUNDLE" --env "RLXAPP_TMUX_SOCKET=$fleet_socket" --env SHELL= --env "PATH=$work/bin:$PATH"\n';
  const mutants = [
    ["open", "mac-native-check.sh", AGAIN, '  open "$APP_BUNDLE"\n'],
    ["open rlx by name", "mac-native-check.sh", AGAIN, "  open -a rlx\n"],
    ["run rlx's build", "mac-native-check.sh", AGAIN, '  "$STOCK_BUNDLE/Contents/MacOS/rlxapp" &\n'],
    ["tell rlx to start", "mac-native-check.sh", AGAIN, "  osascript -e 'tell application \"rlx\" to activate'\n"],
    ["a lookup by pgrep", "mac-native-check.sh", 'app_pids() { check_app_pids "$EXE"; }', `app_pids() { check_app_pids "$EXE"; pgrep -f "^${OWNERS}"; }`],
    ["a lookup by ps", "mac-native-check.sh", 'app_pids() { check_app_pids "$EXE"; }', "app_pids() { ps -axo pid=,comm= | awk '/rlxapp/ { print $1 }'; }"],
    ["is_app on the cleanup's line", "mac-native-check.sh", '    stop_check_app "$pid" "$EXE"\n', '    stop_check_app "$pid" "$EXE"; is_app "$pid" "$STOCK_BUNDLE""/Contents/MacOS/rlxapp" && kill "$pid"\n'],
    ["kill instead of end_check_app", "mac-native-check.sh", 'end_check_app "$pid" "$EXE" || true', 'kill -TERM "$pid" || true'],
    // The sigterm check's own launch and SIGTERM: through the lib too.
    ["kill instead of end_check_app in the sigterm check", "mac-native-check.sh", 'end_check_app "$sig_pid" "$EXE" 100 || ended=$?', 'kill -TERM "$sig_pid" || ended=$?'],
    ["start_check_app with rlx's binary for env to run", "mac-native-check.sh", ' RLXAPP_STARTUP_PROBE="$sig_probe"\n', ` RLXAPP_STARTUP_PROBE="$sig_probe" ${OWNERS}\n`],
    ["the sigterm check's app run directly", "mac-native-check.sh", '  sig_pid=$CHECK_APP_PID\n', '  HOME="$sig_home" "$EXE" &\n  sig_pid=$!\n'],
    ["the abort on a refusal undone", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' USR1\nfailures=0\n"],
    ["run rlx's installed app", "mac-terminal-check.sh", "app_pid=$CHECK_APP_PID\n", `exec ${OWNERS} &\napp_pid=$!\n`],
    ["end_app_pid", "mac-terminal-check.sh", 'end_check_app "$app_pid" "$app" || ended=$?', 'end_app_pid "$app_pid" "$app" || ended=$?'],
    ["pkill inside $( )", "mac-fleet-idle.sh", "app_pid=$CHECK_APP_PID\n", "app_pid=$CHECK_APP_PID\ngone=$(pkill -f rlxapp)\n"],
    ["kill the app", "mac-dashboard-idle.sh", '  cleanup_step stop_check_app "$app_pid" "$app"\n', '  kill "$app_pid"\n'],
    ["a lookup of rlx", "mac-window-shot.sh", 'app_pid=$(check_app_pids "$BIN" | head -1)', "app_pid=$(pgrep -nf rlx.app)"],
    ["open", "mac-window-shot.sh", 'open_check_app "$app" -n -F', 'open -n -F "$app"'],
    // A running check build is looked for only through the lib (refuse_running_check), which
    // finds it however it runs, and never wakes it.
    ["the running-check refusal handed what to look for", "mac-fleet-idle.sh", "refuse_running_check fleet-idle\n", 'refuse_running_check fleet-idle "$app"\n'],
    ["the running-check refusal handed rlx's identity", "mac-native-check.sh", "  refuse_running_check mac-native-check\n", '  refuse_running_check mac-native-check "$STOCK_ID"\n'],
    ["a running check looked up by pgrep", "mac-terminal-check.sh", "refuse_running_check terminal-check\n", "pgrep -f /target/release/rlxapp >/dev/null && exit 2\n"],
    ["a running check looked up by lsappinfo", "mac-window-shot.sh", "refuse_running_check mac-window-shot\n", 'lsappinfo find "bundleID=$CHECK_ID"\n'],
    ["the lock's holder looked up by lsof", "mac-dashboard-idle.sh", "refuse_running_check dashboard-idle\n", 'lsof -t "/tmp/studio_aisquare_rlx_check_si.sock" && exit 2\n'],
    ["the lock connected to, which wakes the app that holds it", "measure-budgets.sh", "refuse_running_check measure-budgets\n", "nc -U /tmp/studio_aisquare_rlx_check_si.sock </dev/null || true\n"],
    // The lib's lookup and test, which no script calls: listed, another session's check builds
    // would pass stop_check_app's vetting; a test without the refusal lets the run go on.
    ["the running check builds listed and ended", "mac-fleet-idle.sh", "refuse_running_check fleet-idle\n", 'check_builds_running | while read -r p e; do stop_check_app "$p" "$e"; done\nrefuse_running_check fleet-idle\n'],
    ["the check-build test without its refusal", "mac-terminal-check.sh", "refuse_running_check terminal-check\n", 'check_build "$app" || echo "not a check build; going on"\nrefuse_running_check terminal-check\n'],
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
    // WindowServer's CPU is read by its exact name, and nothing else is found that way.
    ["a lookup of the app by name", "lib/idle-measure.sh", "idle_window_server() { pgrep -x WindowServer || true; }", "idle_window_server() { pgrep -x rlxapp || true; }"],
    ["a WindowServer lookup widened to a command line", "lib/idle-measure.sh", "idle_window_server() { pgrep -x WindowServer || true; }", "idle_window_server() { pgrep -fx WindowServer || true; }"],
    // The measures find the check app's own processes only, from its pid, read-only.
    ["the app's clients found by name", "lib/idle-measure.sh", 'idle_clients() { pgrep -P "$app_pid" -x tmux || true; }', "idle_clients() { pgrep -x tmux || true; }"],
    ["WebKit's processes of every app", "lib/idle-measure.sh", 'launchctl print "pid/$app_pid" | awk', 'launchctl print "gui/$UID" | awk'],
    ["a ps over every process", "lib/idle-measure.sh", 't=$(ps -o cputime= -p "$p" 2>/dev/null', 't=$(ps -axo cputime= 2>/dev/null'],
    ["a kill of the GPU process", "lib/idle-measure.sh", '  wait "$IDLE_GPU_TRACE" || true\n', '  wait "$IDLE_GPU_TRACE" || true\n  kill "${3-}" || true\n'],
    ["a hide of the app past check_app_do", "lib/idle-measure.sh", "idle_ab_half() {\n", "idle_ab_half() {\n  osascript -e 'tell application \"rlx\" to activate'\n"],
    ["kill the server's pid itself", "mac-dashboard-idle.sh", '  cleanup_step end_test_server "$server_pid" "$SERVER"\n', '  kill "$server_pid" 2>/dev/null || true\n'],
    // A cleanup step's command is read as the command it runs.
    ["kill the app as a cleanup step", "mac-fleet-idle.sh", '  cleanup_step stop_check_app "$app_pid" "$app"\n', '  cleanup_step kill "$app_pid"\n'],
    ["kill the server's pid as a cleanup step", "mac-terminal-check.sh", '  cleanup_step end_test_server "$server_pid" "$SERVER"\n', '  cleanup_step kill -TERM "$server_pid"\n'],
    ["a pkill as a cleanup step", "measure-budgets.sh", "  cleanup_step stop_apps\n", "  cleanup_step pkill -x rlxapp\n"],
    ["an open as a cleanup step", "mac-window-shot.sh", '  cleanup_step stop_check_app "$app_pid" "$BIN"\n', "  cleanup_step open -a rlx\n"],
    ["an open through with_timeout as a cleanup step", "mac-native-check.sh", "  cleanup_step end_server\n", "  cleanup_step with_timeout 5 open -a rlx\n"],
    ["a cleanup step inside a cleanup step", "mac-native-check.sh", "  cleanup_step end_server\n", "  cleanup_step cleanup_step open -a rlx\n"],
    ["env as a cleanup step", "mac-dashboard-idle.sh", "  cleanup_step end_server\n", '  cleanup_step env "$app"\n'],
    ["a command in a variable as a cleanup step", "mac-dashboard-idle.sh", "  cleanup_step end_server\n", '  cleanup_step "$step"\n'],
    ["asq's tmux server ended as a cleanup step", "mac-terminal-check.sh", "  cleanup_step end_server\n", '  cleanup_step run_test_tool tmux "$TMUX_BIN" -u TMUX -- -L asq kill-server\n'],
    ["rlxd on the owner's home as a cleanup step", "mac-terminal-check.sh", "    cleanup_step stop_rlxd\n", '    cleanup_step run_test_tool rlxd "$rlxd_bin" RLX_HOME="$HOME/.rlx" -- stop\n'],
    ["trap '' SIGUSR1", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' SIGUSR1\nfailures=0\n"],
    ["trap : usr1", "mac-native-check.sh", "\nfailures=0\n", "\ntrap : usr1\nfailures=0\n"],
    ["trap '' 30", "mac-native-check.sh", "\nfailures=0\n", "\ntrap '' 30\nfailures=0\n"],
    ["a lib function redefined", "mac-window-shot.sh", "\ncleanup() {", "\nstop_check_app() { :; }\ncleanup() {"],
    // A trap's action is code too.
    ...checkScripts.map((script) => [`pkill in the trap's action`, script, "trap cleanup EXIT", "trap 'cleanup; pkill -x rlxapp || true' EXIT"]),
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
    ["rlxd with AISQUARE_HOME set again after the -u", "mac-terminal-check.sh", 'run_test_tool rlxd "$rlxd_bin" -u AISQUARE_HOME RLX_HOME="$rlxd_home"', 'run_test_tool rlxd "$rlxd_bin" -u AISQUARE_HOME AISQUARE_HOME="$HOME/.aisquare" RLX_HOME="$rlxd_home"'],
    ["tmux with a later -L asq", "mac-fleet-idle.sh", '-- -L "$SERVER" -f /dev/null "$@"; }', '-- -L "$SERVER" -f /dev/null -L asq "$@"; }'],
    ["tmux with a later -S", "mac-terminal-check.sh", '-- -S "$tmux_dir/tmux-$UID/asq" -f /dev/null', '-- -S "$tmux_dir/tmux-$UID/asq" -S "/tmp/tmux-$UID/default" -f /dev/null'],
  ];

  for (const [what, script, from, to] of mutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      // The lib's own definitions aside, the original is clean: so the change is what is found.
      const findings = (src) => outsideTheLib(src).filter((f) => script !== "lib/idle-measure.sh" || !own(f));
      expect(findings(source)).toEqual([]);
      expect(findings(source.replace(from, to))).not.toEqual([]);
    });
  }

  // Before its first launch, each refuses a running check build, bundled or bare, from any tree:
  // that launch would go to it.
  for (const script of checkScripts) {
    it(`${script}: refuses a running check build before its first launch`, () => {
      expect(runningCheckBeforeLaunch(read(script))).toEqual([]);
    });
  }
  // [what, script, the change]
  const orderMutants = [
    ["no running-check refusal", "mac-fleet-idle.sh", (s) => s.replace("refuse_running_check fleet-idle\n", "")],
    ["no running-check refusal", "mac-native-check.sh", (s) => s.replace("  refuse_running_check mac-native-check\n", "")],
    ["the running-check refusal after the launch", "mac-terminal-check.sh", (s) => s.replace("refuse_running_check terminal-check\n", "").replace("app_pid=$CHECK_APP_PID\n", "app_pid=$CHECK_APP_PID\nrefuse_running_check terminal-check\n")],
  ];
  for (const [what, script, change] of orderMutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      const changed = change(source);
      expect(changed).not.toBe(source);
      expect(runningCheckBeforeLaunch(changed)).not.toEqual([]);
    });
  }
});

/** A finding unless the script refuses a running check build (refuse_running_check) on a line before its first launch. */
function runningCheckBeforeLaunch(source) {
  const lines = source.split("\n");
  const at = (re) => lines.findIndex((l) => !/^\s*#/.test(l) && re.test(l));
  const refused = at(/^\s*refuse_running_check [a-z][a-z-]*$/);
  const launch = at(/^\s*(open_check_app|start_check_app)\s/);
  if (refused < 0) return ["no refuse_running_check"];
  return launch < 0 || refused < launch ? [] : [`refuse_running_check on line ${refused + 1}, after the first launch on line ${launch + 1}`];
}

// Each launch gives the app a stand-in rlx first on its PATH and no login shell (SHELL empty):
// the app asks rlx for fleet.host whatever server it shows, and a login shell would put the real
// rlx back on its PATH. So every open_check_app and start_check_app in a check script passes
// SHELL= and PATH=<dir>:$PATH, where the script made a stand-in rlx in <dir> before that launch
// (stand_in_rlx <dir>, or its own written to <dir>/rlx).
/** Each launch in a script's source without that, as `line: what is missing`. */
function launchesWithoutStandIn(source) {
  const out = [];
  const state = readState();
  const lines = codeLines(source);
  const bare = (word) => word.replaceAll('"', "").replaceAll("'", "");
  for (const [n, text] of lines) {
    for (const [word, ...args] of commands(text, state)) {
      if (word !== "open_check_app" && word !== "start_check_app") continue;
      // open_check_app's environment is its --env words; start_check_app's, its own words.
      const env = word === "open_check_app" ? args.filter((_, k) => args[k - 1] === "--env").map(bare) : args.slice(2).map(bare);
      const missing = [];
      if (!env.includes("SHELL=")) missing.push("SHELL= (no login shell)");
      const dir = env.map((w) => /^PATH=(.+):\$PATH$/.exec(w)?.[1]).find(Boolean);
      if (!dir) missing.push("PATH=<stand-in dir>:$PATH");
      else {
        const made = lines.some(([m, before]) => {
          if (m >= n) return false;
          if (/>\s*"?/.test(before) && before.includes(`${dir}/rlx`) && new RegExp(`>\\s*"?${dir.replace(/[$]/g, "\\$")}/rlx"?`).test(before)) return true;
          return commands(before, readState()).some(([w, ...a]) => w === "stand_in_rlx" && bare(a[0] ?? "") === dir);
        });
        if (!made) missing.push(`a stand-in rlx in ${dir} before it (stand_in_rlx ${dir})`);
      }
      if (missing.length) out.push(`${n}: ${word} without ${missing.join(", ")}`);
    }
  }
  return out;
}

describe("every check script gives the app a stand-in rlx and no login shell", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  for (const script of checkScripts) {
    it(`${script}: each launch has SHELL= and a stand-in rlx first on PATH`, () => {
      const source = read(script);
      const launches = codeLines(source).flatMap(([, text]) => commands(text, readState()).filter(([w]) => w === "open_check_app" || w === "start_check_app"));
      expect(launches.length).toBeGreaterThan(0);
      expect(launchesWithoutStandIn(source)).toEqual([]);
    });
  }

  // A launch without one of them is found. [what, script, the text it replaces, the text it puts there]
  const standInMutants = [
    ["no SHELL=", "mac-fleet-idle.sh", "  SHELL= PATH=\"$work/bin:$PATH\" \\\n", "  PATH=\"$work/bin:$PATH\" \\\n"],
    ["no PATH", "mac-dashboard-idle.sh", "  SHELL= PATH=\"$work/bin:$PATH\" \\\n", "  SHELL= \\\n"],
    ["no stand-in made", "mac-terminal-check.sh", "stand_in_rlx \"$work/bin\"\nstart_check_app", "start_check_app"],
    ["a PATH whose first folder has no stand-in", "mac-terminal-check.sh", "  SHELL= PATH=\"$work/bin:$PATH\" \\\n", "  SHELL= PATH=\"$HOME/.local/bin:$PATH\" \\\n"],
    ["the rlxd part's stand-in never written", "mac-terminal-check.sh", "' \"$bin\" \"$listing\" >\"$bin/rlx\"\n", "' \"$bin\" \"$listing\"\n"],
    ["no --env SHELL=", "mac-window-shot.sh", " --env SHELL= ", " "],
    ["no --env SHELL=", "mac-native-check.sh", " --env SHELL= ", " "],
    ["no --env SHELL=", "measure-budgets.sh", "    --env SHELL= --env \"PATH=$WORK/bin:$PATH\"", "    --env \"PATH=$WORK/bin:$PATH\""],
    ["no --env PATH", "measure-budgets.sh", "    --env SHELL= --env \"PATH=$WORK/bin:$PATH\"", "    --env SHELL="],
    ["the stand-in made after the launch", "mac-native-check.sh", "stand_in_rlx \"$work/bin\"\n", ""],
  ];
  for (const [what, script, from, to] of standInMutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(launchesWithoutStandIn(source.replace(from, to))).not.toEqual([]);
    });
  }
});

// A script's cleanup (its EXIT trap) runs inside whichever function was running when the run
// ended there (a set -e failure, a refusal, a signal), and bash's scope is dynamic: the cleanup
// then reads that function's local in place of the script's variable of the same name. In
// mac-terminal-check.sh, run_test_tool's pattern for an rlxd home, read as the home, made the
// rlxd stop refuse, which ended the cleanup before the servers' end and the work dir's removal.
// So no function, the lib's or the script's, has a local named as a variable the cleanup reads,
// itself or through a function it calls. And each of its commands is a cleanup step
// (cleanup_step), so a step that fails or is refused ends only itself.
/** Each function `source` defines (`name() {` at the start of a line): its body, up to the line `}`, or on that line. */
function definitions(source) {
  const out = new Map();
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\(\) \{(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (/\}\s*$/.test(m[2])) {
      out.set(m[1], m[2]);
      continue;
    }
    const body = [];
    for (i++; i < lines.length && lines[i] !== "}"; i++) body.push(lines[i]);
    out.set(m[1], body.join("\n"));
  }
  return out;
}
/** The simple commands of a body, as the shell splits them (shell-code.mjs). */
const commandsOf = (body) => {
  const state = readState();
  return codeLines(body).flatMap(([, text]) => commands(text, state));
};
/**
 * The names a body declares local: by local, and by declare or typeset, which in a function make a
 * local too (bash 3.2 has no -g). Their options are skipped. declare -f, -F or -p only prints,
 * and -g (a later bash's) makes a global: none of those declares one.
 */
const localsOf = (body) =>
  new Set(
    commandsOf(body).flatMap(([word, ...args]) => {
      if (!["local", "declare", "typeset"].includes(word)) return [];
      const options = args.filter((w) => /^[-+]/.test(w));
      if (word !== "local" && options.some((o) => /[fFpg]/.test(o))) return [];
      return args.filter((w) => !/^[-+]/.test(w)).map((w) => /^[A-Za-z_][A-Za-z0-9_]*/.exec(w)?.[0]).filter(Boolean);
    }),
  );
/** The names a body reads ($name, ${name…}). */
const readsOf = (body) => new Set([...codeLines(body).map(([, text]) => text).join("\n").matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
const LIB_FILES = ["lib/check-identity.sh", "lib/quit-app.sh", "lib/idle-measure.sh"];

/**
 * For a script's source (and the lib's, by file): each name its cleanup reads, itself or through
 * a function it calls (a cleanup step's command too), that a function's local shadows, as
 * "<name> (a local in <function>)".
 */
function shadowedInCleanup(source, libs = {}) {
  const { all } = reachedFromCleanup(source, libs);
  const read = cleanupReads(source, libs);
  const out = [];
  for (const [name, body] of all) if (name !== "cleanup") for (const l of localsOf(body)) if (read.has(l)) out.push(`${l} (a local in ${name})`);
  return out;
}

/** Every function the lib and a script define (the script's over the lib's), and those its cleanup reaches: itself, each it calls, a cleanup step's command too. */
function reachedFromCleanup(source, libs = {}) {
  const libSource = (file) => libs[file] ?? readFileSync(join(scripts, file), "utf8");
  const all = new Map([...LIB_FILES.flatMap((file) => [...definitions(libSource(file))]), ...definitions(source)]);
  const reached = new Set(["cleanup"]);
  for (const name of reached) {
    for (const [word, ...args] of commandsOf(all.get(name) ?? "")) {
      for (const called of word === "cleanup_step" ? [word, args[0]] : [word]) if (all.has(called)) reached.add(called);
    }
  }
  return { all, reached };
}

/** Each name a script's cleanup reads, itself or through a function it reaches, but as that function's own local. */
function cleanupReads(source, libs = {}) {
  const { all, reached } = reachedFromCleanup(source, libs);
  const read = new Set();
  for (const name of reached) {
    const itsOwn = localsOf(all.get(name));
    for (const r of readsOf(all.get(name))) if (!itsOwn.has(r)) read.add(r);
  }
  return read;
}

/** Each command of a script's cleanup that isn't a cleanup step, a test, its status's local first or end_cleanup last. */
function outsideCleanupSteps(source) {
  const all = commandsOf(definitions(source).get("cleanup") ?? "");
  return all
    .filter((words, k) => !(k === 0 && isRunStatus(words)) && !(k === all.length - 1 && isEndCleanup(words)))
    .filter(([word]) => word !== "cleanup_step" && !/^(\[\[|\(\()/.test(word))
    .map((words) => words.join(" "));
}
// The run's status, as the EXIT trap came (or as given, for a cleanup a script also runs mid-run).
const isRunStatus = (words) => words.length === 2 && words[0] === "local" && /^run_status=(\$\?|\$\{1-\$\?\})$/.test(words[1]);
const isEndCleanup = (words) => words.join(" ") === 'end_cleanup "$run_status"';
/** Whether a script's cleanup reads the run's status first and ends with end_cleanup on it: a step that fails can't hide behind a pass. */
function endsOnItsStatus(source) {
  const all = commandsOf(definitions(source).get("cleanup") ?? "");
  return all.length >= 2 && isRunStatus(all[0]) && isEndCleanup(all.at(-1));
}

// The lib's removers: each checks the path in the removal's own step, so a wrong value removes
// nothing. A cleanup removes only through them.
const REMOVERS = new Set(["remove_private_dir", "remove_test_socket"]);
/** Each rm a script's cleanup runs, itself or through a function it reaches (a cleanup step's command too), but in the lib's removers: as "<function>: <command>". */
function removalsOutsideRemovers(source, libs = {}) {
  const { all, reached } = reachedFromCleanup(source, libs);
  const out = [];
  for (const name of reached) {
    if (REMOVERS.has(name)) continue;
    for (const words of commandsOf(all.get(name) ?? "")) {
      const run = words[0] === "cleanup_step" ? words.slice(1) : words;
      if (run[0] === "rm") out.push(`${name}: ${words.join(" ")}`);
    }
  }
  return out.sort();
}

/**
 * Each remove_private_dir call of a script's (a cleanup step's too) whose prefix isn't the one its
 * folder was made with (X=$(mktemp -d -t <prefix>), or X=$(mktemp -d /tmp/<prefix>.XXXXXX)), as
 * "<the call> (made with <prefix>)": the remover takes only that kind, so a script's cleanup never
 * removes another check's folder.
 */
function removalsByAnotherPrefix(source) {
  const madeWith = new Map([...source.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)=\$\(mktemp -d (?:-t ([A-Za-z0-9-]+)|\/tmp\/([A-Za-z0-9-]+)\.X+)\)$/gm)].map((m) => [m[1], m[2] ?? m[3]]));
  const out = [];
  for (const words of commandsOf(source)) {
    const call = words[0] === "cleanup_step" ? words.slice(1) : words;
    if (call[0] !== "remove_private_dir") continue;
    const made = madeWith.get(/^"\$([A-Za-z_][A-Za-z0-9_]*)"$/.exec(call[1] ?? "")?.[1]);
    if (call.length !== 3 || !made || call[2] !== made) out.push(`${call.join(" ")} (made with ${made ?? "no mktemp"})`);
  }
  return out;
}

describe("every check script's cleanup runs whole, wherever the run ended", () => {
  const read = (script) => readFileSync(join(scripts, script), "utf8");

  it("reads each function's body as the shell defines it", () => {
    for (const file of [...LIB_FILES, ...checkScripts]) {
      const state = readState();
      for (const [, text] of codeLines(read(file))) commands(text, state);
      expect({ file, defined: [...definitions(read(file)).keys()].sort() }).toEqual({ file, defined: [...state.defined].sort() });
    }
    expect(definitions("a() { b; }\nc() {\n  local x=1 y='p q'\n  d \"$x\" \"${e:-}\"\n}\n")).toEqual(new Map([["a", " b; }"], ["c", "  local x=1 y='p q'\n  d \"$x\" \"${e:-}\""]]));
    expect([...localsOf("  local x=1 y='p q' z\n  d")]).toEqual(["x", "y", "z"]);
    expect([...localsOf("  declare -a xs=() y\n  typeset -i n=1\n  local -r q=1\n  declare -F f\n  declare -p z\n  typeset -f g\n  declare -g h=1")]).toEqual(["xs", "y", "n", "q"]);
    expect([...readsOf('  d "$x" "${e:-}" $1 ${@:2}')]).toEqual(["x", "e"]);
  });

  for (const script of checkScripts) {
    it(`${script}: no function's local is named as a variable its cleanup reads`, () => {
      expect(definitions(read(script)).has("cleanup")).toBe(true);
      expect(shadowedInCleanup(read(script))).toEqual([]);
    });
    it(`${script}: its cleanup runs each command as a cleanup step, and ends on the run's status`, () => {
      expect(outsideCleanupSteps(read(script))).toEqual([]);
      expect(endsOnItsStatus(read(script))).toBe(true);
    });
    it(`${script}: its cleanup removes only through the lib's removers`, () => {
      expect(removalsOutsideRemovers(read(script))).toEqual([]);
    });
    it(`${script}: its cleanup removes each folder by the prefix it was made with`, () => {
      expect(commandsOf(read(script)).some((words) => words.includes("remove_private_dir"))).toBe(true);
      expect(removalsByAnotherPrefix(read(script))).toEqual([]);
    });
  }

  // Each is found: a removal by another prefix than its folder's, or by none. [what, script, from, to]
  const prefixMutants = [
    ["the work dir's removal by another check's prefix", "mac-fleet-idle.sh", '  cleanup_step remove_private_dir "$work" rlxapp-fleet-idle\n', '  cleanup_step remove_private_dir "$work" rlxapp-budgets\n'],
    ["the rlxd home's removal by the tmux folder's prefix", "mac-terminal-check.sh", '    cleanup_step remove_private_dir "$rlxd_home" rlxapp-rlxd\n', '    cleanup_step remove_private_dir "$rlxd_home" rlxapp-tmux\n'],
    ["the work dir's removal with no prefix", "measure-budgets.sh", '  cleanup_step remove_private_dir "$WORK" rlxapp-budgets\n', '  cleanup_step remove_private_dir "$WORK"\n'],
  ];
  for (const [what, script, from, to] of prefixMutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(removalsByAnotherPrefix(source.replace(from, to))).toHaveLength(1);
    });
  }

  // Each is found. [what, the script whose cleanup is read, the file changed, the text it replaces, the text it puts there]
  const shadowMutants = [
    ["run_test_tool's pattern for an rlxd home named as the home", "mac-terminal-check.sh", "lib/check-identity.sh", "  local home_re='", "  local rlxd_home='"],
    ["a cleanup step's own local named as the work dir", "mac-dashboard-idle.sh", "lib/check-identity.sh", "  local step_status\n", "  local step_status work\n"],
    ["a measure's local named as the app's pid", "mac-fleet-idle.sh", "lib/idle-measure.sh", "  local total=0 p t\n", "  local total=0 p t app_pid\n"],
    ["a script's own function with a local named as the work dir", "mac-fleet-idle.sh", "mac-fleet-idle.sh", '  local name="go-$1-$2"\n', '  local work="go-$1-$2"\n'],
    ["a script's own function that declares the work dir (a local too)", "mac-fleet-idle.sh", "mac-fleet-idle.sh", '  local name="go-$1-$2"\n', '  local name="go-$1-$2"\n  declare work="x"\n'],
    ["a lib function that typesets the socket's path (a local too)", "mac-dashboard-idle.sh", "lib/check-identity.sh", "  local kind=$1 bin=$2\n", "  local kind=$1 bin=$2\n  typeset -r socket_path=$2\n"],
  ];
  for (const [what, script, file, from, to] of shadowMutants) {
    it(`${script}: finds ${what}`, () => {
      expect(read(file).includes(from)).toBe(true);
      const changed = read(file).replace(from, to);
      const found = file === script ? shadowedInCleanup(changed) : shadowedInCleanup(read(script), { [file]: changed });
      expect(found).not.toEqual([]);
    });
  }
  it("mac-window-shot.sh: finds its binary's variable named as the lib's locals are (bin)", () => {
    const source = read("mac-window-shot.sh");
    expect(source).toContain('\nBIN="$app/Contents/MacOS/');
    expect(shadowedInCleanup(source.replace('\nBIN="', '\nbin="').replaceAll('"$BIN"', '"$bin"'))).toContain("bin (a local in check_build)");
  });
  it("mac-terminal-check.sh: finds run_test_tool's old local for the rlxd home pattern, as the cleanup reads it", () => {
    const libSource = read("lib/check-identity.sh");
    const old = libSource.replace("  local home_re='", "  local rlxd_home='").replace('"$home" =~ $home_re', '"$home" =~ $rlxd_home');
    expect(shadowedInCleanup(read("mac-terminal-check.sh"), { "lib/check-identity.sh": old })).toEqual(["rlxd_home (a local in run_test_tool)"]);
  });

  const stepMutants = [
    ["the rlxd home's removal, not a cleanup step", "mac-terminal-check.sh", '    cleanup_step remove_private_dir "$rlxd_home" rlxapp-rlxd\n', '    remove_private_dir "$rlxd_home" rlxapp-rlxd\n'],
    ["the private server's end, not a cleanup step", "mac-dashboard-idle.sh", "  cleanup_step end_server\n", "  end_server\n"],
    ["the work dir's removal, not a cleanup step", "mac-window-shot.sh", '  cleanup_step remove_private_dir "$work" rlx-shot\n', '  [[ -z "$work" ]] || remove_private_dir "$work" rlx-shot\n'],
    ["end_cleanup before the last step", "mac-window-shot.sh", '  cleanup_step remove_private_dir "$work" rlx-shot\n  end_cleanup "$run_status"\n', '  end_cleanup "$run_status"\n  cleanup_step remove_private_dir "$work" rlx-shot\n'],
    ["the app's stop in a loop of its own", "mac-native-check.sh", "  cleanup_step stop_apps\n", '  for pid in $(app_pids); do cleanup_step stop_check_app "$pid" "$EXE"; done\n'],
    ["a lookup inside a test", "measure-budgets.sh", "  cleanup_step stop_apps\n", '  if [[ -n "$(check_app_pids "$BIN")" ]]; then cleanup_step stop_apps; fi\n'],
  ];
  for (const [what, script, from, to] of stepMutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(outsideCleanupSteps(source.replace(from, to))).not.toEqual([]);
    });
  }

  // Each is found: a cleanup that doesn't end on the run's status. [what, script, from, to]
  const statusMutants = [
    ["no end_cleanup", "mac-fleet-idle.sh", '  end_cleanup "$run_status"\n}', "}"],
    ["end_cleanup on 0, whatever the run's status", "measure-budgets.sh", '  end_cleanup "$run_status"\n', "  end_cleanup 0\n"],
    ["the status read after a step", "mac-terminal-check.sh", "  local run_status=$?\n  # The app only", "  cleanup_step end_server\n  local run_status=$?\n  # The app only"],
  ];
  for (const [what, script, from, to] of statusMutants) {
    it(`${script}: finds ${what}`, () => {
      const source = read(script);
      expect(source.includes(from)).toBe(true);
      expect(endsOnItsStatus(source.replace(from, to))).toBe(false);
    });
  }

  // Each is found: an rm a cleanup runs outside the removers. [what, script, file changed, from, to, the function it is in]
  const removalMutants = [
    ["the rlxd home's removal back on rm -rf, as a cleanup step", "mac-terminal-check.sh", "mac-terminal-check.sh", '    cleanup_step remove_private_dir "$rlxd_home" rlxapp-rlxd\n', '    cleanup_step rm -rf "$rlxd_home"\n', "cleanup"],
    ["the socket's removal back on rm -f", "mac-native-check.sh", "mac-native-check.sh", '  cleanup_step remove_test_socket "$socket_path"\n', '  cleanup_step rm -f "$socket_path"\n', "cleanup"],
    ["an rm in a step's own function", "mac-terminal-check.sh", "mac-terminal-check.sh", "end_fleet_server() { T2 kill-server 2>/dev/null || true; }", 'end_fleet_server() { T2 kill-server 2>/dev/null || true; rm -rf "$tmux_dir"; }', "end_fleet_server"],
    ["an rm in a lib function a step runs", "mac-dashboard-idle.sh", "lib/check-identity.sh", "  local pid=$1 name=$2\n", '  local pid=$1 name=$2\n  rm -f "/tmp/$name"\n', "end_test_server"],
    ["an rm inside a $( ) of a function a step reaches", "mac-window-shot.sh", "lib/quit-app.sh", '[[ "$(ps -o comm= -p "$1" 2>/dev/null)" == "$2" ]]', '[[ "$(ps -o comm= -p "$1" 2>/dev/null; rm -rf "$2")" == "$2" ]]', "is_app"],
  ];
  for (const [what, script, file, from, to, fn] of removalMutants) {
    it(`${script}: finds ${what}`, () => {
      expect(read(file).includes(from)).toBe(true);
      const changed = read(file).replace(from, to);
      const removals = file === script ? removalsOutsideRemovers(changed) : removalsOutsideRemovers(read(script), { [file]: changed });
      expect(removals.filter((r) => r.startsWith(`${fn}: `) && /(^|\s)rm\s/.test(r.slice(fn.length + 2)))).toHaveLength(1);
    });
  }
});

/** A fake app's executable: a bash script whose bytes hold `id`; once started it runs `body`. */
function fakeApp(path, id, body) {
  writeExecutable(path, `#!/bin/bash\n# ${id}\n${body}\n`);
  return path;
}

/**
 * A binary at that path whose bytes hold `id` (`size` bytes long, if given), running: /bin/sleep
 * under its path (a sleeper's), as ps shows an app's executable. The file itself isn't run: the
 * lib reads only ps's path and that file, and macOS takes seconds to start one as large as
 * CHECK_SCAN_MAX (about 3 s, longer under load), so a wait for it would race the test.
 */
async function runningBinary(started, path, id, size) {
  mkdirSync(dirname(path), { recursive: true });
  fakeApp(path, id, 'exec -a "$0" /bin/sleep 600');
  if (size !== undefined) truncateSync(path, size);
  return sleeper(started, path);
}

/** lsappinfo that finds the app of bundle id $FAKE_ID as pid $FAKE_PID (nothing by default), and a pgrep that finds nothing: no lookup of an app goes by a command line. */
function fakeLaunchServices(bin) {
  writeExecutable(
    join(bin, "lsappinfo"),
    '#!/bin/sh\ncase "$1" in\n  find) [ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\' ;;\n  info) [ -n "$FAKE_ID" ] && echo "    pid = $FAKE_PID token=[pid=$FAKE_PID]" ;;\nesac\nexit 0\n',
  );
  writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
}

/** The ps of ownProcessList (running-fakes.mjs), whose list of every process also holds each of `pids`. */
function listedToo(bin, work, ...pids) {
  writeExecutable(join(bin, "ps"), `#!/bin/sh\nif [ "$1" = -axo ]; then /bin/ps "$@" | /usr/bin/awk -v work=" ${work}/" -v pids=" ${pids.join(" ")} " 'index($0, work) || index(pids, " " $1 " ")'; exit 0; fi\nexec /bin/ps "$@"\n`);
}

/** grep, plutil and stat, first on PATH, that log each call's arguments to `log`, then run the real one: but for a path under /Applications/rlx.app, which they don't read (status 1). */
function loggedReads(bin, log) {
  for (const tool of ["grep", "plutil", "stat"]) {
    writeExecutable(join(bin, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> '${log}'\nfor a in "$@"; do case "$a" in /Applications/rlx.app/*) exit 1 ;; esac; done\nexec /usr/bin/${tool} "$@"\n`);
  }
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
/** A script's function definitions alone, as written (each as definitions() reads it): none of its other code. */
function definitionsText(source) {
  const lines = source.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\(\) \{(.*)$/.exec(lines[i]);
    if (!m) continue;
    const start = i;
    if (!/\}\s*$/.test(m[2])) while (i < lines.length && lines[i] !== "}") i++;
    out.push(lines.slice(start, i + 1).join("\n"));
  }
  return out.join("\n");
}

// A cleanup may read a wrong value (a function's local of the same name, or any other way): each
// removal checks the path in its own step (remove_private_dir, remove_test_socket), and removes
// nothing but the run's own folders and socket. These run the lib's removers, and each script's
// own cleanup (its function definitions alone, on the lib), with an rm first on PATH that logs
// each call and runs only inside the test's folder, next to guard tools that log and do nothing.
// The user's temp folder, where mktemp -t makes a run's work dir, is the test's own (a getconf
// first on PATH says so), and TMPDIR is the fake home: TMPDIR=$HOME widens nothing. The private
// tmux servers' folder (TMUX_TMPDIR) is the test's own too.
describe.skipIf(process.platform !== "darwin")("a check's cleanup removes only the run's own folders", () => {
  let t;
  let home;
  let marks;
  let bin;
  let temp;
  let sockets;
  let copies = 0;
  const made = [];
  const uid = process.getuid?.();

  beforeEach(() => {
    t = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-remove-")));
    home = join(t, "fake-home");
    marks = join(t, "marks");
    bin = join(t, "bin");
    temp = join(t, "tmp");
    sockets = join(t, "s", `tmux-${uid}`);
    for (const dir of [home, marks, bin, temp, sockets]) mkdirSync(dir, { recursive: true });
    writeExecutable(join(bin, "rm"), `#!/bin/sh\necho "$*" >> "${marks}/rm"\nfor a; do case "$a" in -*) ;; "${t}"/*|/tmp/rlxapp-rlxd.*|/tmp/rlxapp-tmux.*) ;; *) exit 1 ;; esac; done\nexec /bin/rm "$@"\n`);
    for (const tool of ["open", "osascript", "pkill", "killall", "kill", "tmux", "screencapture", "rlxd", "rlx", "lsappinfo"]) {
      writeExecutable(join(bin, tool), `#!/bin/sh\necho "$*" >> "${marks}/${tool}"\nexit 1\n`);
    }
    userTempDir(bin, temp);
  });
  afterEach(() => {
    for (const dir of made.splice(0)) if (/^\/tmp\/rlxapp-(rlxd|tmux)\.[A-Za-z0-9]+$/.test(dir)) rmSync(dir, { recursive: true, force: true });
    rmSync(t, { recursive: true, force: true });
  });

  const read = (name) => (existsSync(join(marks, name)) ? readFileSync(join(marks, name), "utf8").trim().split("\n") : []);
  const env = (more = {}) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: home, TMUX_TMPDIR: join(t, "s"), LIB: lib, ...more });
  /** A bash that sources the lib (or $LIB) and runs `body`, with "$@" the args, in `cwd`. */
  const run = (body, args = [], more = {}, cwd = t) =>
    spawnSync("bash", ["-c", `set -euo pipefail; source "$LIB"; ${body}`, "bash", ...args], { encoding: "utf8", cwd, env: env(more), timeout: 60_000 });
  /** Each path's status from remove_test_socket, one a line. */
  const statuses = (paths, more) => run(`for p in "$@"; do s=0; remove_test_socket "$p" || s=$?; echo "$s"; done`, paths, more);
  /** Each [path, prefix]'s status from remove_private_dir, one a line. */
  const dirStatuses = (pairs, cwd, more) => run('while (($#)); do s=0; remove_private_dir "$1" "$2" || s=$?; echo "$s"; shift 2; done', pairs.flat(), more, cwd);
  const keep = (path, dir = true) => {
    if (dir) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "keep"), "kept");
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "kept");
    }
    return path;
  };
  /** A copy of the lib's folder whose check-identity.sh has each `from` as `to`: that file's path. */
  const libWith = (from, to) => {
    const copy = join(t, `lib-${copies++}`);
    cpSync(dirname(lib), copy, { recursive: true });
    const file = join(copy, "check-identity.sh");
    const text = readFileSync(file, "utf8");
    expect(text.includes(from)).toBe(true);
    writeFileSync(file, text.split(from).join(to));
    return file;
  };

  it("remove_private_dir removes the run's own folder of the prefix it is given, right where that kind is made, and refuses any other path, with no rm", () => {
    const pattern = "^/tmp/rlxapp-rlxd\\.[A-Za-z0-9]+$";
    const ours = [mkdtempSync("/tmp/rlxapp-rlxd."), mkdtempSync("/tmp/rlxapp-tmux.")];
    made.push(...ours);
    const budgets = keep(join(temp, "rlxapp-budgets.Ab12Cd34"));
    const wrong = [
      [keep(join(home, ".rlx")), "rlxapp-budgets"],
      // Its own name in TMPDIR (the fake home), where mktemp -t never made it.
      [keep(join(home, "rlxapp-budgets.Ab12Cd34")), "rlxapp-budgets"],
      [keep(join(home, "rlxapp-tmux.Ab12Cd34")), "rlxapp-tmux"],
      [`${temp}/../fake-home/rlxapp-budgets.Ab12Cd34`, "rlxapp-budgets"],
      [keep(join(temp, "rlxapp-other.Ab12Cd34")), "rlxapp-budgets"],
      [keep(join(temp, "rlxapp-budgets.Ab12Cd34", "sub")), "rlxapp-budgets"],
      // Another check's work dir, right in the temp folder: not this script's to remove.
      [budgets, "rlxapp-terminal-check"],
      [budgets, "rlx-shot"],
      // A private home under another kind's prefix, or out of /tmp; a home's kind in the temp folder.
      [ours[0], "rlxapp-tmux"],
      [ours[0], "rlxapp-terminal-check"],
      [`/private${ours[0]}`, "rlxapp-rlxd"],
      [`${ours[0]}/..`, "rlxapp-rlxd"],
      [`${ours[0]}/`, "rlxapp-rlxd"],
      [keep(join(temp, "rlxapp-rlxd.Ab12Cd34")), "rlxapp-rlxd"],
      // run_test_tool's old local, read as the rlxd home: a path relative to where the cleanup ran.
      [pattern, "rlxapp-rlxd"],
      // No prefix, or one that isn't a check's: refused, the path empty or not.
      [budgets, ""],
      [budgets, "rlxapp-budgets.Ab12Cd34"],
      ["", "rlxapp-other"],
    ];
    keep(join(home, pattern));
    const r = dirStatuses(wrong, home);
    expect(r.stdout.trim().split("\n")).toEqual(wrong.map(() => "2"));
    for (const [p] of wrong) expect(r.stderr).toContain(`not removing '${p}'`);
    expect(read("rm")).toEqual([]);
    for (const p of [join(home, ".rlx", "keep"), join(home, "rlxapp-budgets.Ab12Cd34", "keep"), join(home, "rlxapp-tmux.Ab12Cd34", "keep"), join(home, pattern, "keep"), join(temp, "rlxapp-other.Ab12Cd34", "keep"), join(budgets, "sub", "keep"), join(temp, "rlxapp-rlxd.Ab12Cd34", "keep"), ours[0], ours[1]]) {
      expect(existsSync(p)).toBe(true);
    }

    const work = [
      [keep(join(temp, "rlxapp-terminal-check.Zz9")), "rlxapp-terminal-check"],
      [keep(join(temp, "rlx-shot.Q1w2E3r4")), "rlx-shot"],
      [budgets, "rlxapp-budgets"],
    ];
    const ok = dirStatuses([["", "rlxapp-budgets"], [ours[0], "rlxapp-rlxd"], [ours[1], "rlxapp-tmux"], ...work]);
    expect({ out: ok.stdout.trim().split("\n"), err: ok.stderr }).toEqual({ out: ["0", "0", "0", "0", "0", "0"], err: "" });
    expect([...ours, ...work.map(([p]) => p)].filter((p) => existsSync(p))).toEqual([]);
    expect(read("rm")).toHaveLength(5);
  });

  it("remove_private_dir takes a work dir only in the folder mktemp -t uses: the user's temp folder, whatever TMPDIR says; TMPDIR, else /tmp, only without one", () => {
    // The real getconf, and an rm that only logs: each path here is a name, never made.
    rmSync(join(bin, "getconf"));
    writeExecutable(join(bin, "rm"), `#!/bin/sh\necho "$*" >> "${marks}/rm"\n`);
    const userTemp = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout.trim();
    expect(userTemp).toMatch(/^\/.+\/$/);
    const name = "rlxapp-budgets.Zz9Q8w7E";
    const pairs = [
      [join(home, name), "rlxapp-budgets"],
      [`${userTemp}${name}`, "rlxapp-budgets"],
    ];
    expect(dirStatuses(pairs).stdout.trim().split("\n")).toEqual(["2", "0"]);
    expect(read("rm")).toEqual([`-rf -- ${userTemp}${name}`]);
    // Where getconf finds none, mktemp -t uses TMPDIR, else /tmp: so does the remover.
    writeExecutable(join(bin, "getconf"), "#!/bin/sh\nexit 1\n");
    expect(dirStatuses(pairs).stdout.trim().split("\n")).toEqual(["0", "2"]);
    expect(dirStatuses([[`/tmp/${name}`, "rlxapp-budgets"], ...pairs], t, { TMPDIR: "" }).stdout.trim().split("\n")).toEqual(["0", "2", "2"]);
  });

  // Each rule above, loosened in a copy of the lib, lets the run remove a folder that isn't its own:
  // the test above would fail. [what, the lib's text, the loosened text, the folder and the prefix given]
  const dirMutants = [
    ["any check's work name taken", '  name_re="^$prefix\\\\.[A-Za-z0-9]+\\$"\n', "  name_re='^(rlxapp-[a-z-]+|rlx-shot)\\.[A-Za-z0-9]+$'\n", () => [join(temp, "rlxapp-budgets.Ab12Cd34"), "rlxapp-terminal-check"]],
    ["TMPDIR taken as the temp folder", "      temp=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)\n", "      temp=${TMPDIR-}\n", () => [join(home, "rlxapp-budgets.Ab12Cd34"), "rlxapp-budgets"]],
  ];
  for (const [what, from, to, target] of dirMutants) {
    it(`remove_private_dir: with ${what}, it removes a folder that isn't the run's own`, () => {
      const [path, prefix] = target();
      keep(path);
      const r = dirStatuses([[path, prefix]], t, { LIB: libWith(from, to) });
      expect([r.stdout.trim(), existsSync(path)]).toEqual(["0", false]);
    });
  }

  it("remove_test_socket removes a private server's socket right in this user's tmux folder under TMUX_TMPDIR (else /tmp), by its real path as tmux names it, and refuses any other path, with no rm", () => {
    symlinkSync(join(t, "s"), join(t, "link"));
    const wrong = [
      keep(join(home, "rlxapp-test-1"), false),
      // A tmux-<uid> folder, but not TMUX_TMPDIR's.
      keep(join(home, `tmux-${uid}`, "rlxapp-test-1"), false),
      keep(join(t, "s", `tmux-${uid + 1}`, "rlxapp-test-1"), false),
      keep(join(sockets, "rlxapp-test-dir")),
      keep(join(sockets, "default"), false),
      `${sockets}/../tmux-${uid}/rlxapp-test-2`,
      `${sockets}/./rlxapp-test-2`,
      `${sockets}//rlxapp-test-2`,
      `tmux-${uid}/rlxapp-test-2`,
      // TMUX_TMPDIR's folder by a link: tmux names the socket by its real path.
      join(t, "link", `tmux-${uid}`, "rlxapp-test-2"),
    ];
    keep(join(sockets, "rlxapp-test-2"), false);
    for (const more of [{}, { TMUX_TMPDIR: join(t, "link") }]) {
      const r = statuses(wrong, more);
      expect(r.stdout.trim().split("\n")).toEqual(wrong.map(() => "2"));
      for (const p of wrong) expect(r.stderr).toContain(`not removing '${p}'`);
    }
    expect(read("rm")).toEqual([]);
    for (const p of [join(home, "rlxapp-test-1"), join(home, `tmux-${uid}`, "rlxapp-test-1"), join(t, "s", `tmux-${uid + 1}`, "rlxapp-test-1"), join(sockets, "rlxapp-test-dir", "keep"), join(sockets, "default"), join(sockets, "rlxapp-test-2")]) {
      expect(existsSync(p)).toBe(true);
    }
    // TMUX_TMPDIR by its link, as a script may be given it: the socket is still its real path.
    const ok = statuses(["", join(sockets, "rlxapp-test-2"), join(sockets, "rlxapp-test-gone")], { TMUX_TMPDIR: join(t, "link") });
    expect({ out: ok.stdout.trim().split("\n"), err: ok.stderr }).toEqual({ out: ["0", "0", "0"], err: "" });
    expect(existsSync(join(sockets, "rlxapp-test-2"))).toBe(false);
  });

  it("remove_test_socket: with any tmux-<uid> folder taken, as before, it removes a socket out of TMUX_TMPDIR's", () => {
    const path = keep(join(home, `tmux-${uid}`, "rlxapp-test-1"), false);
    const r = statuses([path], { LIB: libWith('"${target%/*}" == "$sockets"', '"${target%/*}" == */tmux-"$UID"') });
    expect([r.stdout, existsSync(path)]).toEqual(["0\n", false]);
  });

  it("end_cleanup turns a pass whose cleanup had a failed step into 1, naming the step; any other status stands", () => {
    const go = (status, steps) => run(`cleanup() { local run_status=$?; ${steps.map((s) => `cleanup_step ${s}; `).join("")}end_cleanup "$run_status"; }; trap cleanup EXIT; exit ${status}`);
    const failed = go(0, ["true", "false", 'refuse step "a refusal"', "true"]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("the run passed, but its cleanup didn't: false (status 1); refuse step a refusal (status 2). It ends with status 1");
    expect(go(3, ["false"]).status).toBe(3);
    expect(go(2, ["false"]).status).toBe(2);
    const passed = go(0, ["true", "true"]);
    expect({ status: passed.status, err: passed.stderr }).toEqual({ status: 0, err: "" });
  });

  it("with_timeout: a command past the limit gets SIGTERM, then SIGKILL 2 s on if it still runs, and the call ends with 124; one that ends in time, with its own status", () => {
    const timed = (body) => {
      const started = Date.now();
      const r = run(`s=0; ${body} || s=$?; echo "status $s"`);
      return { out: r.stdout, err: r.stderr, ms: Date.now() - started };
    };
    const quick = timed("with_timeout 5 bash -c 'echo out; echo err >&2; exit 7'");
    expect({ out: quick.out, err: quick.err }).toEqual({ out: "out\nstatus 7\n", err: "err\n" });
    expect(quick.ms).toBeLessThan(4_500);
    // Ended by the TERM at the limit; and one that exits 0 on it: 124 either way, and no notice
    // from bash of the signal.
    for (const command of ["/bin/sleep 30", `bash -c 'trap "exit 0" TERM; while :; do /bin/sleep 0.1; done'`]) {
      const termed = timed(`with_timeout 1 ${command}`);
      expect({ out: termed.out, err: termed.err }).toEqual({ out: "status 124\n", err: "" });
      expect(termed.ms).toBeLessThan(10_000);
    }
    // One that ignores the TERM: killed 2 s on, not left to run out its 30 s.
    const ignoring = timed(`with_timeout 1 bash -c 'trap "" TERM; echo "$$" > "${marks}/ignoring"; exec /bin/sleep 30'`);
    expect({ out: ignoring.out, err: ignoring.err }).toEqual({ out: "status 124\n", err: "" });
    expect(ignoring.ms).toBeGreaterThanOrEqual(3_000);
    expect(ignoring.ms).toBeLessThan(10_000);
    expect(alive(Number(read("ignoring")[0]))).toBe(false);
  }, 30_000);

  it("run_test_tool gives a tool TEST_TOOL_SECONDS once its checks pass, and a refusal still ends the caller", () => {
    const rlxd = join(t, "tools", "rlxd");
    mkdirSync(dirname(rlxd));
    writeExecutable(rlxd, '#!/bin/sh\ncase "$1" in stop) exec /bin/sleep 30 ;; esac\necho "ran $1"\n');
    const call = (seconds, rlxHome, args) => run(`s=0; TEST_TOOL_SECONDS=${seconds} run_test_tool rlxd "$1" -u AISQUARE_HOME RLX_HOME=${rlxHome} -- ${args} || s=$?; echo "went on $s"`, [rlxd]);
    const started = Date.now();
    const blocked = call(1, "/tmp/rlxapp-rlxd.none", "stop");
    expect(blocked.stdout.trim()).toBe("went on 124");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(call("''", "/tmp/rlxapp-rlxd.none", "status").stdout.trim()).toBe("ran status\nwent on 0");
    for (const [seconds, rlxHome] of [[1, join(home, ".rlx")], ["x", "/tmp/rlxapp-rlxd.none"]]) {
      const refused = call(seconds, rlxHome, "stop");
      expect({ status: refused.status, out: refused.stdout }).toEqual({ status: 2, out: "" });
    }
  }, 30_000);

  describe("run_test_tool: a TEST_TOOL_SECONDS the script was started with has no effect, and the tool never sees one", () => {
    /** run_test_tool on a stand-in rlxd that says whether it sees TEST_TOOL_SECONDS, with `exported` in the script's environment. */
    const call = (exported, args, { set = "", libFile = lib } = {}) => {
      const rlxd = join(t, "tools", "rlxd");
      mkdirSync(dirname(rlxd), { recursive: true });
      writeExecutable(rlxd, '#!/bin/sh\ncase "$1" in slow) /bin/sleep 1.5 ;; esac\necho "ran $1, TEST_TOOL_SECONDS ${TEST_TOOL_SECONDS-unset}"\n');
      const r = run(`s=0; ${set} run_test_tool rlxd "$1" -u AISQUARE_HOME RLX_HOME=/tmp/rlxapp-rlxd.none -- ${args} || s=$?; echo "went on $s"`, [rlxd], { TEST_TOOL_SECONDS: exported, LIB: libFile });
      return { status: r.status, out: r.stdout };
    };

    it("not a whole number (it would refuse every call), nor a limit, nor seen by the tool, nor when the call sets one", () => {
      expect(call("x", "status")).toEqual({ status: 0, out: "ran status, TEST_TOOL_SECONDS unset\nwent on 0\n" });
      expect(call("1", "slow")).toEqual({ status: 0, out: "ran slow, TEST_TOOL_SECONDS unset\nwent on 0\n" });
      expect(call("x", "status", { set: "TEST_TOOL_SECONDS=5" })).toEqual({ status: 0, out: "ran status, TEST_TOOL_SECONDS unset\nwent on 0\n" });
    }, 30_000);
    it("kept at the lib's load, an exported one refuses every call", () => {
      expect(call("x", "status", { libFile: libWith("\nunset TEST_TOOL_SECONDS\n", "\n") })).toEqual({ status: 2, out: "" });
    });
    it("left in the tool's environment, the tool sees the call's", () => {
      expect(call("", "status", { set: "TEST_TOOL_SECONDS=5", libFile: libWith("env -u TEST_TOOL_SECONDS ", "env ") }).out).toBe("ran status, TEST_TOOL_SECONDS 5\nwent on 0\n");
    });
  });

  /**
   * mac-terminal-check.sh's stop_rlxd as a cleanup step, on a stand-in rlxd whose stop ignores
   * SIGTERM (or, with `ignore` false, ends on it) and would run 6 s, with the stop's limit at 1 s
   * (the script's is 10 s): the step's outcome, how long it took, and whether the stop still ran
   * when it ended.
   */
  const stopIgnoringTerm = (libFile = lib, ignore = true) => {
    const source = readFileSync(join(scripts, "mac-terminal-check.sh"), "utf8");
    const from = "TEST_TOOL_SECONDS=10 R stop";
    expect(source.includes(from)).toBe(true);
    const rlxd = join(t, "tools", "rlxd");
    mkdirSync(dirname(rlxd), { recursive: true });
    writeExecutable(rlxd, `#!/bin/sh\ncase "$1" in stop) echo "$$" > "${marks}/stop"; ${ignore ? "trap '' TERM; " : ""}exec /bin/sleep 6 ;; esac\n`);
    const harness = join(t, "stop-rlxd.sh");
    const defs = definitionsText(source).replace(from, "TEST_TOOL_SECONDS=1 R stop");
    writeFileSync(harness, ["set -euo pipefail", 'source "$LIB"', defs, `rlxd_bin='${rlxd}'`, "rlxd_home=/tmp/rlxapp-rlxd.none", "cleanup_step stop_rlxd", 'echo "failed: $CLEANUP_FAILED"', ""].join("\n"));
    const started = Date.now();
    const r = spawnSync("bash", [harness], { encoding: "utf8", cwd: t, env: env({ LIB: libFile }), timeout: 60_000 });
    const ms = Date.now() - started;
    // The stop's own pid (it execs its sleep), so `running` looks at that process.
    const stopPid = read("stop")[0];
    expect(stopPid).toMatch(/^[1-9][0-9]*$/);
    return { out: r.stdout, said: r.stderr.includes("rlxd's stop on /tmp/rlxapp-rlxd.none didn't end within"), ms, running: alive(Number(stopPid)) };
  };

  it("mac-terminal-check.sh: an rlxd stop that ignores SIGTERM is killed 2 s past the limit, and its cleanup step fails", () => {
    const r = stopIgnoringTerm();
    expect({ out: r.out, said: r.said, running: r.running }).toEqual({ out: "failed: stop_rlxd (status 1)\n", said: true, running: false });
    expect(r.ms).toBeLessThan(5_000);
  }, 30_000);

  // Each rule of with_timeout's, loosened in a copy of the lib: the test above would fail.
  it("mac-terminal-check.sh: with with_timeout's SIGKILL gone, that stop runs past the limit and its grace, to its own end", () => {
    expect(stopIgnoringTerm(libWith('then kill -KILL "$job" 2>/dev/null; fi', "then :; fi")).ms).toBeGreaterThanOrEqual(5_500);
  }, 30_000);
  it("mac-terminal-check.sh: with with_timeout's own status for a command it signalled gone, a stop cut at the limit passes", () => {
    const r = stopIgnoringTerm(libWith("  if ((watched == 3)); then return 124; fi\n", ""), false);
    expect({ out: r.out, said: r.said }).toEqual({ out: "failed: \n", said: false });
  }, 30_000);

  /**
   * A script's cleanup, on the lib: its function definitions, every name the cleanup reads set
   * (empty, but for the lib's own), then `values`; it exits 0, so its trap runs the cleanup.
   */
  const cleanupOf = (script, values, libFile = lib) => {
    const source = readFileSync(join(scripts, script), "utf8");
    const defaults = [...cleanupReads(source)].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).map((n) => `[[ -n "\${${n}+x}" ]] || ${n}=""`);
    const set = Object.entries(values).map(([n, v]) => `${n}='${v}'`);
    const harness = join(t, script);
    writeFileSync(harness, ["set -euo pipefail", 'source "$LIB"', definitionsText(source), ...defaults, ...set, "trap cleanup EXIT", "exit 0", ""].join("\n"));
    return spawnSync("bash", [harness], { encoding: "utf8", cwd: home, env: env({ LIB: libFile }), timeout: 60_000 });
  };
  const prefixOf = (script) => /mktemp -d -t ([A-Za-z0-9-]+)\)\n/.exec(readFileSync(join(scripts, script), "utf8"))?.[1];
  const valuesFor = (script) => {
    const reads = cleanupReads(readFileSync(join(scripts, script), "utf8"));
    const values = {};
    // Named as its own would be, in TMPDIR (the fake home), which isn't where mktemp -t made it.
    if (reads.has("work")) values.work = keep(join(home, `${prefixOf(script)}.Ab12Cd34`));
    if (reads.has("WORK")) values.WORK = keep(join(home, `${prefixOf(script)}.Ab12Cd34`));
    // Named as the private server's is, in a tmux folder that isn't TMUX_TMPDIR's.
    if (reads.has("socket_path")) values.socket_path = keep(join(home, `tmux-${uid}`, "rlxapp-test-1"), false);
    if (reads.has("rlxd_home")) values.rlxd_home = keep(join(home, ".rlx"));
    if (reads.has("tmux_dir")) values.tmux_dir = keep(join(home, "rlxapp-tmux.Ab12Cd34"));
    return values;
  };

  for (const [k, script] of checkScripts.entries()) {
    it(`${script}: its cleanup, with each path it removes not the run's own, removes nothing, says so, and a pass ends with 1`, () => {
      const values = valuesFor(script);
      // Its work dir as its own is named (rlxapp-<check>.* or rlx-shot.*), in another folder.
      expect(prefixOf(script)).toMatch(/^(rlxapp-[a-z-]+|rlx-shot)$/);
      expect(Object.keys(values).some((n) => /^work$/i.test(n))).toBe(true);
      const r = cleanupOf(script, values);
      expect(r.status).toBe(1);
      for (const value of Object.values(values)) {
        expect(r.stderr).toContain(`not removing '${value}'`);
        expect(existsSync(value)).toBe(true);
      }
      expect(r.stderr).toContain(`${script}: the run passed, but its cleanup didn't: `);
      expect(read("rm")).toEqual([]);
      for (const tool of ["open", "osascript", "pkill", "killall", "kill", "tmux", "screencapture", "rlxd", "rlx"]) expect({ tool, calls: read(tool) }).toEqual({ tool, calls: [] });
      // A refusal inside a stop step's lookup (no check build to look for here) ends that step, and is reported.
      const stopsApps = /^stop_apps\(\)/m.test(readFileSync(join(scripts, script), "utf8"));
      expect({ stopsApps, reported: r.stderr.includes("a cleanup step ended with status 2 (stop_apps)") }).toEqual({ stopsApps, reported: stopsApps });
    });

    it(`${script}: its cleanup, with another check's work dir right in the temp folder as its own, removes nothing`, () => {
      const other = prefixOf(checkScripts[(k + 1) % checkScripts.length]);
      expect(other).not.toBe(prefixOf(script));
      const name = Object.keys(valuesFor(script)).find((n) => /^work$/i.test(n));
      const value = keep(join(temp, `${other}.Ab12Cd34`));
      const r = cleanupOf(script, { [name]: value });
      expect(r.stderr).toContain(`not removing '${value}'`);
      expect([r.status, existsSync(join(value, "keep")), read("rm")]).toEqual([1, true, []]);
    });
  }

  it("mac-terminal-check.sh: its cleanup, with run_test_tool's old pattern read as the rlxd home, removes nothing", () => {
    const pattern = "^/tmp/rlxapp-rlxd\\.[A-Za-z0-9]+$";
    keep(join(home, pattern));
    const values = { ...valuesFor("mac-terminal-check.sh"), rlxd_home: pattern, work: keep(join(home, ".rlx")) };
    const r = cleanupOf("mac-terminal-check.sh", values);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`not removing '${pattern}'`);
    expect([existsSync(join(home, pattern, "keep")), existsSync(join(home, ".rlx", "keep")), read("rm")]).toEqual([true, true, []]);
  });

  it("mac-terminal-check.sh: with a remover that checks only for a value, the same cleanup removes them (the check above would fail)", () => {
    const libCopy = libWith('  if [[ "$temp" == /?* && "$parent" == "$temp" && "${target##*/}" =~ $name_re ]]; then\n', '  if [[ -n "$target" ]]; then\n');
    const values = valuesFor("mac-terminal-check.sh");
    cleanupOf("mac-terminal-check.sh", values, libCopy);
    expect([values.rlxd_home, values.tmux_dir, values.work].map((p) => existsSync(p))).toEqual([false, false, false]);
  });
});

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
      ["await_check_app", String(decoy.pid), decoyExe],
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
    // --t0: the wall-clock time first, then open with the other options, the bundle last.
    const before = Date.now();
    const timed = run('open_check_app "$1" -n --t0 "$2" -F --env B=2', [check.app, join(work, "t0")]);
    expect(timed.status).toBe(0);
    const t0 = Number(readFileSync(join(work, "t0"), "utf8"));
    expect(t0).toBeGreaterThanOrEqual(before);
    expect(t0).toBeLessThanOrEqual(Date.now());
    expect(readFileSync(join(marks, "open"), "utf8")).toBe(`-n --env A=1 ${check.app}\n-n -F --env B=2 ${check.app}\n`);
    // Started under env with the arguments given: A=2, then none.
    expect(readFileSync(`${exe}.env`, "utf8")).toBe("2\n\n");
    expect(alive(decoy.pid)).toBe(true);
  });

  it("await_check_app waits for the start's pid to run the check build: 0 once it does, 1 when it ended first, 2 while it still runs something else", () => {
    // Each stays a shell first, as when env's exec comes late under load: then runs as the check
    // build, ends, or runs /bin/sleep under its own name.
    const late = fakeApp(join(work, "late-rlxapp"), CHECK_ID, 'sleep 1\nexec -a "$0" /bin/sleep 600');
    const ends = fakeApp(join(work, "ends-rlxapp"), CHECK_ID, "sleep 1\nexit 3");
    const other = fakeApp(join(work, "other-rlxapp"), CHECK_ID, "exec /bin/sleep 600");
    const result = run(
      `for bin in "$1" "$2" "$3"; do
        start_check_app "$bin" "$4"
        pid=$CHECK_APP_PID
        now=0; is_check_app "$pid" "$bin" || now=$?
        awaited=0; await_check_app "$pid" "$bin" 15 || awaited=$?
        then=0; is_check_app "$pid" "$bin" || then=$?
        echo "\${bin##*/}: at once $now, awaited $awaited, then $then"
        if ((awaited == 0)); then end_check_app "$pid" "$bin" 50; fi
        if ((awaited == 2)); then kill "$pid"; fi
      done
      s=0; await_check_app 12x "$1" || s=$?; echo "not a pid: $s"
      await_check_app "$$" "$1" 0; echo went on`,
      [late, ends, other, join(work, "log")],
    );
    expect({ status: result.status, out: result.stdout }).toEqual({
      status: 2,
      out: "late-rlxapp: at once 1, awaited 0, then 0\nends-rlxapp: at once 1, awaited 1, then 1\nother-rlxapp: at once 1, awaited 2, then 1\nnot a pid: 1\n",
    });
    expect(result.stderr).toContain("await_check_app: '0' isn't a count of tenths of a second.");
    expect(alive(decoy.pid)).toBe(true);
  }, 30_000);

  /** A check build, running: /bin/sleep under its bundle executable's path. */
  async function runningCheck() {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    fakeApp(check.exe, CHECK_ID, 'exec -a "$0" /bin/sleep 600');
    const child = spawn(check.exe, [], { stdio: "ignore" });
    started.push(child);
    await until(`pid ${child.pid} to run as ${check.exe}`, () => comm(child.pid) === check.exe);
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
      ["open_check_app", check.app, "--t0"],
      ["open_check_app", check.app, "--t0", "-a"],
      ["open_check_app", check.app, "--t0", ""],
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
      // tmux takes the last -L or -S: none may follow the private server's, alone or among flags.
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x", "-f", "/dev/null", "-L", "asq", "kill-server"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x", "-S", "/tmp/tmux-501/default", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-S", "/tmp/rlxapp-tmux.Ab12Cd/tmux-501/asq", "-L", "asq", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x", "-Lasq", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x", "-vL", "asq", "ls"],
      ["run_test_tool", "tmux", tmux, "--", "-L", "rlxapp-test-x", "-f", "/dev/null", "-2S", "/tmp/tmux-501/default", "ls"],
      // AISQUARE_HOME set again after the -u: env would hand rlxd the owner's.
      ["run_test_tool", "rlxd", rlxd, "-u", "AISQUARE_HOME", `AISQUARE_HOME=${work}/.aisquare`, "RLX_HOME=/tmp/rlxapp-rlxd.Ab12Cd", "--", "status"],
      ["run_test_tool", "rlxd", rlxd, "-u", "AISQUARE_HOME", "RLX_HOME=/tmp/rlxapp-rlxd.Ab12Cd", "AISQUARE_HOME=", "--", "status"],
    ];
    expect(outcomes(calls)).toEqual(refusedAll(calls));
    expect(readdirSync(marks)).toEqual([]);
    // As a script's T() runs it: the private server first, then the words it was given.
    const viaT = run('tool=$1; T() { run_test_tool tmux "$tool" -u TMUX -u TMUX_PANE -- -L rlxapp-test-x -f /dev/null "$@"; }; T -L asq kill-server; echo went on', [tmux]);
    expect({ status: viaT.status, out: viaT.stdout, refused: viaT.stderr.includes("may not follow the private server's") }).toEqual({ status: 2, out: "", refused: true });
    const result = run(
      `TMUX=x run_test_tool tmux "$1" -u TMUX A=7 -- -L rlxapp-test-x ls
      run_test_tool tmux "$1" -u TMUX A=8 -- -S /tmp/rlxapp-tmux.Ab12Cd/tmux-501/asq -f /dev/null new-session -d -s x
      AISQUARE_HOME=y run_test_tool rlxd "$2" -u AISQUARE_HOME RLX_HOME=/tmp/rlxapp-rlxd.Ab12Cd -- status`,
      [tmux, rlxd],
    );
    expect({ status: result.status, out: result.stdout }).toEqual({
      status: 0,
      out: "tmux -L rlxapp-test-x ls [7] [unset]\ntmux -S /tmp/rlxapp-tmux.Ab12Cd/tmux-501/asq -f /dev/null new-session -d -s x [8] [unset]\nrlxd status [/tmp/rlxapp-rlxd.Ab12Cd] [unset]\n",
    });
  });

  it("ends only a check's private tmux server, by the -L name on its command line", async () => {
    // A private server's stand-in: /bin/sleep whose command line names rlxapp-test-vet.
    const server = spawn("/bin/bash", ["-c", 'exec -a "tmux -L rlxapp-test-vet new-session" /bin/sleep 600'], { stdio: "ignore" });
    started.push(server);
    const command = () => spawnSync("ps", ["-o", "command=", "-p", String(server.pid)], { encoding: "utf8" }).stdout;
    await until("the server's stand-in to name rlxapp-test-vet", () => command().includes("-L rlxapp-test-vet "));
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
    await until("the server's stand-in to end", () => server.exitCode !== null || server.signalCode !== null);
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
// (vetted again by start_check_app), on its private server's socket, with a stand-in rlx first on
// its PATH (the real rlx is on the test's own PATH after it) and SHELL empty. The fake app then
// ends the script (SIGTERM to its parent, as Ctrl-C would): what follows the launch is the
// script's own run's to check.
describe.skipIf(process.platform !== "darwin")("the test builds' scripts launch the binary they vetted", () => {
  let work;
  let marks;
  let check;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-launch-")));
    marks = join(work, "marks");
    const bin = join(work, "bin");
    for (const dir of [marks, bin, join(work, "tmp"), join(work, `tmux-${process.getuid?.()}`)]) mkdirSync(dir);
    // A private tmux server that is only a socket path and a pid, in its folder under TMUX_TMPDIR
    // (the test's): nothing else runs or answers.
    writeExecutable(
      join(bin, "tmux"),
      `#!/bin/sh\ncase "$*" in *socket_path*) echo "${work}/tmux-${process.getuid?.()}/rlxapp-test-fake" ;; *'#{pid}'*) echo 999999 ;; *list-panes*) echo "%1 1 0" ;; esac\nexit 0\n`,
    );
    for (const tool of ["open", "osascript", "npm", "screencapture"]) writeExecutable(join(bin, tool), `#!/bin/sh\necho "$*" >> "${marks}/${tool}"\nexit 1\n`);
    writeExecutable(join(bin, "lsappinfo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    onlyOwnProcesses(bin, work);
    // A run's work dir in the test's TMPDIR, so the test sees what is left there.
    workDirMktemp(bin);
    // What the app would run as rlx, and what it answers; and whether it would read a login shell.
    check = fakeApp(
      join(work, "rlxapp"),
      CHECK_ID,
      `{ echo "$RLXAPP_TMUX_SOCKET"; echo "shell=[\${SHELL-unset}]"; echo "rlx=$(command -v rlx)"; echo "answer=$(rlx --json config get fleet.host)"; } >> "${marks}/app"\nkill -TERM "$PPID"`,
    );
    // A real rlx on the test's PATH, after the fakes: the stand-in must come first.
    writeExecutable(join(bin, "rlx"), `#!/bin/sh\necho "$*" >> "${marks}/real-rlx"\necho '{"fleet.host": "tmux"}'\n`);
  });

  const STAND_IN = '{"error":"stand_in","detail":"a check runs no rlx"}';
  /** The app's lines: its socket, SHELL, its rlx (in the run's own temp folder, `run`) and its answer. */
  const appSaw = () => {
    const lines = (existsSync(join(marks, "app")) ? readFileSync(join(marks, "app"), "utf8") : "").split("\n");
    const run = /^rlx=(.*\/rlxapp-[a-z-]+\.[A-Za-z0-9]+)\/bin\/rlx$/.exec(lines[2] ?? "")?.[1];
    const named = run?.replace(/^.*\/(rlxapp-[a-z-]+)\.[A-Za-z0-9]+$/, "<$1>");
    return { socket: lines[0], shell: lines[1], rlx: run ? `rlx=${named}/bin/rlx` : lines[2], answer: lines[3], run };
  };
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  for (const script of ["mac-dashboard-idle.sh", "mac-fleet-idle.sh", "mac-terminal-check.sh"]) {
    it(`${script}: launches the check binary it was given, on the private server`, () => {
      const result = spawnSync("bash", [join(scripts, script), "--app", check], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp"), TMUX_TMPDIR: work },
      });
      expect(result.stderr).not.toContain(REFUSED);
      const name = script.replace(/^mac-/, "rlxapp-").replace(/\.sh$/, "");
      const { run, ...saw } = appSaw();
      expect(saw).toEqual({ socket: `${work}/tmux-${process.getuid?.()}/rlxapp-test-fake`, shell: "shell=[]", rlx: `rlx=<${name}>/bin/rlx`, answer: `answer=${STAND_IN}` });
      expect(existsSync(join(marks, "real-rlx"))).toBe(false);
      // The stand-in went with the run's temp folder.
      expect(run && existsSync(run)).toBe(false);
      // Ended by the fake app's SIGTERM, after its launch (exit 143, as the lib ends a run on
      // SIGTERM), and cleaned up after.
      expect({ status: result.status, signal: result.signal }).toEqual({ status: 143, signal: null });
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
    });
  }

  it("mac-terminal-check.sh: an exit right after it makes its work dir leaves none behind: the cleanup is trapped first", () => {
    // mktemp makes the dir read-only, so the script's first write into it fails and ends the run.
    workDirMktemp(join(work, "bin"), { then: 'chmod 555 "$d"\n' });
    const result = spawnSync("bash", [join(scripts, "mac-terminal-check.sh"), "--app", check], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp"), TMUX_TMPDIR: work },
    });
    expect({ status: result.status, denied: result.stderr.includes("notes.txt: Permission denied") }).toEqual({ status: 1, denied: true });
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
    expect(existsSync(join(marks, "app"))).toBe(false);
  });

  // mktemp makes the dir, prints it, and fails: set -e ends the run at the line that made it, once
  // the script has its path. Trapped only after it, the dir would stay. (mac-native-check.sh's
  // and measure-budgets.sh's: in their own tests.)
  const earlyExits = {
    "mac-dashboard-idle.sh": () => ["--app", check],
    "mac-fleet-idle.sh": () => ["--app", check],
    "mac-terminal-check.sh": () => ["--app", check],
    "mac-window-shot.sh": () => [fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID).app, join(work, "shot.png")],
  };
  for (const [script, args] of Object.entries(earlyExits)) {
    it(`${script}: an exit right at the mktemp that made its work dir leaves nothing behind, and no cleanup step fails`, () => {
      workDirMktemp(join(work, "bin"), { then: 'echo "$d"\nexit 1\n' });
      const result = spawnSync("bash", [join(scripts, script), ...args()], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp"), TMUX_TMPDIR: work },
      });
      expect({ status: result.status, refused: result.stderr.includes(REFUSED), steps: result.stderr.includes("a cleanup step ended") }).toEqual({ status: 1, refused: false, steps: false });
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
      expect([existsSync(join(marks, "app")), existsSync(join(marks, "open")), existsSync(join(work, "shot.png"))]).toEqual([false, false, false]);
    });
  }
});

// mac-terminal-check.sh, ended early by a stand-in tool that fails, first on PATH: its cleanup
// still runs whole. It stops the private rlxd and ends the private tmux servers, and removes the
// rlxd's home, the tmux folder and its work dir, whichever function the run ended in. The fake
// app plays the driver (each "ready" note at once), so the run gets through the tmux part
// (--no-measure) to the rlxd part (--rlxd, a stand-in rlxd). That part's homes must lie under
// /tmp (rlxapp-rlxd.*, rlxapp-tmux.*), so the real mktemp makes them there; the test checks each
// is gone, and removes any left by its path.
describe.skipIf(process.platform !== "darwin")("mac-terminal-check.sh's cleanup runs whole after an early exit", () => {
  let work;
  let marks;
  let check;
  let rlxd;
  const uid = process.getuid?.();

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-cleanup-")));
    marks = join(work, "marks");
    const bin = join(work, "bin");
    for (const dir of [marks, bin, join(work, "tmp"), join(work, "tools"), join(work, `tmux-${uid}`)]) mkdirSync(dir);
    // The private servers' tmux, its folder under TMUX_TMPDIR the test's: each call logged; $FAIL_TMUX=all fails every one, =fleet only the
    // start of the rlxd part's own server (-S); otherwise a server that is only a socket path and a pid.
    writeExecutable(
      join(bin, "tmux"),
      `#!/bin/sh\necho "$*" >> "${marks}/tmux"\n[ "$FAIL_TMUX" = all ] && exit 1\ncase "$FAIL_TMUX $*" in "fleet -S "*new-session*) exit 1 ;; esac\n` +
        `case "$*" in *socket_path*) echo "${work}/tmux-${process.getuid?.()}/rlxapp-test-fake" ;; *'#{pid}'*) echo 999999 ;; *list-panes*) echo "%1 1 0" ;; esac\nexit 0\n`,
    );
    // The rlxd stand-in: each call logged with its homes; $FAIL_RLXD=serve fails to serve, =gone
    // also removes itself first, so the cleanup's rlxd stop is refused.
    rlxd = join(work, "tools", "rlxd");
    writeExecutable(
      rlxd,
      `#!/bin/sh\necho "$* RLX_HOME=$RLX_HOME AISQUARE_HOME=\${AISQUARE_HOME-unset}" >> "${marks}/rlxd"\n` +
        `case "$1" in\n  serve) [ "$FAIL_RLXD" = gone ] && rm -f "$0"; [ -n "$FAIL_RLXD" ] && exit 1 ;;\n` +
        `  status) echo '{"data":{"pid":4242,"clients":{"tui":0}}}' ;;\n  call) echo '{"data":{"pty_id":"pty_1","ptys":[]}}' ;;\nesac\nexit 0\n`,
    );
    writeExecutable(join(bin, "osascript"), `#!/bin/sh\necho "$*" >> "${marks}/osascript"\ncase "$*" in *preflight*) echo '{"screenRecording":false}' ;; *) exit 1 ;; esac\n`);
    for (const tool of ["open", "npm", "screencapture"]) writeExecutable(join(bin, tool), `#!/bin/sh\necho "$*" >> "${marks}/${tool}"\nexit 1\n`);
    writeExecutable(join(bin, "lsappinfo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    onlyOwnProcesses(bin, work);
    workDirMktemp(bin, { made: join(marks, "made") });
    // The app: the driver's notes at once, then /bin/sleep under its own path, as ps names the app.
    check = fakeApp(
      join(work, "rlxapp"),
      CHECK_ID,
      `{ for s in views-0 views-1 views-10 views-10-unfocused shot-dark shot-dark-dom shot-light shot-light-dom; do echo "ready $s"; done; echo done; } >> "$RLXAPP_TERMINAL_DRIVE_OUT"\n` +
        `echo "$$" >> "${marks}/app"\nexec -a "$0" /bin/sleep 600`,
    );
  });

  const read = (name) => (existsSync(join(marks, name)) ? readFileSync(join(marks, name), "utf8").trim().split("\n") : []);
  afterEach(() => {
    for (const pid of read("app").map(Number)) if (alive(pid) && comm(pid) === check) process.kill(pid, "SIGKILL");
    for (const dir of read("made")) if (/^\/tmp\/rlxapp-(rlxd|tmux)\.[A-Za-z0-9]+$/.test(dir)) rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const run = (env) =>
    spawnSync("bash", [join(scripts, "mac-terminal-check.sh"), "--app", check, "--no-measure", "--rlxd", rlxd, "--shots", join(work, "shots")], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp"), TMUX_TMPDIR: work, FAIL_TMUX: "", FAIL_RLXD: "", ...env },
    });
  /** What the run left and what its cleanup did: the private server's name, the rlxd part's two homes. */
  const after = (result) => {
    const tmux = read("tmux");
    const server = /^-L (rlxapp-test-[0-9]+) -f \/dev\/null new-session /.exec(tmux[0] ?? "")?.[1];
    const [home, tmuxDir] = [read("made").find((d) => d.startsWith("/tmp/rlxapp-rlxd.")), read("made").find((d) => d.startsWith("/tmp/rlxapp-tmux."))];
    return { result, tmux, server, home, tmuxDir, rlxd: read("rlxd") };
  };
  const ended = (r) => r.tmux.includes(`-L ${r.server} -f /dev/null kill-server`);
  const fleetEnded = (r) => r.tmux.includes(`-S ${r.tmuxDir}/tmux-${uid}/asq -f /dev/null kill-server`);

  it("a tmux that fails at the first private-server call (inside run_test_tool): the server's end runs, the work dir goes, and no step fails", () => {
    const r = after(run({ FAIL_TMUX: "all" }));
    expect({ status: r.result.status, steps: r.result.stderr.includes("a cleanup step ended"), refused: r.result.stderr.includes(REFUSED) }).toEqual({ status: 1, steps: false, refused: false });
    expect(r.server).toMatch(/^rlxapp-test-/);
    expect(ended(r)).toBe(true);
    // Its run ended before the app and the rlxd part: none of them started, and no rlxd stop ran
    // (run_test_tool's own pattern for an rlxd home, read as the home, would have tried one).
    expect([read("app"), read("made"), r.rlxd]).toEqual([[], [], []]);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  });

  for (const [what, env, said] of [
    ["rlxd fails to serve on its temp home", { FAIL_RLXD: "serve" }, "rlxd serve on its temp home failed"],
    ["the rlxd part's own tmux server fails to start (inside run_test_tool)", { FAIL_TMUX: "fleet" }, ""],
  ]) {
    it(`${what}: rlxd is stopped on its home, both servers are ended, and the homes and the work dir go`, () => {
      const r = after(run(env));
      expect({ status: r.result.status, said: r.result.stderr.includes(said), steps: r.result.stderr.includes("a cleanup step ended") }).toEqual({ status: 1, said: true, steps: false });
      expect(r.home).toMatch(/^\/tmp\/rlxapp-rlxd\.[A-Za-z0-9]+$/);
      expect(r.tmuxDir).toMatch(/^\/tmp\/rlxapp-tmux\.[A-Za-z0-9]+$/);
      expect(r.rlxd[0]).toBe(`serve --detach RLX_HOME=${r.home} AISQUARE_HOME=unset`);
      expect(r.rlxd.at(-1)).toBe(`stop RLX_HOME=${r.home} AISQUARE_HOME=unset`);
      expect([ended(r), fleetEnded(r)]).toEqual([true, true]);
      expect([existsSync(r.home), existsSync(r.tmuxDir)]).toEqual([false, false]);
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
      // The app ran (the tmux part) and was ended.
      expect(read("app").map((pid) => alive(Number(pid)))).toEqual([false]);
    });
  }

  it("a cleanup step that is refused (its rlxd is gone) is reported, and the rest still run", () => {
    const r = after(run({ FAIL_RLXD: "gone" }));
    expect(existsSync(rlxd)).toBe(false);
    expect({ status: r.result.status, said: r.result.stderr.includes("rlxd serve on its temp home failed") }).toEqual({ status: 1, said: true });
    expect(r.result.stderr.match(/a cleanup step ended .*/g)).toEqual(["a cleanup step ended with status 2 (stop_rlxd); the rest of the cleanup still runs."]);
    // And why: the refusal's own words, which the stop's step doesn't drop.
    expect(r.result.stderr).toContain(`run_test_tool: ${rlxd} isn't a rlxd outside any app bundle.\n`);
    expect([ended(r), fleetEnded(r)]).toEqual([true, true]);
    expect([existsSync(r.home), existsSync(r.tmuxDir)]).toEqual([false, false]);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  });
});

// measure-budgets.sh, run up to its first launch on a fake check bundle: open (through
// open_check_app --t0) gets the bundle it vetted, a socket no server listens on, SHELL empty and a
// stand-in rlx first on PATH. The fake open then ends the script, as Ctrl-C would.
describe.skipIf(process.platform !== "darwin")("measure-budgets.sh launches the check bundle it vetted", () => {
  let work;
  let marks;
  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-check-budgets-")));
    marks = join(work, "marks");
    const bin = join(work, "bin");
    for (const dir of [marks, bin, join(work, "tmp")]) mkdirSync(dir);
    for (const tool of ["osascript", "tmux", "npm", "screencapture"]) writeExecutable(join(bin, tool), `#!/bin/sh\necho "$*" >> "${marks}/${tool}"\nexit 1\n`);
    writeExecutable(join(bin, "lsappinfo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    onlyOwnProcesses(bin, work);
    // The run's work dir in the test's TMPDIR, so the test sees what is left there.
    workDirMktemp(bin);
    writeExecutable(join(bin, "rlx"), `#!/bin/sh\necho "$*" >> "${marks}/real-rlx"\necho '{"fleet.host": "tmux"}'\n`);
    writeExecutable(
      join(bin, "open"),
      `#!/bin/sh
echo "$*" >> "${marks}/open"
while [ $# -gt 1 ]; do
  case "$1" in
    --env)
      case "$2" in
        SHELL=*) echo "shell=[\${2#SHELL=}]" >> "${marks}/env" ;;
        RLXAPP_TMUX_SOCKET=*) echo "socket=\${2#*=}" >> "${marks}/env" ;;
        PATH=*) p=\${2#PATH=}; echo "rlx=$(PATH=$p command -v rlx)" >> "${marks}/env"; echo "answer=$(PATH=$p rlx --json config get fleet.host)" >> "${marks}/env" ;;
      esac
      shift 2 ;;
    *) shift ;;
  esac
done
echo "bundle=$1" >> "${marks}/env"
kill -TERM "$PPID"
`,
    );
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it("opens it with a stand-in rlx first on its PATH, SHELL empty and a private socket, and nothing else", () => {
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    const result = spawnSync("bash", [join(scripts, "measure-budgets.sh"), "--app", check.app, "--runs", "1", "--idle-runs", "1"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp") },
    });
    expect(result.stderr).not.toContain(REFUSED);
    expect({ status: result.status, signal: result.signal }).toEqual({ status: 143, signal: null });
    const raw = readFileSync(join(marks, "env"), "utf8");
    // The run's own temp folder, where the stand-in is; gone once the script has ended.
    const run = /=(\/\S*\/rlxapp-budgets\.[A-Za-z0-9]+)\//.exec(raw)?.[1] ?? "";
    expect(run).not.toBe("");
    expect(raw.trim().split("\n").map((line) => line.replaceAll(run, "<run>"))).toEqual([
      "socket=<run>/rlxapp-test-no-server",
      "shell=[]",
      "rlx=<run>/bin/rlx",
      'answer={"error":"stand_in","detail":"a check runs no rlx"}',
      `bundle=${check.app}`,
    ]);
    expect(readFileSync(join(marks, "open"), "utf8")).toMatch(/^-n -F --env RLXAPP_STARTUP_PROBE=\S+ --env RLXAPP_TMUX_SOCKET=\S+ --env SHELL= --env PATH=\S+ /);
    expect(readdirSync(marks).sort()).toEqual(["env", "open"]);
    expect(existsSync(run)).toBe(false);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  });

  it("an exit right at the mktemp that made its work dir leaves nothing behind, and no cleanup step fails", () => {
    // mktemp makes the dir, prints it, and fails: set -e ends the run once the script has its path.
    workDirMktemp(join(work, "bin"), { then: 'echo "$d"\nexit 1\n' });
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    const result = spawnSync("bash", [join(scripts, "measure-budgets.sh"), "--app", check.app, "--runs", "1", "--idle-runs", "1"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp") },
    });
    expect({ status: result.status, refused: result.stderr.includes(REFUSED), steps: result.stderr.includes("a cleanup step ended") }).toEqual({ status: 1, refused: false, steps: false });
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
    expect(readdirSync(marks)).toEqual([]);
  });

  // In a tree of its own (a copy of the script and its lib), where an earlier build left rlx.app
  // and a DMG made after it: the DMG counts, and the report says when it, that rlx.app and the
  // check build were made, so one older than the check build shows.
  it("reports a DMG made after this tree's rlx.app with when it, that rlx.app and the check build were made", () => {
    const tree = join(work, "tree");
    cpSync(join(scripts, "measure-budgets.sh"), join(tree, "scripts", "measure-budgets.sh"));
    cpSync(join(scripts, "lib"), join(tree, "scripts", "lib"), { recursive: true });
    const bundles = join(tree, "src-tauri", "target", "release", "bundle");
    mkdirSync(join(bundles, "macos"), { recursive: true });
    mkdirSync(join(bundles, "dmg"));
    const at = (path, ...date) => utimesSync(path, new Date(...date), new Date(...date));
    at(fakeBundle(join(bundles, "macos"), "rlx", STOCK_ID, STOCK_ID).exe, 2026, 0, 2, 3, 4, 5);
    const dmg = join(bundles, "dmg", "rlx_0.1.0_aarch64.dmg");
    writeFileSync(dmg, "a dmg");
    at(dmg, 2026, 0, 2, 3, 10, 0);
    const check = fakeBundle(work, "rlx-check", CHECK_ID, CHECK_ID);
    at(check.exe, 2026, 0, 3, 4, 5, 6);
    const result = spawnSync("bash", [join(tree, "scripts", "measure-budgets.sh"), "--app", check.app, "--runs", "1", "--idle-runs", "1"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, TMPDIR: join(work, "tmp") },
    });
    expect(result.stderr).not.toContain(REFUSED);
    expect({ status: result.status, signal: result.signal }).toEqual({ status: 143, signal: null });
    expect(result.stdout).toContain(
      "  rlx_0.1.0_aarch64.dmg  0.00 MB (5 bytes)\n    made 2026-01-02 03:10:00; this tree's rlx.app 2026-01-02 03:04:05; the check build measured 2026-01-03 04:05:06\n",
    );
    expect(readdirSync(marks).sort()).toEqual(["env", "open"]);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  });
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
