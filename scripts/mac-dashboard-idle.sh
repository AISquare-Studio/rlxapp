#!/usr/bin/env bash
# A dashboard's idle cost on macOS (docs/architecture.md §5, the CPU rule): the real app showing
# the dashboard "Main" with a clock, a running timer, stopwatch and pomodoro, measured while its
# window is focused, hidden (as ⌘H does) and in the background (showing, another app active).
# Targets: at most 1% of a core while it shows, 0.3% while hidden. The focused state counts only if
# the page had focus all through it (the report's Page saw column): otherwise the report marks it
# FAILED and the run ends with 1 once the report is written.
#
#   scripts/mac-dashboard-idle.sh [--build] [--app <binary>] [--tiles time|paused|none] [--idle-seconds 120] [--gpu-trace] [--ab N] [--report <file>]
#
#   --build          build the test build first, release profile, as the check build:
#                    `npm run tauri build -- --no-bundle --features terminal-drive
#                    --config src-tauri/tauri.check.conf.json`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature (no product build has the driver, nor
#                    RLXAPP_DASHBOARDS_DIR) and as the check build: any other is refused.
#   --tiles T        time (default): the clock, the running timer, stopwatch and pomodoro; paused:
#                    the same tiles with those paused (what their seconds cost); none: an empty
#                    Main, the same app's baseline
#   --idle-seconds S how long each sample lasts (default 120)
#   --gpu-trace      also trace WebKit's GPU process (com.apple.WebKit.GPU) through each sample:
#                    its phys_footprint about every 0.5 s (footprint --sample, which is best effort:
#                    the times come from its own Time: stamps). A rendering update, however
#                    small, wakes it and lifts its footprint for about a second, so the trace shows
#                    whether the tiles still repaint while they run. The report gives its floor,
#                    median and peak per state, and each state's seconds above one level for the
#                    whole run, set once all three are in: twice the run's lowest sample, which
#                    the hidden state gives. It prints the level, and says so when no hidden sample
#                    set it, as the level may then be too high. With --report, the series goes to
#                    <file>.gpu.tsv
#   --ab N           then N rounds of the window shown for 10 s and hidden for 10 s (each after 3 s
#                    to settle), with WindowServer's CPU and the app's (app + WebKit) in each half.
#                    The screen's other load swings from minute to minute; within a round it
#                    mostly cancels, so the mean shown-minus-hidden difference, with its standard
#                    error, is what drawing this window costs WindowServer. The report lists each
#                    round as well
#   --report <file>  also write the report there
#
# It never touches the app's real data dir, rlx's fleet server (asq), rlx or ~/.rlx. The app is
# the check build, rlx-check (studio.aisquare.rlx.check, scripts/lib/check-identity.sh), never
# rlx itself, so whatever it keeps is under its own identifier. The store is a temp dir
# (RLXAPP_DASHBOARDS_DIR) seeded with the tiles; the fleet is its own server,
# `tmux -L rlxapp-test-<random> -f /dev/null`, with one quiet stand-in agent (RLXAPP_TMUX_SOCKET:
# rlx isn't asked for agents). The app runs with a stand-in rlx first on its PATH and no login
# shell (SHELL empty), so what it still asks rlx (fleet.host) goes to the stand-in, never to the
# real rlx and the owner's rlx home. It kills that server and removes its temp dir when it ends,
# however it ends. The driver (scripts/lib/dashboard-idle-drive.js) opens Main from the sidebar, makes
# storage writes no-ops, and logs the tiles' repaints and the IPC calls in each state. It refuses
# to run while an rlx-check is running, bundled or bare, from any tree (rlx itself may run: the
# check build is a separate app).
#
# Measures (as scripts/mac-fleet-idle.sh does): CPU as ps cputime over the sample, in % of one
# core, for the app, its WebKit processes (WebContent, GPU and the rest apart), its tmux control
# clients and the private server; and memory as phys_footprint of the app, its WebKit processes
# and its clients (MB = 10^6 bytes). Also WindowServer's CPU over the same sample: Core Animation
# runs a page's accelerated animations there, so work moved off the page shows up in it. It is the
# whole screen's, every app's, so read it as running against paused on the same machine.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
DEMO="$ROOT/scripts/lib/terminal-demo-agent.sh"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
DRIVE="$ROOT/scripts/lib/dashboard-idle-drive.js"

build=0
app="$ROOT/src-tauri/target/release/rlxapp"
tiles=time
idle=120
gpu_trace=0
ab=0
report_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --tiles) tiles=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --gpu-trace) gpu_trace=1 ;;
    --ab) ab=$2; shift ;;
    --report) report_file=$2; shift ;;
    *) echo "dashboard-idle: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[[ $tiles == time || $tiles == paused || $tiles == none ]] || { echo "dashboard-idle: --tiles is time, paused or none" >&2; exit 2; }
# A plain decimal: bash would read 08 or 010 as octal.
[[ $ab =~ ^(0|[1-9][0-9]*)$ ]] || { echo "dashboard-idle: --ab takes a number of rounds (0, 1, 2, …)" >&2; exit 2; }

say() { printf 'dashboard-idle: %s\n' "$*"; }
die() { printf 'dashboard-idle: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || { echo "dashboard-idle: macOS only" >&2; exit 2; }
TMUX_BIN=$(command -v tmux) || { echo "dashboard-idle: tmux not found" >&2; exit 2; }
refuse_running_check dashboard-idle

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive --config "$CHECK_CONFIG"
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"
require_check_app dashboard-idle "$app"

readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
# What the cleanup reads, each set before it is trapped (set -u); the run's work dir is made only
# once it is, so no exit leaves it behind.
work=""
socket_path=""
app_pid=""
server_pid=""

T() { run_test_tool tmux "$TMUX_BIN" -u TMUX -u TMUX_PANE -- -L "$SERVER" -f /dev/null "$@"; }

# The cleanup: each step through cleanup_step (the lib), so one that fails, or that a refusal
# ends, is reported and the rest still run; each removal through the lib's removers, which refuse
# any path but this run's own. A server that never started isn't a failure.
end_server() { T kill-server 2>/dev/null || true; }
cleanup() {
  # The run's status, as the EXIT trap came: a step that fails turns a pass into 1 (end_cleanup).
  local run_status=$?
  # The app only while its pid still runs it: once it has exited, the pid may be another's.
  cleanup_step stop_check_app "$app_pid" "$app"
  cleanup_step end_server
  # Only ever this run's own server: its command line names its private socket.
  cleanup_step end_test_server "$server_pid" "$SERVER"
  cleanup_step remove_test_socket "$socket_path"
  cleanup_step remove_private_dir "$work" rlxapp-dashboard-idle
  end_cleanup "$run_status"
}
trap cleanup EXIT
work=$(mktemp -d -t rlxapp-dashboard-idle)
notes="$work/notes.txt"
: >"$notes"

# The store: Main with the tiles, already migrated, the timer, stopwatch and pomodoro running from
# now (or paused, part way).
mkdir -p "$work/dashboards"
node -e '
  const [file, tiles] = process.argv.slice(1);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const widget = (id, type, config, state) => ({ id, kind: "builtin", type, config, ...(state ? { state } : {}), created_at: at, created_by: "user" });
  const paused = tiles === "paused";
  const widgets = tiles === "none" ? [] : [
    widget("w_clock234567", "clock", { hour12: false }),
    widget("w_timer234567", "timer", { minutes: 180 }, paused ? { endsAt: null, remainingSec: 10500 } : { endsAt: now + 175 * 60_000, remainingSec: 10800 }),
    widget("w_watch234567", "stopwatch", {}, paused ? { startedAt: null, elapsedMs: 65_000 } : { startedAt: now, elapsedMs: 0 }),
    widget("w_pomod234567", "pomodoro", { workMinutes: 25, breakMinutes: 5 }, paused ? { phase: "focus", endsAt: null, remainingSec: 1200, done: 0 } : { phase: "focus", endsAt: now + 25 * 60_000, remainingSec: 1500, done: 0 }),
  ];
  const placements = widgets.map((w, order) => ({ widget_id: w.id, order, size: "s" }));
  const store = { version: 1, migrated: true, dashboards: [{ id: "d_main234567", name: "Main", created_at: at, updated_at: at, placements }], widgets, pending: [] };
  require("fs").writeFileSync(file, JSON.stringify(store));
' "$work/dashboards/dashboards.json" "$tiles"

T new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 2"
socket_path=$(T display-message -p '#{socket_path}')
server_pid=$(T display-message -p '#{pid}')
say "private server $SERVER (pid $server_pid); store $work/dashboards; tiles: $tiles"

stand_in_rlx "$work/bin"
start_check_app "$app" "$work/app.log" -u TMUX -u TMUX_PANE \
  SHELL= PATH="$work/bin:$PATH" \
  RLXAPP_TMUX_SOCKET="$socket_path" \
  RLXAPP_DASHBOARDS_DIR="$work/dashboards" \
  RLXAPP_TERMINAL_DRIVE="$DRIVE" \
  RLXAPP_TERMINAL_DRIVE_OUT="$notes"
app_pid=$CHECK_APP_PID
disown "$app_pid"
say "app pid $app_pid"

for _ in $(seq 1 720); do
  grep -q "^error " "$notes" && die "driver: $(grep '^error ' "$notes" | head -1)"
  grep -q "^ready idle " "$notes" && break
  kill -0 "$app_pid" 2>/dev/null || die "the app exited (log: $(tail -5 "$work/app.log"))"
  sleep 0.25
done
grep -q "^ready idle " "$notes" || die "the dashboard never showed"
say "Main shows $(sed -n 's/^ready idle //p' "$notes") tiles"

idle_begin
sleep 5 # start-up work settles
idle_sample focused
say "$IDLE_LINE"
check_app_do "$app_pid" "$app" hide
idle_sample hidden
say "$IDLE_LINE"
check_app_do "$app_pid" "$app" unhide
idle_sample background
say "$IDLE_LINE"

if ((gpu_trace)); then
  idle_gpu_level focused hidden background
  [[ -n $IDLE_GPU_LEVEL ]] && say "$(idle_gpu_said)"
fi

# --ab: shown, then hidden, 10 s each, N times; CPU % of one core in each half.
rounds="$work/ab.txt"
: >"$rounds"
for ((round = 1; round <= ab; round++)); do
  check_app_do "$app_pid" "$app" unhide
  shown=$(idle_ab_half)
  check_app_do "$app_pid" "$app" hide
  hidden=$(idle_ab_half)
  printf '%s\t%s\t%s\n' "$round" "$shown" "$hidden" >>"$rounds"
done
if ((ab)); then
  check_app_do "$app_pid" "$app" unhide
  say "A/B: $ab rounds of shown and hidden"
fi

: >"$notes.report"
for _ in $(seq 1 120); do grep -qx done "$notes" && break; sleep 0.25; done
log=$(sed -n 's/^result log //p' "$notes")
[[ -n "$log" ]] || die "the driver sent no log"
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
say "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

# page_saw <log> <samples>: each state with what the page saw through it (shown or hidden,
# focused or not), from the driver's log: its last mark before the sample, and each inside it.
page_saw() {
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    for (const [state, t0, t1] of fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split("\t"))) {
      const inside = log.filter((e) => e.at >= Number(t0) && e.at <= Number(t1));
      const earlier = log.filter((e) => e.at < Number(t0));
      const before = earlier[earlier.length - 1];
      console.log(`${state}\t${[...new Set([before?.presence, ...inside.map((e) => e.presence)].filter(Boolean))].join(", ")}`);
    }
  ' "$1" "$2"
}
saw="$work/saw.tsv"
page_saw "$log" "$work/samples.txt" >"$saw"
# The focused state counts only if the page had focus all through it: started from a terminal, the
# app may not come to the front, or something may take focus during the sample. Its numbers are
# then not a focused window's: the report says so, and the run fails once it is written.
focused_saw=$(awk -F '\t' '$1 == "focused" { print $2 }' "$saw")

report() {
  echo "Idle on the dashboard Main with $(sed -n 's/^ready idle //p' "$notes") tiles (--tiles $tiles), one quiet stand-in agent on a private server; ${idle} s per state."
  echo "$(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion). CPU in % of one core; memory = app + WebKit + clients."
  echo "Total = app + WebKit (WebContent, GPU, other) + clients + tmux server. WindowServer is the whole screen's (every app's): compare it running against paused."
  echo
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    const rows = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split("\t"));
    const saw = new Map(fs.readFileSync(process.argv[5], "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")));
    // For each state, its GPU process seconds above the one level of the run (argv[4], MB).
    const above = new Map(fs.readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")));
    console.log("| State | Page saw | App % | WebContent % | GPU % | Other WebKit % | Watcher client % | tmux server % | Total % | WindowServer % | Total + WindowServer % | Memory MB | GPU process floor / median / peak, s above the level | Tile repaints | IPC calls |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const [state, t0, t1, app, content, gpu, other, cli, srv, total, ws, mem, trace] of rows) {
      const inside = log.filter((e) => e.at >= Number(t0) && e.at <= Number(t1));
      const seen = saw.get(state) ?? "";
      const named = state === "focused" && seen !== "focused" ? "focused (FAILED: no focus all through)" : state;
      const repaints = inside.filter((e) => e.what === "repaint").length;
      const ipc = inside.filter((e) => e.what.startsWith("ipc "));
      const kinds = [...new Set(ipc.map((e) => e.what.slice(4)))].join(", ");
      const withWs = (Number(total) + Number(ws)).toFixed(2);
      const traced = above.has(state) ? `${trace}, ${above.get(state)} above ${process.argv[4]} MB` : trace;
      console.log(`| ${named} | ${seen} | ${app} | ${content} | ${gpu} | ${other} | ${cli} | ${srv} | ${total} | ${ws} | ${withWs} | ${mem} | ${traced} | ${repaints} | ${ipc.length}${kinds ? ` (${kinds})` : ""} |`);
    }
  ' "$log" "$work/samples.txt" "$work/gpu-above.tsv" "${IDLE_GPU_LEVEL-}" "$saw"
  if ((ab)); then
    idle_ab_report "$rounds" Shown hidden "what drawing this window costs"
  fi
  if ((gpu_trace)); then
    idle_gpu_report
  fi
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
  if ((gpu_trace)); then
    cp "$work/gpu.tsv" "$report_file.gpu.tsv"
    say "GPU process series: $report_file.gpu.tsv"
  fi
fi
if [[ $focused_saw != focused ]]; then
  die "the focused state failed: the page saw ${focused_saw:-nothing} through it, not focus alone, so its numbers aren't a focused window's. Run it again with the app's window in front and nothing taking focus."
fi
