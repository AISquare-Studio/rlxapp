// scripts/mac-dashboard-idle.sh's own reading of a run: its functions, as the script has them, on
// made-up samples. Nothing is launched. macOS only, as the script is.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const source = readFileSync(resolve(__dirname, "mac-dashboard-idle.sh"), "utf8");

/** The script's definition of each function named, as its text. */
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

describe.skipIf(process.platform !== "darwin")("mac-dashboard-idle.sh reads a run", () => {
  let work;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "rlx-dashboard-idle-"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it("says the GPU process's part of a state's line after a colon, whatever the trace gave", () => {
    const note = (gpu) => run(["gpu_note"], `gpu_note ${JSON.stringify(gpu)}`);
    expect(note("no samples")).toBe(", GPU process: no samples");
    expect(note("12.0 / 14.0 / 20.0 MB")).toBe(", GPU process: 12.0 / 14.0 / 20.0 MB");
    expect(note("no GPU process")).toBe(", no GPU process");
    expect(note("")).toBe("");
  });

  it("gives each state's seconds above the level and its span to the same tenth, so a state held high reads all of it", () => {
    // A sample every 0.5 s: focused held at 50 MB, hidden at 10 MB, so the level is 20 MB.
    const series = join(work, "gpu.tsv");
    const rows = [0, 0.5, 1].map((t) => `focused\t${t.toFixed(1)}\t50.0`).concat([0, 0.5, 1, 1.5].map((t) => `hidden\t${t.toFixed(1)}\t10.0`));
    writeFileSync(series, `${rows.join("\n")}\n`);
    const above = join(work, "above.tsv");
    const out = run(
      ["gpu_durations", "gpu_seconds_above"],
      `gpu_series=${JSON.stringify(series)}; gpu_above=${JSON.stringify(above)}; : >"$gpu_above"\ngpu_seconds_above\necho "$gpu_level $gpu_low $gpu_low_state $gpu_hidden"`,
    );
    expect(out).toBe("20.0 10.0 hidden 4\n");
    expect(readFileSync(above, "utf8")).toBe("focused\t1.5 s of 1.5\nhidden\t0.0 s of 2.0\n");
  });

  it("reads what the page saw through each state, so a focused state that lost focus shows", () => {
    const samples = join(work, "samples.txt");
    writeFileSync(samples, "focused\t1000\t2000\tx\nhidden\t3000\t4000\tx\nbackground\t5000\t6000\tx\n");
    const mark = (at, what, presence) => ({ at, what, presence });
    const saw = (log) => run(["page_saw"], `page_saw ${JSON.stringify(JSON.stringify(log))} ${JSON.stringify(samples)}`);
    const steady = [mark(500, "ready 4 tiles", "focused"), mark(1500, "repaint", "focused"), mark(2500, "visibility hidden", "hidden"), mark(4500, "visibility visible", "background")];
    expect(saw(steady)).toBe("focused\tfocused\nhidden\thidden\nbackground\tbackground\n");
    // Ready in the background, and never focused: the state never had focus.
    expect(saw([mark(500, "ready 4 tiles", "background"), ...steady.slice(1).map((e) => (e.at < 2000 ? { ...e, presence: "background" } : e))])).toMatch(/^focused\tbackground\n/);
    // Focus taken part way through.
    expect(saw([...steady.slice(0, 2), mark(1800, "blur", "background"), ...steady.slice(2)])).toMatch(/^focused\tfocused, background\n/);
  });

  it("names the focused state FAILED in the report's table when the page saw anything but focus through it", () => {
    // Two states' samples, as the script writes them: state, start and end (ms), then the cells.
    const samples = join(work, "samples.txt");
    const cells = ["1.0", "2.0", "0.5", "0.1", "0.1", "0.2", "3.9", "4.0", "300", "no GPU process"];
    writeFileSync(samples, `focused\t1000\t2000\t${cells.join("\t")}\nhidden\t3000\t4000\t${cells.join("\t")}\n`);
    const notes = join(work, "notes");
    writeFileSync(notes, "ready idle 4\n");
    const above = join(work, "above.tsv");
    writeFileSync(above, "");
    const saw = join(work, "saw.tsv");
    const log = [{ at: 1500, what: "repaint", presence: "focused" }];
    const rows = (seen) => {
      writeFileSync(saw, `focused\t${seen}\nhidden\thidden\n`);
      const vars = { notes, tiles: "4", idle: "10", log: JSON.stringify(log), samples, gpu_above: above, gpu_level: "20.0", saw, ab: "0", gpu_trace: "0" };
      const set = Object.entries(vars).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join("; ");
      return run(["report"], `${set}\nreport`)
        .split("\n")
        .filter((line) => /^\| (focused|hidden)\b/.test(line));
    };
    const [lost, hidden] = rows("focused, background");
    expect(lost).toMatch(/^\| focused \(FAILED: no focus all through\) \| focused, background \| 1\.0 \| 2\.0 \|/);
    expect(hidden).toMatch(/^\| hidden \| hidden \| 1\.0 \|/);
    expect(rows("background")[0]).toMatch(/^\| focused \(FAILED: no focus all through\) \| background \|/);
    expect(rows("focused")[0]).toMatch(/^\| focused \| focused \| 1\.0 \| 2\.0 \|/);
  });

  it("fails the run, once the report is written, when the focused state had anything but focus", () => {
    const tail = source.slice(source.lastIndexOf("\nreport\n"));
    expect(tail).toMatch(/\nif \[\[ \$focused_saw != focused \]\]; then\n {2}die "the focused state failed: [^"]*"\nfi\n$/);
    expect(source).toContain(`focused_saw=$(awk -F '\\t' '$1 == "focused" { print $2 }' "$saw")`);
  });
});
