// scripts/mac-native-check.sh must never replace or drive a running app. These run the script
// with fake lsappinfo, pgrep, ps, lsof and mktemp on PATH and a temporary install folder, so they
// never depend on what is really running and never touch /Applications. macOS only.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { naming, onlyOwnProcesses, sleeper, stopAll, workDirMktemp } from "./lib/running-fakes.mjs";

const script = resolve(__dirname, "mac-native-check.sh");

describe.skipIf(process.platform !== "darwin")("mac-native-check.sh: a running app", () => {
  let work;
  let installDir;
  let marker;
  let started;
  let checkRuns;

  // rlx and a check build, by LaunchServices (lsappinfo); the running check build's executable.
  const rlx = { FAKE_ID: "studio.aisquare.rlx" };
  const check = { FAKE_ID: "studio.aisquare.rlx.check" };
  const checkPath = "/x/bundle/macos/rlx-check.app/Contents/MacOS/rlxapp";

  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), "rlx-mac-check-"));
    const bin = join(work, "bin");
    mkdirSync(bin);
    // Fakes: the app of bundle id $FAKE_ID runs as pid $FAKE_PID; pgrep finds nothing (no lookup
    // goes by a command line); ps lists only the test's own processes, and lsof finds the lock
    // held by $FAKE_LOCK_HOLDER. Anything that would build or launch leaves a mark.
    writeFileSync(
      join(bin, "lsappinfo"),
      '#!/bin/sh\ncase "$1" in\n  find) [ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\' ;;\n  info) [ -n "$FAKE_ID" ] && echo "    pid = $FAKE_PID" ;;\nesac\nexit 0\n',
    );
    writeFileSync(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    onlyOwnProcesses(bin, work);
    for (const tool of ["open", "npm", "osascript"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "$0" >> "${work}/launched"\nexit 1\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    chmodSync(join(bin, "lsappinfo"), 0o755);
    chmodSync(join(bin, "pgrep"), 0o755);
    installDir = join(work, "Applications");
    mkdirSync(join(installDir, "rlx.app"), { recursive: true });
    marker = join(installDir, "rlx.app", "owner-copy");
    writeFileSync(marker, "the owner's running app");
    // The running rlx-check the fakes name: /bin/sleep under its bundle's executable path.
    started = [];
    checkRuns = await sleeper(started, checkPath);
  });

  afterEach(async () => {
    await stopAll(started);
    rmSync(work, { recursive: true, force: true });
  });

  const run = (args, running = {}) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, RLX_INSTALL_DIR: installDir, FAKE_ID: "", FAKE_PID: "", FAKE_LOCK_HOLDER: "", ...running },
    });
  const launched = () => existsSync(join(work, "launched"));

  it("refuses --install while rlx runs, by LaunchServices or by its executable in an rlx.app, before touching the install folder", async () => {
    // rlx by its executable: /bin/sleep under an rlx.app's (ps lists it: the test's own).
    const owners = join(installDir, "rlx.app", "Contents", "MacOS", "rlxapp");
    const owner = await sleeper(started, owners);
    for (const args of [["--install"], ["--install", "--dry-run"]]) {
      for (const found of [rlx, {}]) {
        const result = run(args, found);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("rlx is running");
        expect(result.stderr).toContain(found === rlx ? 'ASN:0x0-0x1-"app":' : `${owner.pid} ${owners}`);
        expect(result.stderr).toContain("never replaces");
        expect(existsSync(marker)).toBe(true);
        expect(launched()).toBe(false);
      }
    }
  });

  it("installs past a process whose arguments only name rlx.app's binary (a shell, an agent's notes), under the real pgrep", async () => {
    // The real pgrep, which matches a whole command line, in place of the fake.
    rmSync(join(work, "bin", "pgrep"));
    const notes = await naming(started, join(work, "agent", "zsh"), "notes on /Applications/rlx.app/Contents/MacOS/rlxapp");
    const byCommandLine = spawnSync("/usr/bin/pgrep", ["-f", "/rlx\\.app/Contents/MacOS/"], { encoding: "utf8" }).stdout.split("\n");
    expect(byCommandLine).toContain(String(notes.pid));
    const result = run(["--install", "--dry-run"]);
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(result.stdout).toContain("dry run: no rlx-check is running, and no rlx");
    expect(existsSync(marker)).toBe(true);
    expect(launched()).toBe(false);
  });

  it("refuses while an rlx-check runs, before building or launching, and names it by pid and path", () => {
    const pid = String(checkRuns.pid);
    for (const args of [[], ["--no-build"], ["--dry-run"], ["--install"]]) {
      for (const found of [check, { FAKE_LOCK_HOLDER: pid }]) {
        const result = run(args, { ...found, FAKE_PID: pid });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("rlx-check is running");
        expect(result.stderr).toContain(`\n  pid ${pid}: ${checkPath}\n`);
        expect(existsSync(marker)).toBe(true);
        expect(launched()).toBe(false);
      }
    }
  });

  it("refuses --install with --app or --no-build, before anything else: it installs only this run's build of the tree it checked", () => {
    for (const args of [["--app", work, "--install"], ["--install", "--app", work, "--dry-run"], ["--no-build", "--install"], ["--install", "--no-build", "--dry-run"]]) {
      for (const found of [{}, rlx]) {
        const result = run(args, found);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("--install builds and checks this tree before it installs, so it takes neither --app nor --no-build");
        expect(existsSync(marker)).toBe(true);
        expect(launched()).toBe(false);
      }
    }
  });

  it("checks next to a running rlx, as rlx-check, without --install", () => {
    const result = run(["--dry-run"], rlx);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no rlx-check is running");
    expect(result.stdout).toContain("would build rlx-check.app (studio.aisquare.rlx.check)");
    expect(result.stdout).toContain("--config src-tauri/tauri.check.conf.json");
    expect(launched()).toBe(false);
  });

  it("goes on while a process's arguments only name a check build's binary (a shell, an agent's notes), under the real pgrep", async () => {
    // The real pgrep, which matches a whole command line, in place of the fake.
    rmSync(join(work, "bin", "pgrep"));
    const notes = await naming(started, join(work, "agent", "zsh"), "notes on /x/rlx-check.app/Contents/MacOS/rlxapp");
    const byCommandLine = spawnSync("/usr/bin/pgrep", ["-f", "/rlx-check\\.app/Contents/MacOS/"], { encoding: "utf8" }).stdout.split("\n");
    expect(byCommandLine).toContain(String(notes.pid));
    const result = run(["--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("dry run: no rlx-check is running");
    expect(launched()).toBe(false);
  });

  it("plans the install in a dry run when nothing runs, and changes nothing", () => {
    const result = run(["--install", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no rlx-check is running, and no rlx");
    expect(result.stdout).toContain(`replace ${installDir}/rlx.app with the build, without launching it`);
    expect(existsSync(marker)).toBe(true);
    expect(launched()).toBe(false);
  });
});

// The whole run on fakes, from the build to the data check: a copy of the script and its lib in a
// temp folder (its ROOT, where the fake npm "builds"), fake open (LaunchServices), osascript,
// tmux, lsappinfo, pgrep, ps, lsof and mktemp first on PATH, and a temp HOME holding the owner's
// app data. The "app" writes its first paint to the startup probe, then becomes /bin/sleep under
// its own path, so ps names it as it names the real one. Next to it runs a decoy of the owner's rlx,
// from an rlx.app: the run must never find or signal it. A build of rlx itself sits in the bundle
// folder, as it does after any build of rlx: the run must never launch it. The UI checks are
// skipped (they need System Events); every other step runs.
describe.skipIf(process.platform !== "darwin")("mac-native-check.sh: the run, on fakes", () => {
  const UI = ["window", "second-launch", "menu", "no-tray", "no-login-item", "close", "reopen", "quit"].flatMap((c) => ["--skip", c]);
  const STOCK_ID = "studio.aisquare.rlx";
  const CHECK_ID = "studio.aisquare.rlx.check";
  let work;
  let root;
  let marks;
  let home;
  let built;
  let decoy;
  let owners;

  const exec = (path, text) => {
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  /** A bundle of that identifier, whose executable is the fake app described above. */
  const bundle = (app, id) => {
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    writeFileSync(
      join(app, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>rlxapp</string></dict></plist>\n`,
    );
    // With a dashboards file in its own data dir under $HOME (the sigterm check's), it keeps what
    // it read, and a SIGTERM writes that back before it exits, as the app's quit does; unless
    // FAKE_LOSES_IT, as an app that a SIGTERM ends at once. With FAKE_WRITES_OWNERS, it changes
    // the owner's dashboards file, where $HOME has one. With FAKE_LATE, the sigterm check's run
    // stays a shell for a while first, as an exec that comes late under load does: 1 s ("late"),
    // or it ends there ("ends").
    exec(
      join(app, "Contents", "MacOS", "rlxapp"),
      `#!/bin/bash\n# ${id}\necho "$$ ${id} $RLXAPP_TMUX_SOCKET|$SHELL|\${PATH%%:*}|$HOME" >> "${marks}/app"\n` +
        `case "$FAKE_LATE:$HOME" in late:*/sigterm-home) sleep 1 ;; ends:*/sigterm-home) exit 3 ;; esac\n` +
        `owners="$HOME/Library/Application Support/${STOCK_ID}/dashboards.json"\n` +
        `if [ -n "$FAKE_WRITES_OWNERS" ] && [ -f "$owners" ]; then echo changed >> "$owners"; fi\n` +
        `if [ -n "$CUT_SHORT" ]; then (sleep 0.5; kill -TERM "$SCRIPT_PID") </dev/null >/dev/null 2>&1 &\n` +
        `elif [ -n "$RLXAPP_STARTUP_PROBE" ]; then echo "first_paint epoch_ms=1 source=fake" >> "$RLXAPP_STARTUP_PROBE"; fi\n` +
        `store="$HOME/Library/Application Support/${id}/dashboards.json"\n` +
        `if [ -f "$store" ] && [ -z "$FAKE_LOSES_IT" ]; then\n` +
        `  exec -a "$0" /bin/bash -c 'kept=$(cat "$1"); trap '"'"'printf "%s\\n" "$kept" >"$1"; kill $!; exit 0'"'"' TERM; /bin/sleep 600 & wait' "$0" "$store"\n` +
        `fi\nexec -a "$0" /bin/sleep 600\n`,
    );
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const appRuns = () =>
    existsSync(join(marks, "app"))
      ? readFileSync(join(marks, "app"), "utf8").trim().split("\n").map((line) => {
          const [pid, id, rest] = line.split(" ");
          const [socket, shell, path, appHome] = rest.split("|");
          return { pid: Number(pid), id, socket, shell, path, home: appHome };
        })
      : [];

  beforeEach(async () => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-native-run-")));
    root = join(work, "root");
    marks = join(work, "marks");
    home = join(work, "home");
    const bin = join(work, "bin");
    for (const dir of [join(root, "scripts"), marks, bin, join(work, "tmp")]) mkdirSync(dir, { recursive: true });
    cpSync(script, join(root, "scripts", "mac-native-check.sh"));
    cpSync(resolve(__dirname, "lib"), join(root, "scripts", "lib"), { recursive: true });
    built = join(root, "src-tauri", "target", "release", "bundle", "macos", "rlx-check.app");
    bundle(join(work, "check.app"), CHECK_ID);
    bundle(join(work, "stock.app"), STOCK_ID);
    // A build of rlx itself next to where the check build goes, as on any machine that has built
    // rlx: its executable leaves a mark with rlx's identifier if anything runs it.
    bundle(join(built, "..", "rlx.app"), STOCK_ID);
    owners = join(home, "Library", "Application Support", STOCK_ID, "dashboards.json");
    mkdirSync(join(owners, ".."), { recursive: true });
    writeFileSync(owners, '{"version":1,"owner":true}');

    // npm "builds" the bundle $NPM_BUILDS names (check or stock) where the real build puts it.
    exec(join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${marks}/npm"\nmkdir -p "$(dirname "${built}")"\ncp -R "${work}/$NPM_BUILDS.app" "${built}"\n`);
    // LaunchServices: start the bundle's executable with the --env variables, unless it runs. It
    // opens only the check build, with only -n, -F and --env: any other word (another app or file,
    // -a, -b, …) is marked, and nothing is opened.
    exec(
      join(bin, "open"),
      `#!/bin/bash\nenvs=(); app=""\nwhile [ $# -gt 0 ]; do case "$1" in --env) envs+=("$2"); shift ;; -n | -F) ;; "${built}") app=$1 ;; *) echo "$1" >> "${marks}/open-other"; exit 1 ;; esac; shift; done\n` +
        `echo "$app" >> "${marks}/open"\nexe="$app/Contents/MacOS/rlxapp"\n/usr/bin/pgrep -f "^$exe" >/dev/null && exit 0\n` +
        `env "\${envs[@]}" SCRIPT_PID=$PPID "$exe" </dev/null >/dev/null 2>&1 &\nexit 0\n`,
    );
    exec(
      join(bin, "osascript"),
      `#!/bin/sh\necho "$*" >> "${marks}/osascript"\ncase " $* " in\n` +
        `  *" preflight "*) echo '{"screenRecording":false,"accessibility":false,"responsiblePid":1}' ;;\n` +
        `  *" windows "*) echo '[{"id":7,"layer":0,"name":null,"x":0,"y":0,"width":960,"height":640,"onScreen":true}]' ;;\n` +
        // check_app_do's hide: NSRunningApplication, no permission needed.
        `  *NSRunningApplication*) exit 0 ;;\n` +
        `  *) exit 1 ;;\nesac\n`,
    );
    // A private tmux server that is only a socket path and a pid, in its folder under TMUX_TMPDIR (the test's).
    mkdirSync(join(work, `tmux-${process.getuid?.()}`));
    exec(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *socket_path*) echo "${work}/tmux-${process.getuid?.()}/rlxapp-test-fake" ;; *'#{pid}'*) echo 999999 ;; esac\nexit 0\n`);
    // ps lists only the test's own processes, and no lock is held: no other check build runs.
    onlyOwnProcesses(bin, work);
    exec(join(bin, "lsappinfo"), '#!/bin/sh\n[ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\'\nexit 0\n');
    // pgrep finds nothing: no lookup goes by a command line. rlx itself is found by LaunchServices
    // ($FAKE_ID) or by its executable (ps: the decoy below).
    exec(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    // The run's work dir in the test's TMPDIR, so the test sees what is left there.
    workDirMktemp(bin);

    // The owner's rlx, running.
    const decoyApp = join(work, "Applications", "rlx.app");
    mkdirSync(join(decoyApp, "Contents", "MacOS"), { recursive: true });
    exec(join(decoyApp, "Contents", "MacOS", "rlxapp"), '#!/bin/bash\nexec -a "$0" /bin/sleep 600\n');
    decoy = spawn(join(decoyApp, "Contents", "MacOS", "rlxapp"), [], { stdio: "ignore" });
    const decoyExe = join(decoyApp, "Contents", "MacOS", "rlxapp");
    for (let i = 0; i < 100 && spawnSync("ps", ["-o", "comm=", "-p", String(decoy.pid)], { encoding: "utf8" }).stdout.trim() !== decoyExe; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  afterEach(() => {
    decoy.kill("SIGKILL");
    for (const { pid } of appRuns()) {
      const exe = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      if (exe.startsWith(work)) process.kill(pid, "SIGKILL");
    }
    rmSync(work, { recursive: true, force: true });
  });

  const run = (args, extra = {}) =>
    spawnSync("bash", [join(root, "scripts", "mac-native-check.sh"), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(work, "bin")}:${process.env.PATH}`,
        HOME: home,
        RLX_INSTALL_DIR: join(work, "Applications"),
        TMPDIR: join(work, "tmp"),
        TMUX_TMPDIR: work,
        FAKE_ID: STOCK_ID,
        ...extra,
      },
    });
  const marked = (tool) => existsSync(join(marks, tool));

  it("checks what it built: a build that comes out as rlx itself is refused before the launch", () => {
    const result = run(UI, { NPM_BUILDS: "stock" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("never rlx itself (studio.aisquare.rlx)");
    expect([marked("npm"), marked("open"), marked("app")]).toEqual([true, false, false]);
    expect(alive(decoy.pid)).toBe(true);
  });

  it("refuses rlx itself at the build path with --no-build, before anything else", () => {
    cpSync(join(work, "stock.app"), built, { recursive: true });
    const result = run(["--no-build", ...UI]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("never rlx itself (studio.aisquare.rlx)");
    expect([marked("npm"), marked("osascript"), marked("open"), marked("app")]).toEqual([false, false, false, false]);
  });

  it("launches what it built, finds and ends only that app, next to a running rlx, and leaves the owner's data", () => {
    const result = run(UI, { NPM_BUILDS: "check" });
    // The output with the status, so a failing run shows why.
    expect({ status: result.status, output: result.status === 0 ? "" : result.stdout + result.stderr }).toEqual({ status: 0, output: "" });
    expect(result.stderr).not.toContain("never rlx itself");
    const runs = appRuns();
    // The checks' launch, then the sigterm check's.
    expect(runs.map((r) => r.id)).toEqual([CHECK_ID, CHECK_ID]);
    const [app, ended] = runs;
    expect(result.stdout).toContain(`launched ${built} (${CHECK_ID}), pid ${app.pid}\n`);
    expect(result.stdout).toContain("the page painted (first_paint epoch_ms=1 source=fake)");
    expect(result.stdout).toContain("PASS  sigterm: removed while hidden, put back with Main when SIGTERM ended the app");
    expect(result.stdout).toContain("PASS  real-data");
    expect(result.stdout).toContain("mac-native-check: PASS");
    // Launched once through LaunchServices, by its path, on the private server's socket, with the
    // stand-in rlx first on its PATH and no login shell; the sigterm check's run is the same
    // binary, the same way, on a temp HOME of the run's own.
    expect(readFileSync(join(marks, "open"), "utf8")).toBe(`${built}\n`);
    expect(marked("open-other")).toBe(false);
    for (const each of runs) {
      expect(each.socket).toBe(`${work}/tmux-${process.getuid?.()}/rlxapp-test-fake`);
      expect(each.shell).toBe("");
      expect(each.path).toMatch(/rlxapp-native-check.*\/bin$/);
    }
    expect(app.home).toBe(home);
    expect(ended.home).toMatch(/rlxapp-native-check.*\/sigterm-home$/);
    // Ended; the owner's rlx untouched, and its data.
    for (const each of runs) expect(alive(each.pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readFileSync(owners, "utf8")).toBe('{"version":1,"owner":true}');
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
    // The sigterm check waits 5 s while the app is hidden.
  }, 30_000);

  it("fails sigterm when a SIGTERM ends the app without putting back the file removed while it was hidden", () => {
    const result = run(UI, { NPM_BUILDS: "check", FAKE_LOSES_IT: "1" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL  sigterm: SIGTERM ended the app without putting back the file removed while it was hidden");
    expect(result.stdout).toContain("PASS  real-data");
    expect(result.stdout).toContain("mac-native-check: FAIL (1)");
    for (const { pid } of appRuns()) expect(alive(pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  }, 30_000);

  it("waits for the sigterm check's app to run before its paint wait, however late env execs it", () => {
    const result = run(UI, { NPM_BUILDS: "check", FAKE_LATE: "late" });
    expect({ status: result.status, output: result.status === 0 ? "" : result.stdout + result.stderr }).toEqual({ status: 0, output: "" });
    expect(result.stdout).toContain("PASS  sigterm: removed while hidden, put back with Main when SIGTERM ended the app");
    expect(appRuns().map((r) => r.id)).toEqual([CHECK_ID, CHECK_ID]);
    for (const { pid } of appRuns()) expect(alive(pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  }, 30_000);

  it("fails sigterm, naming the pid, when the sigterm check's start ends before it runs the app", () => {
    const result = run(UI, { NPM_BUILDS: "check", FAKE_LATE: "ends" });
    const [, ended] = appRuns();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`FAIL  sigterm: pid ${ended.pid} ended before it ran the app (log: `);
    expect(result.stdout).toContain("PASS  real-data");
    expect(result.stdout).toContain("mac-native-check: FAIL (1)");
    for (const { pid } of appRuns()) expect(alive(pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  }, 30_000);

  it("doesn't count a change to the owner's data while rlx itself runs, found by its executable in an rlx.app", () => {
    // Not registered with LaunchServices ($FAKE_ID empty): only the decoy's executable, /bin/sleep
    // under its rlx.app's path, says rlx runs.
    const result = run(UI, { NPM_BUILDS: "check", FAKE_ID: "", FAKE_WRITES_OWNERS: "1" });
    expect({ status: result.status, output: result.status === 0 ? "" : result.stdout + result.stderr }).toEqual({ status: 0, output: "" });
    expect(result.stdout).toContain(`info  real-data: ${STOCK_ID}'s app data changed while rlx itself ran, so not counted: `);
    expect(result.stdout).toContain("mac-native-check: PASS");
    expect(alive(decoy.pid)).toBe(true);
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  }, 30_000);

  it("fails real-data when the owner's data changes while only a process whose arguments name rlx.app's binary runs, under the real pgrep", async () => {
    // No rlx: neither registered with LaunchServices nor running from an rlx.app (the decoy ended).
    // Only a process whose arguments name its binary, as a shell or an agent's notes would.
    decoy.kill("SIGKILL");
    for (let i = 0; i < 100 && alive(decoy.pid); i++) await new Promise((r) => setTimeout(r, 20));
    rmSync(join(work, "bin", "pgrep"));
    const started = [];
    try {
      const notes = await naming(started, join(work, "agent", "zsh"), "notes on /Applications/rlx.app/Contents/MacOS/rlxapp");
      const byCommandLine = spawnSync("/usr/bin/pgrep", ["-f", "/rlx\\.app/Contents/MacOS/"], { encoding: "utf8" }).stdout.split("\n");
      expect(byCommandLine).toContain(String(notes.pid));
      const result = run(UI, { NPM_BUILDS: "check", FAKE_ID: "", FAKE_WRITES_OWNERS: "1" });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`FAIL  real-data: ${STOCK_ID}'s app data changed: `);
      expect(result.stdout).not.toContain("not counted");
      expect(result.stdout).toContain("mac-native-check: FAIL (1)");
      expect(alive(notes.pid)).toBe(true);
      expect(readdirSync(join(work, "tmp"))).toEqual([]);
    } finally {
      await stopAll(started);
    }
  }, 30_000);

  it("an exit right at the mktemp that made its work dir leaves nothing behind, and no cleanup step fails", () => {
    // mktemp makes the dir, prints it, and fails: set -e ends the run once the script has its path.
    workDirMktemp(join(work, "bin"), { then: 'echo "$d"\nexit 1\n' });
    const result = run(UI, { NPM_BUILDS: "check" });
    expect({ status: result.status, refused: result.stderr.includes("never rlx itself"), steps: result.stderr.includes("a cleanup step ended") }).toEqual({ status: 1, refused: false, steps: false });
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
    expect([marked("npm"), marked("open"), marked("app")]).toEqual([true, false, false]);
    expect(alive(decoy.pid)).toBe(true);
  });

  it("cut short while the app runs (SIGTERM, as Ctrl-C), ends that app through the lib, and nothing else", async () => {
    // The app ends the script before its first paint, while the script waits for it.
    const result = run(UI, { NPM_BUILDS: "check", CUT_SHORT: "1" });
    expect({ status: result.status, refused: result.stderr.includes("never rlx itself") }).toEqual({ status: 143, refused: false });
    const runs = appRuns();
    expect(runs.map((r) => r.id)).toEqual([CHECK_ID]);
    expect(marked("open-other")).toBe(false);
    for (let i = 0; i < 100 && alive(runs[0].pid); i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive(runs[0].pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readFileSync(owners, "utf8")).toBe('{"version":1,"owner":true}');
    expect(readdirSync(join(work, "tmp"))).toEqual([]);
  });
});

// with_timeout, as the lib has it (scripts/lib/check-identity.sh), under macOS's own bash (3.2,
// with no $BASHPID): a stuck command is stopped at its limit however it is called. The script
// calls it directly, inside $( ) (system_events), and with & (the menu click a prompt may block).
describe.skipIf(process.platform !== "darwin")("check-identity.sh: with_timeout", () => {
  const withTimeout = readFileSync(resolve(__dirname, "lib", "check-identity.sh"), "utf8").match(/^with_timeout\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];

  /** Runs `body` after with_timeout's definition; its exit status and how long it took. */
  function time(body) {
    const start = Date.now();
    const result = spawnSync("/bin/bash", ["-c", `${withTimeout}\n${body}`], { encoding: "utf8" });
    return { status: result.status, seconds: (Date.now() - start) / 1000, stdout: result.stdout };
  }

  it("is found in the lib", () => {
    expect(withTimeout).toContain("with_timeout() {");
  });

  for (const [form, body] of [
    ["directly", "with_timeout 2 sleep 6"],
    ["inside $( )", "x=$(with_timeout 2 sleep 6)"],
    ["with &", "with_timeout 2 sleep 6 & wait $!"],
  ]) {
    it(`stops a stuck command at its 2 s limit, in 2 s, called ${form}`, () => {
      const { seconds } = time(body);
      expect(seconds).toBeGreaterThanOrEqual(1.9);
      expect(seconds).toBeLessThan(3.5);
    });
  }

  for (const [form, body] of [
    ["directly", "with_timeout 3 sh -c 'echo said; exit 7'"],
    ["inside $( )", "x=$(with_timeout 3 sh -c 'echo said; exit 7'); status=$?; echo \"$x\"; exit $status"],
  ]) {
    it(`returns as a command that ends in time does, with its status and output, called ${form}`, () => {
      const { status, seconds, stdout } = time(body);
      expect([status, stdout.trim()]).toEqual([7, "said"]);
      // Not held to the limit by the watchdog's sleep.
      expect(seconds).toBeLessThan(2);
    });
  }

  it("lets the caller go on under set -e when the command ends at once (already reaped), as the script runs", () => {
    // Five times over: a command this quick is often reaped before with_timeout looks at it.
    const { status, stdout } = time("set -euo pipefail; for _ in 1 2 3 4 5; do with_timeout 3 true; done; echo ok");
    expect([status, stdout.trim()]).toEqual([0, "ok"]);
  });
});
