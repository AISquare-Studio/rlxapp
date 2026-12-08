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
 * quit_app_pid <pid> <bin> <tenths>, as the scripts call it; its exit status. Run without
 * blocking, so this process reaps its own children as they end, as launchd reaps the app.
 */
function quit(pid, bin, tenths) {
  const run = spawn("bash", ["-c", 'source "$1"; quit_app_pid "$2" "$3" "$4"', "quit", lib, String(pid), bin, String(tenths)], { stdio: "ignore" });
  return new Promise((r) => run.once("exit", (code) => r(code)));
}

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
});

describe("the scripts that end the app", () => {
  it("send SIGKILL only through quit_app_pid", () => {
    const scripts = resolve(__dirname, "..");
    const files = readdirSync(scripts).filter((f) => f.endsWith(".sh")).map((f) => join(scripts, f));
    const kills = files.filter((file) => /kill\s+-(9|KILL|SIGKILL)\b/.test(readFileSync(file, "utf8")));
    expect(files.length).toBeGreaterThan(0);
    expect(kills).toEqual([]);
  });
});
