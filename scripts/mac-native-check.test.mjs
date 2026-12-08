// scripts/mac-native-check.sh must never replace or drive a running app. These run the script
// with fake lsappinfo/pgrep on PATH and a temporary install folder, so they never depend on
// what is really running and never touch /Applications. macOS only.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve(__dirname, "mac-native-check.sh");

describe.skipIf(process.platform !== "darwin")("mac-native-check.sh: a running app", () => {
  let work;
  let installDir;
  let marker;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-mac-check-"));
    const bin = join(work, "bin");
    mkdirSync(bin);
    // Fakes: the app of bundle id $FAKE_ID runs, from $FAKE_PATH. Anything that would build or
    // launch leaves a mark.
    writeFileSync(join(bin, "lsappinfo"), '#!/bin/sh\n[ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\'\nexit 0\n');
    writeFileSync(
      join(bin, "pgrep"),
      '#!/bin/sh\nif [ -n "$FAKE_PATH" ] && printf "%s\\n" "$FAKE_PATH" | grep -qE -- "$2"; then echo "4242 $FAKE_PATH"; exit 0; fi\nexit 1\n',
    );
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
  });

  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const rlx = { FAKE_ID: "studio.aisquare.rlx", FAKE_PATH: "/Applications/rlx.app/Contents/MacOS/rlxapp" };
  const check = { FAKE_ID: "studio.aisquare.rlx.check", FAKE_PATH: "/x/bundle/macos/rlx-check.app/Contents/MacOS/rlxapp" };
  const run = (args, running = {}) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}`, RLX_INSTALL_DIR: installDir, FAKE_ID: "", FAKE_PATH: "", ...running },
    });
  const launched = () => existsSync(join(work, "launched"));

  it("refuses --install while rlx runs, before touching the install folder", () => {
    for (const args of [["--install", "--no-build", "--dry-run"], ["--install", "--no-build"], ["--install"], ["--install", "--dry-run"]]) {
      for (const found of [rlx, { FAKE_ID: rlx.FAKE_ID }, { FAKE_PATH: rlx.FAKE_PATH }]) {
        const result = run(args, found);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("rlx is running");
        expect(result.stderr).toContain("never replaces");
        expect(existsSync(marker)).toBe(true);
        expect(launched()).toBe(false);
      }
    }
  });

  it("refuses while an rlx-check runs, before building or launching", () => {
    for (const args of [[], ["--no-build"], ["--dry-run"], ["--install"]]) {
      for (const found of [check, { FAKE_ID: check.FAKE_ID }, { FAKE_PATH: check.FAKE_PATH }]) {
        const result = run(args, found);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("rlx-check is running");
        expect(existsSync(marker)).toBe(true);
        expect(launched()).toBe(false);
      }
    }
  });

  it("refuses --app with --install, which installs this tree's build, not the bundle checked", () => {
    // A check bundle from elsewhere: its identity passes, so the refusal is --install's.
    const given = join(work, "elsewhere", "rlx-check.app");
    mkdirSync(join(given, "Contents", "MacOS"), { recursive: true });
    writeFileSync(
      join(given, "Contents", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>studio.aisquare.rlx.check</string><key>CFBundleExecutable</key><string>rlxapp</string></dict></plist>\n',
    );
    writeFileSync(join(given, "Contents", "MacOS", "rlxapp"), "#!/bin/sh\n# studio.aisquare.rlx.check\nexit 1\n");
    chmodSync(join(given, "Contents", "MacOS", "rlxapp"), 0o755);
    for (const args of [["--app", given, "--install"], ["--install", "--app", given, "--dry-run"]]) {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("--install installs this tree's build, not the bundle --app checks");
      expect(existsSync(marker)).toBe(true);
      expect(launched()).toBe(false);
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
// tmux, lsappinfo and pgrep first on PATH, and a temp HOME holding the owner's app data. The
// "app" writes its first paint to the startup probe, then becomes /bin/sleep under its own path,
// so ps and pgrep name it as they name the real one. Next to it runs a decoy of the owner's rlx,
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
    exec(
      join(app, "Contents", "MacOS", "rlxapp"),
      `#!/bin/bash\n# ${id}\necho "$$ ${id} $RLXAPP_TMUX_SOCKET|$SHELL|\${PATH%%:*}" >> "${marks}/app"\n` +
        `if [ -n "$CUT_SHORT" ]; then (sleep 0.5; kill -TERM "$SCRIPT_PID") </dev/null >/dev/null 2>&1 &\n` +
        `elif [ -n "$RLXAPP_STARTUP_PROBE" ]; then echo "first_paint epoch_ms=1 source=fake" >> "$RLXAPP_STARTUP_PROBE"; fi\nexec -a "$0" /bin/sleep 600\n`,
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
          const [socket, shell, path] = rest.split("|");
          return { pid: Number(pid), id, socket, shell, path };
        })
      : [];

  beforeEach(async () => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "rlx-native-run-")));
    root = join(work, "root");
    marks = join(work, "marks");
    home = join(work, "home");
    const bin = join(work, "bin");
    for (const dir of [join(root, "scripts"), marks, bin]) mkdirSync(dir, { recursive: true });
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
        `  *) exit 1 ;;\nesac\n`,
    );
    exec(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *socket_path*) echo "${work}/rlxapp-test-fake" ;; *'#{pid}'*) echo 999999 ;; esac\nexit 0\n`);
    exec(join(bin, "lsappinfo"), '#!/bin/sh\n[ -n "$FAKE_ID" ] && [ "$2" = "bundleID=$FAKE_ID" ] && echo \'ASN:0x0-0x1-"app":\'\nexit 0\n');
    // The app's own lookup (`pgrep -f "^<executable>"`) is the real pgrep; a running-app check
    // finds the decoy as $FAKE_PATH says.
    exec(
      join(bin, "pgrep"),
      '#!/bin/sh\ncase "$2" in "^"*) exec /usr/bin/pgrep "$@" ;; esac\n' +
        'if [ -n "$FAKE_PATH" ] && printf "%s\\n" "$FAKE_PATH" | grep -qE -- "$2"; then echo "4242 $FAKE_PATH"; exit 0; fi\nexit 1\n',
    );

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
        FAKE_ID: STOCK_ID,
        FAKE_PATH: decoy.spawnfile,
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
    expect(runs.map((r) => r.id)).toEqual([CHECK_ID]);
    const [app] = runs;
    expect(result.stdout).toContain(`launched ${built} (${CHECK_ID}), pid ${app.pid}\n`);
    expect(result.stdout).toContain("the page painted (first_paint epoch_ms=1 source=fake)");
    expect(result.stdout).toContain("PASS  real-data");
    expect(result.stdout).toContain("mac-native-check: PASS");
    // Launched once, by its path, on the private server's socket, with the stand-in rlx first
    // on its PATH and no login shell.
    expect(readFileSync(join(marks, "open"), "utf8")).toBe(`${built}\n`);
    expect(marked("open-other")).toBe(false);
    expect(app.socket).toBe(`${work}/rlxapp-test-fake`);
    expect(app.shell).toBe("");
    expect(app.path).toMatch(/rlxapp-native-check.*\/bin$/);
    // Ended; the owner's rlx untouched, and its data.
    expect(alive(app.pid)).toBe(false);
    expect(alive(decoy.pid)).toBe(true);
    expect(readFileSync(owners, "utf8")).toBe('{"version":1,"owner":true}');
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
