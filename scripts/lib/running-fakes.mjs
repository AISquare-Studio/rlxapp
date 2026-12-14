// A test helper for the tests that run a check script or the lib's running-check lookup
// (check_builds_running, scripts/lib/check-identity.sh): fakes of what it reads, first on PATH,
// so a test sees only its own processes. Never another session's real check build, nor another
// test file's fake one (vitest runs the files side by side). And the test's own stand-ins for a
// running app, which it ends itself, and a mktemp that puts a run's work dir in the test's own
// temp folder.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Writes into `bin`:
 *   - ps: its list of every process (`ps -axo …`) holds only those under `work`, the folder as
 *     the test names the paths it starts; any other ps call is the real one.
 *   - lsof: the lock's holder is the pid in $FAKE_LOCK_HOLDER, or none. A pid's working directory
 *     (-d cwd, which the refusal reads for one started by a relative path) is the real lsof's.
 */
export function onlyOwnProcesses(bin, work) {
  ownProcessList(bin, work);
  executable(join(bin, "lsof"), '#!/bin/sh\ncase " $* " in *" -d cwd "*) exec /usr/sbin/lsof "$@" ;; esac\nif [ -n "$FAKE_LOCK_HOLDER" ]; then echo "$FAKE_LOCK_HOLDER"; exit 0; fi\nexit 1\n');
}

/** The ps alone: for a test that reads a lock of its own with the real lsof. */
export function ownProcessList(bin, work) {
  executable(join(bin, "ps"), `#!/bin/sh\nif [ "$1" = -axo ]; then /bin/ps "$@" | grep -F " ${work}/"; exit 0; fi\nexec /bin/ps "$@"\n`);
}

/** ps's executable path for the pid: the path it was started by (argv[0]). */
export function comm(pid) {
  return spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}

/** Waits up to `ms` for `done()`; past that it fails, naming `what` it waited for. */
export async function until(what, done, ms = 5_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A process of the test's own, added to `started`: /bin/sleep under that path (argv[0]), as ps shows an app's executable; in `cwd`, if given. */
export async function sleeper(started, argv0, cwd) {
  const child = spawn("/bin/bash", ["-c", 'exec -a "$0" /bin/sleep 600', argv0], { stdio: "ignore", cwd });
  started.push(child);
  await until(`pid ${child.pid} to run as ${argv0}`, () => comm(child.pid) === argv0);
  return child;
}

/**
 * A process of the test's own, added to `started`, whose arguments name `text` and whose argv[0]
 * is `argv0`: perl, sleeping, as a shell or an agent whose command line names a path. ps shows
 * `argv0` as its executable; pgrep -f matches `text`.
 */
export async function naming(started, argv0, text) {
  const child = spawn("/bin/bash", ["-c", 'exec -a "$0" /usr/bin/perl -e "sleep 600" -- "$1"', argv0, text], { stdio: "ignore" });
  started.push(child);
  await until(`pid ${child.pid} to run as ${argv0}`, () => comm(child.pid) === argv0);
  return child;
}

/**
 * Writes a mktemp into `bin` that makes a run's work dir (mktemp -d -t <prefix>) in $TMPDIR, so
 * the test sees what is left there: macOS's own mktemp -t puts it in the user's temp folder,
 * whatever TMPDIR says. And a getconf that names $TMPDIR as that folder (DARWIN_USER_TEMP_DIR), as
 * the lib's remove_private_dir reads it; any other query is the real one's. The mktemp then runs
 * `then` (shell code, with the dir in $d), and prints the dir.
 * With `made` (a file), a /tmp template (mktemp -d /tmp/rlxapp-<name>.XXXXXX: the private homes
 * mac-terminal-check.sh's rlxd part needs under /tmp) goes to the real mktemp, and each dir it
 * makes is added to `made`, so the test can see it gone. Any other call fails.
 */
export function workDirMktemp(bin, { then = "", made = "" } = {}) {
  const inTmp = made ? `if [ "$1" = -d ] && [ $# = 2 ]; then case "$2" in /tmp/rlxapp-*.XXXXXX) d=$(/usr/bin/mktemp -d "$2") || exit 1; echo "$d" >> '${made}'; echo "$d"; exit 0 ;; esac; fi\n` : "";
  executable(join(bin, "mktemp"), `#!/bin/sh\n${inTmp}[ "$1 $2" = "-d -t" ] && [ $# = 3 ] || exit 1\nd=$(/usr/bin/mktemp -d "$TMPDIR/$3.XXXXXXXX") || exit 1\n${then}echo "$d"\n`);
  userTempDir(bin);
}

/**
 * Writes a getconf into `bin` whose user's temp folder (DARWIN_USER_TEMP_DIR) is `folder`, or
 * $TMPDIR as each call finds it; any other query is the real one's.
 */
export function userTempDir(bin, folder) {
  const said = folder === undefined ? '"$TMPDIR/"' : `'${folder}/'`;
  executable(join(bin, "getconf"), `#!/bin/sh\nif [ "$*" = DARWIN_USER_TEMP_DIR ]; then echo ${said}; exit 0; fi\nexec /usr/bin/getconf "$@"\n`);
}

/** Ends a process the test started, and waits until it is gone. */
export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((done) => child.once("exit", done));
  child.kill("SIGKILL");
  await gone;
}

/** Ends each process the test started. */
export async function stopAll(started) {
  for (const child of started) await stop(child);
}

function executable(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}
