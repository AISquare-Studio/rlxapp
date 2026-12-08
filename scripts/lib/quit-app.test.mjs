// scripts/lib/quit-app.sh ends the app by its pid and never another process, even one that has
// the app's pid by the time its SIGKILL would go. These run it on throwaway processes of this
// test's own: the "app" is a link to /bin/sleep or /bin/bash in a temp folder, so `ps` names it
// by that link, as it names rlxapp by its path. macOS only, as the scripts are.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const lib = resolve(__dirname, "quit-app.sh");

/** What `ps` says pid runs, or "" once it has ended. */
const runs = (pid) => spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

async function until(what, check, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * `fn <pid> <bin> <tenths>` from the lib, as the scripts call it; its exit status. Run without
 * blocking, so this process reaps its own children as they end, as launchd reaps the app.
 */
function call(fn, pid, bin, tenths) {
  const run = spawn("bash", ["-c", 'source "$1"; "$2" "$3" "$4" "$5"', fn, lib, fn, String(pid), bin, String(tenths)], { stdio: "ignore" });
  return new Promise((r) => run.once("exit", (code) => r(code)));
}

/** quit_app_pid: SIGTERM, then SIGKILL (measure-budgets.sh). */
const quit = (pid, bin, tenths) => call("quit_app_pid", pid, bin, tenths);
/** end_app_pid: SIGTERM only, its status the quit check's (mac-terminal-check.sh). */
const end = (pid, bin, tenths) => call("end_app_pid", pid, bin, tenths);

describe.skipIf(process.platform !== "darwin")("quit-app.sh: the app by its pid, and nothing else", () => {
  let work;
  let started;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlxapp-quit-")));
    mkdirSync(join(work, "MacOS"));
    started = [];
  });

  afterEach(() => {
    for (const child of started) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(work, { recursive: true, force: true });
  });

  /** The app's binary: a link to `target`, named as an app's executable is. */
  function app(target) {
    const bin = join(work, "MacOS", "rlxapp");
    symlinkSync(target, bin);
    return bin;
  }

  /** Starts `argv`, and waits until `ps` says it runs `shows`. */
  async function start(argv, shows) {
    const child = spawn(argv[0], argv.slice(1), { stdio: "ignore" });
    started.push(child);
    const ended = new Promise((r) => child.once("exit", (code, signal) => r(signal ?? code)));
    await until(`${argv[0]} to run ${shows}`, () => runs(child.pid) === shows);
    // Still running a moment after: no signal reached it.
    const running = async () => {
      await new Promise((r) => setTimeout(r, 300));
      return child.exitCode === null && child.signalCode === null;
    };
    return { pid: child.pid, ended, running };
  }

  it("never takes another app's process for the app: the owner's rlx.app, running next to the check build", async () => {
    // Both bundles' executables are named rlxapp; only the check build's path is the app's.
    mkdirSync(join(work, "rlx.app", "Contents", "MacOS"), { recursive: true });
    const owners = join(work, "rlx.app", "Contents", "MacOS", "rlxapp");
    symlinkSync("/bin/sleep", owners);
    const check = join(work, "rlx-check.app", "Contents", "MacOS", "rlxapp");
    const { pid, running } = await start([owners, "600"], owners);
    expect(await call("is_app", pid, check, 0)).toBe(1);
    expect(await end(pid, check, 5)).toBe(2);
    expect(await quit(pid, check, 5)).toBe(0);
    expect(await running()).toBe(true);
    expect(runs(pid)).toBe(owners);
  });

  it("an app that exits on SIGTERM is sent nothing more", async () => {
    const bin = app("/bin/sleep");
    const { pid, ended } = await start([bin, "600"], bin);
    expect(await quit(pid, bin, 50)).toBe(0);
    expect(await ended).toBe("SIGTERM");
  });

  it("an app that ignores SIGTERM is sent SIGKILL once the wait is over", async () => {
    const bin = app("/bin/sleep");
    // SIGTERM ignored, as it stays across exec: the app itself ignores it.
    const { pid, ended } = await start(["/bin/bash", "-c", 'trap "" TERM; exec "$0" 600', bin], bin);
    expect(await quit(pid, bin, 5)).toBe(0);
    expect(await ended).toBe("SIGKILL");
  });

  it("a pid that runs something else by the time of the SIGKILL is left alone", async () => {
    // The app answers SIGTERM by becoming another program in the same pid, /bin/sleep: as a pid
    // the app left, given to another process, would be.
    const bin = app("/bin/bash");
    const { pid, running } = await start([bin, "-c", 'trap "exec /bin/sleep 600" TERM; while :; do sleep 0.1; done'], bin);
    expect(await quit(pid, bin, 10)).toBe(0);
    expect(await running()).toBe(true);
    expect(runs(pid)).toBe("/bin/sleep");
  });

  it("a pid that isn't the app's is sent nothing at all", async () => {
    const bin = app("/bin/sleep");
    const { pid, running } = await start(["/bin/sleep", "600"], "/bin/sleep");
    expect(await quit(pid, bin, 5)).toBe(0);
    expect(await running()).toBe(true);
  });

  it("the quit check: an app that exits on SIGTERM passes (0); one that doesn't fails (1) and gets no SIGKILL", async () => {
    const bin = app("/bin/sleep");
    const exits = await start([bin, "600"], bin);
    expect(await end(exits.pid, bin, 50)).toBe(0);
    expect(await exits.ended).toBe("SIGTERM");
    const stays = await start(["/bin/bash", "-c", 'trap "" TERM; exec "$0" 600', bin], bin);
    expect(await end(stays.pid, bin, 5)).toBe(1);
    expect(await stays.running()).toBe(true);
  });

  it("the quit check sends nothing to a pid that no longer runs the app, and says so (2)", async () => {
    // The app left its pid before the check: here it becomes /bin/sleep in the same pid, as
    // another process given that pid would be.
    const bin = app("/bin/bash");
    const { pid, running } = await start([bin, "-c", "sleep 2; exec /bin/sleep 600"], bin);
    await until("the pid to run /bin/sleep", () => runs(pid) === "/bin/sleep");
    expect(await end(pid, bin, 5)).toBe(2);
    expect(await running()).toBe(true);
  });
});

describe("the scripts that end the app", () => {
  const scripts = resolve(__dirname, "..");
  const files = readdirSync(scripts).filter((f) => f.endsWith(".sh")).map((f) => join(scripts, f));

  it("send SIGKILL only through quit_app_pid", () => {
    const kills = files.filter((file) => /kill\s+-(9|KILL|SIGKILL)\b/.test(readFileSync(file, "utf8")));
    expect(files.length).toBeGreaterThan(0);
    expect(kills).toEqual([]);
  });

  it("signal the app's remembered pid only behind is_app (or through end_app_pid and quit_app_pid)", () => {
    // A line that sends a signal (any kill but `kill -0`) to $app_pid or $APP_PID.
    const signals = /\bkill\b(?!\s+-0\b)[^\n]*\$\{?(app_pid|APP_PID)\b/;
    const unguarded = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => [`${file}:${i + 1}`, line])
        .filter(([, line]) => signals.test(line) && !line.includes("is_app ")),
    );
    expect(unguarded).toEqual([]);
  });
});
