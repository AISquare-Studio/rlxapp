// scripts/mac-fleet-idle.sh's own reading of a run: its functions, as the script has them, on
// made-up samples, and what it refuses before it starts. No app is launched: the one run of the
// script below stops at its options, or at a test build that isn't there. macOS only, as the
// script is.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onlyOwnProcesses } from "./lib/running-fakes.mjs";

const script = resolve(__dirname, "mac-fleet-idle.sh");
const source = readFileSync(script, "utf8");

/** The definition of each function named, as the script has it, as its text. */
function defined(...names) {
  return names
    .map((name) => {
      const text = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m"))?.[0];
      if (!text) throw new Error(`no ${name}() in the script`);
      return text;
    })
    .join("");
}

/** Runs `body` under bash after those definitions; its output. */
function run(names, body) {
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n${defined(...names)}\n${body}`], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return result.stdout;
}

describe.skipIf(process.platform !== "darwin")("mac-fleet-idle.sh reads a run", () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-fleet-idle-"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const mark = (at, what, presence) => ({ at, what, presence });
  // Four states' samples, as idle_sample writes them: state, start and end (ms), then the cells.
  const CELLS = ["1.0", "0.5", "0.1", "0.1", "0.1", "0.2", "2.0", "4.0", "300", "not traced", "2"];
  const writeSamples = (states) => {
    const samples = join(work, "samples.txt");
    writeFileSync(samples, states.map((state, k) => `${state}\t${(k + 1) * 2000}\t${(k + 1) * 2000 + 1000}\t${CELLS.join("\t")}\n`).join(""));
    return samples;
  };
  // A steady run: the page saw what each state is meant to be all through it.
  const STEADY = [
    mark(1500, "placed terminal", "focused (terminal)"),
    mark(2500, 'fleet_read {"ifActive":true}', "focused (terminal)"),
    mark(3500, "placed frame", "focused (frame)"),
    mark(4500, 'fleet_read {"ifActive":true}', "focused (frame)"),
    mark(5500, "visibility hidden", "hidden"),
    mark(7500, "visibility visible", "background (terminal)"),
  ];
  const ALL = ["focused", "focus-out", "hidden", "background"];

  it("reads what the page saw through each state, and what a state the window is key in must see alone", () => {
    const samples = writeSamples(ALL);
    const saw = (log, view) => run(["page_saw"], `page_saw ${JSON.stringify(JSON.stringify(log))} ${JSON.stringify(samples)} ${view}`);
    expect(saw(STEADY, "terminal")).toBe("focused\tfocused (terminal)\tfocused (terminal)\nfocus-out\tfocused (frame)\tfocused (frame)\nhidden\thidden\t\nbackground\tbackground (terminal)\t\n");
    // Focus taken part way through the focused state.
    expect(saw([...STEADY.slice(0, 2), mark(2800, "blur", "background (terminal)"), ...STEADY.slice(2)], "terminal")).toMatch(/^focused\tfocused \(terminal\), background \(terminal\)\tfocused \(terminal\)\n/);
    // No view open: the focused state must see focus alone, with nothing holding it.
    const none = writeSamples(["focused", "hidden", "background"]);
    const plain = [mark(1500, "ready", "focused"), mark(3500, "visibility hidden", "hidden"), mark(5500, "visibility visible", "background")];
    expect(run(["page_saw"], `page_saw ${JSON.stringify(JSON.stringify(plain))} ${JSON.stringify(none)} none`)).toBe("focused\tfocused\tfocused\nhidden\thidden\t\nbackground\tbackground\t\n");
  });

  it("names a state the window is key in FAILED in the report's table when the page saw anything else through it", () => {
    const samples = writeSamples(ALL);
    writeFileSync(join(work, "gpu-above.tsv"), "");
    const rows = (log) => {
      const saw = join(work, "saw.tsv");
      writeFileSync(saw, run(["page_saw"], `page_saw ${JSON.stringify(JSON.stringify(log))} ${JSON.stringify(samples)} terminal`));
      const vars = { view: "terminal", idle: "10", log: JSON.stringify(log), counts: JSON.stringify({ frames: [], draws: [], mutations: [] }), work, IDLE_GPU_LEVEL: "", saw, ab: "0", ab_focus: "0", gpu_trace: "0" };
      const set = Object.entries(vars).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join("; ");
      const out = run(["report"], `${set}\nreport`);
      // No --ab-focus, so no focus rounds to report on.
      expect(out).not.toContain("Through the focus rounds");
      return out.split("\n").filter((line) => /^\| (focused|focus out|hidden|background)\b/.test(line));
    };
    const steady = rows(STEADY);
    expect(steady.map((line) => line.split(" | ").slice(0, 3).join(" | "))).toEqual([
      "| focused | focused (terminal) | 1.0",
      "| focus out (F12) | focused (frame) | 1.0",
      "| hidden | hidden | 1.0",
      "| background | background (terminal) | 1.0",
    ]);
    // The window lost key in the focused state: that row fails, and only that one.
    const lost = rows([...STEADY.slice(0, 2), mark(2800, "blur", "background (terminal)"), ...STEADY.slice(2)]);
    expect(lost[0]).toMatch(/^\| focused \(FAILED: not "focused \(terminal\)" all through\) \| focused \(terminal\), background \(terminal\) \| 1\.0 \|/);
    expect(lost.slice(1)).toEqual(steady.slice(1));
    // The window wasn't key at all (launched behind another app), and focus out never had it.
    const behind = rows(STEADY.map((e) => (e.presence.startsWith("focused") ? { ...e, presence: e.presence.replace("focused", "background") } : e)));
    expect(behind[0]).toMatch(/^\| focused \(FAILED: not "focused \(terminal\)" all through\) \| background \(terminal\) \|/);
    expect(behind[1]).toMatch(/^\| focus out \(F12\) \(FAILED: not "focused \(frame\)" all through\) \| background \(frame\) \|/);
    // Focus out with the terminal still holding focus is not focus out.
    const held = rows(STEADY.map((e) => (e.presence === "focused (frame)" ? { ...e, presence: "focused (terminal)" } : e)));
    expect(held[1]).toMatch(/^\| focus out \(F12\) \(FAILED: not "focused \(frame\)" all through\) \| focused \(terminal\) \|/);
  });

  it("fails the run, once the report is written, when a state the window is key in saw anything else", () => {
    const tail = source.slice(source.lastIndexOf("\nreport\n"));
    expect(tail).toMatch(/\nif \[\[ -n \$failed \]\]; then\n {2}die "a state failed: \$failed\.[^"]*"\nfi\n$/);
    const failed = (rows) => {
      const saw = join(work, "saw.tsv");
      writeFileSync(saw, rows);
      const line = source.match(/^failed=\$\(awk .*\)$/m)?.[0];
      expect(line).toBeTruthy();
      return run([], `saw=${JSON.stringify(saw)}\n${line}\nprintf '%s' "$failed"`);
    };
    expect(failed("focused\tfocused (terminal)\tfocused (terminal)\nfocus-out\tfocused (frame)\tfocused (frame)\nhidden\thidden\t\n")).toBe("");
    expect(failed("focused\tfocused (terminal), background (terminal)\tfocused (terminal)\nfocus-out\t\tfocused (frame)\nhidden\thidden\t\n")).toBe(
      "focused (the page saw focused (terminal), background (terminal), not focused (terminal) alone); focus-out (the page saw nothing, not focused (frame) alone)",
    );
  });

  it("times the focus rounds only with --ab-focus, so a run without them says nothing of them", () => {
    const block = source.match(/\n {2}if \(\(ab_focus\)\); then\n {4}focus_from=\$\(idle_now_ms\)\n[\s\S]*?\n {4}focus_to=\$\(idle_now_ms\)\n[\s\S]*?\n {2}fi\n/)?.[0];
    expect(block).toBeTruthy();
    expect(source.match(/focus_(from|to)=/g)).toHaveLength(2);
  });
});

// The test build's driver runs 20 min at most (RUN_LIMIT, src-tauri/src/terminal/drive.rs): a run
// that could take longer is refused before it starts, and a driver that stopped says why.
describe.skipIf(process.platform !== "darwin")("mac-fleet-idle.sh refuses a run past the driver's 20 min", () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-fleet-idle-limit-"));
    // Nothing is found running, and tmux is a stand-in: the run stops at the missing test build.
    const bin = join(work, "bin");
    mkdirSync(bin);
    onlyOwnProcesses(bin, work);
    for (const [tool, body] of [
      ["lsappinfo", "exit 0"],
      ["pgrep", "exit 1"],
      ["tmux", `echo "$*" >> "${work}/tmux"; exit 1`],
      ["open", `echo "$*" >> "${work}/open"; exit 1`],
      ["osascript", `echo "$*" >> "${work}/osascript"; exit 1`],
    ]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, tool), 0o755);
    }
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const go = (...args) =>
    spawnSync("bash", [script, "--app", join(work, "none"), ...args], { encoding: "utf8", env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}` } });

  it("refuses up front, with exit 2 and why, a run that could pass 20 min; one that can't goes on", () => {
    // A minute, four states of 10 s + the sample, 26 s a round: 580 s; 892 s; 1200 s, at the limit.
    for (const args of [[], ["--view", "terminal", "--ab", "6", "--ab-focus", "6"], ["--idle-seconds", "275"]]) {
      const result = go(...args);
      expect({ args, status: result.status, stderr: result.stderr }).toEqual({ args, status: 1, stderr: `fleet-idle: no test build at ${join(work, "none")} (run with --build)\n` });
    }
    // 1212 s; 1204 s; 1230 s; 1230 s.
    for (const args of [["--view", "terminal", "--idle-seconds", "200", "--ab", "6", "--ab-focus", "6"], ["--idle-seconds", "276"], ["--ab", "25"], ["--view", "terminal", "--ab", "13", "--ab-focus", "12"]]) {
      const result = go(...args);
      expect({ args, status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
        args,
        status: 2,
        stdout: "",
        stderr: "fleet-idle: this run could take up to 21 min, past the 20 min the test build's driver runs for: give fewer --idle-seconds, --ab or --ab-focus rounds\n",
      });
    }
    for (const idle of ["0", "1.5", "08", "x"]) expect(go("--idle-seconds", idle).status).toBe(2);
    // Nothing was asked of tmux, open or osascript.
    expect(readdirSync(work)).toEqual(["bin"]);
  });

  it("says why when the driver stopped before the report", () => {
    const wait = source.slice(source.indexOf(': >"$notes.report"\n'), source.indexOf("log=$(sed -n 's/^result log //p'"));
    expect(wait).toContain(`grep -q "^error " "$notes" && die "driver: $(grep '^error ' "$notes" | head -1)"`);
  });
});
