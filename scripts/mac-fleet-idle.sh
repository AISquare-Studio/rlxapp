#!/usr/bin/env bash
# The fleet shell's idle cost on macOS (docs/architecture.md §19, §20): the real app on a PRIVATE
# tmux server with ten stand-in agents, on the Fleet screen with no terminal view open, or with
# agent-1's view open and its terminal focused (--view terminal), measured while its window is
# focused, in the background (another app active, the window still showing) and hidden (the app
# hidden, as ⌘H does). Targets: at most 1% of a core while it shows, 0.3% while hidden.
#
#   scripts/mac-fleet-idle.sh [--build] [--app <binary>] [--view none|terminal] [--idle-seconds 120]
#                             [--gpu-trace] [--ab N] [--ab-focus N] [--report <file>]
#
#   --build          build the test build first, release profile, as the check build:
#                    `npm run tauri build -- --no-bundle --features terminal-drive
#                    --config src-tauri/tauri.check.conf.json`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature (no product build has the driver) and
#                    as the check build: any other is refused.
#   --view V         none (default): the Fleet screen, no terminal view open. terminal: agent-1's
#                    view open, its terminal focused as a click in it focuses it; agent-1 prints
#                    nothing, and its cursor waits at a prompt. Then one more state, focus-out:
#                    the window still focused, focus back on the view's frame (F12)
#   --idle-seconds S how long each sample lasts (default 120: four 30 s timer periods)
#   --gpu-trace      also trace WebKit's GPU process (com.apple.WebKit.GPU) through each sample
#                    (scripts/lib/idle-measure.sh): a rendering update, however small, lifts its
#                    footprint for about a second, so the trace shows whether the window still
#                    repaints at idle. With --report, the series goes to <file>.gpu.tsv
#   --ab N           then N rounds of the window shown for 10 s and hidden for 10 s (each after 3 s
#                    to settle), with WindowServer's CPU and the app's (app + WebKit) in each half:
#                    the mean shown-minus-hidden difference is what drawing the window costs
#   --ab-focus N     with --view terminal: N rounds of the terminal focused for 10 s and focus out
#                    (F12) for 10 s, the window focused all through, measured the same way: what
#                    a focused terminal costs over the same view without focus. They run before
#                    the window is first hidden (a script can't make the window key again)
#   --report <file>  also write the report there
#
# The test build's driver runs for 20 min at most, so a run that could take longer (up to four
# states of 10 s + --idle-seconds, 26 s a round of --ab or --ab-focus, and a minute for the start
# and the moves) is refused before it starts.
#
# It never touches the app's real data dir, rlx's fleet server (asq), rlx or ~/.rlx. The app is
# the check build, rlx-check (studio.aisquare.rlx.check, scripts/lib/check-identity.sh), never
# rlx itself, and its dashboards store is the run's temp dir (RLXAPP_DASHBOARDS_DIR). It starts
# its own server, `tmux -L rlxapp-test-<random> -f /dev/null`, points the app at it
# (RLXAPP_TMUX_SOCKET: the server's session is the sidebar's one project; rlx isn't asked for
# agents), and kills that server and its temp dir when it ends, however it ends. The app runs
# with a stand-in rlx first on its PATH and no login shell (SHELL empty), so what it still asks
# rlx (fleet.host) goes to the stand-in, never to the real rlx and the owner's rlx home. The
# driver (scripts/lib/fleet-idle-drive.js) makes storage writes no-ops, so the run changes no
# settings on this device, opens and focuses only the check's own stand-in agent-1, and logs the
# fleet calls the UI made and the page's rendering work in each state. It refuses to run while an
# rlx-check is running, bundled or bare, from any tree (rlx itself may run: the check build is a
# separate app).
#
# The states come in this order: focused (as launched), with --view terminal focus-out (F12) and
# the --ab-focus rounds, hidden (the app hidden), background (the app unhidden without being
# activated; the driver gives the reopened view's terminal focus again), then the --ab rounds.
# The report says what the page itself saw in each, and which part of the view held focus. A state
# the window is key in must have seen that alone: focused (with agent-1's terminal holding focus
# when its view is open), and in focus out the view's frame holding it. One that saw anything else
# is FAILED in the report, and the run fails once the report is written.
#
# Measures (scripts/lib/idle-measure.sh; MB = 10^6 bytes):
#   CPU     ps cputime over the sample, as % of one core: the app, its WebKit processes
#           (WebContent, GPU and the rest apart), its tmux control clients (the fleet watcher,
#           and the open view's), the private tmux server, and WindowServer (the whole screen's).
#   memory  phys_footprint (footprint(1)) of the app, its WebKit processes and its clients.
#   page    a second at a time: the frames the page asked for (requestAnimationFrame), WebGL draw
#           calls and DOM updates. What WebKit draws on its own (a text field's caret) isn't the
#           page's: the GPU process trace and WindowServer see it.
#   reads   the fleet_read calls the UI made in the sample. On the real fleet each one is a
#           tmux list-panes, plus one `rlx --json fleet ls` per project it asks that printed
#           since its last read (§20 has what one costs); here rlx isn't asked.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
DEMO="$ROOT/scripts/lib/terminal-demo-agent.sh"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
DRIVE="$ROOT/scripts/lib/fleet-idle-drive.js"

build=0
app="$ROOT/src-tauri/target/release/rlxapp"
view=none
idle=120
gpu_trace=0
ab=0
ab_focus=0
report_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --view) view=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --gpu-trace) gpu_trace=1 ;;
    --ab) ab=$2; shift ;;
    --ab-focus) ab_focus=$2; shift ;;
    --report) report_file=$2; shift ;;
    *) echo "fleet-idle: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[[ $view == none || $view == terminal ]] || { echo "fleet-idle: --view is none or terminal" >&2; exit 2; }
# A plain decimal: bash would read 08 or 010 as octal.
[[ $ab =~ ^(0|[1-9][0-9]*)$ && $ab_focus =~ ^(0|[1-9][0-9]*)$ ]] || { echo "fleet-idle: --ab and --ab-focus take a number of rounds (0, 1, 2, …)" >&2; exit 2; }
[[ $ab_focus == 0 || $view == terminal ]] || { echo "fleet-idle: --ab-focus needs --view terminal" >&2; exit 2; }
[[ $idle =~ ^[1-9][0-9]*$ ]] || { echo "fleet-idle: --idle-seconds takes a whole number of seconds (1, 2, …)" >&2; exit 2; }
# The test build's driver stops after 20 min (RUN_LIMIT in src-tauri/src/terminal/drive.rs), and
# the run would then end with no log. Up to four states, each 10 s to settle and its sample, 26 s
# a paired round (3 s to settle and 10 s, each way), and a minute for the start and the moves.
run_seconds=$((60 + 4 * (10 + idle) + 26 * (ab + ab_focus)))
((run_seconds <= 20 * 60)) || { echo "fleet-idle: this run could take up to $(((run_seconds + 59) / 60)) min, past the 20 min the test build's driver runs for: give fewer --idle-seconds, --ab or --ab-focus rounds" >&2; exit 2; }

say() { printf 'fleet-idle: %s\n' "$*"; }
die() { printf 'fleet-idle: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || { echo "fleet-idle: macOS only" >&2; exit 2; }
TMUX_BIN=$(command -v tmux) || { echo "fleet-idle: tmux not found" >&2; exit 2; }
refuse_running_check fleet-idle

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive --config "$CHECK_CONFIG"
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"
require_check_app fleet-idle "$app"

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
  cleanup_step remove_private_dir "$work" rlxapp-fleet-idle
  end_cleanup "$run_status"
}
trap cleanup EXIT
work=$(mktemp -d -t rlxapp-fleet-idle)
notes="$work/notes.txt"
: >"$notes"

T new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 1"
for i in 2 3 4 5 6 7 8 9 10; do
  T new-window -d -t asq-demo -n "agent-$i" "bash '$DEMO' $i"
done
socket_path=$(T display-message -p '#{socket_path}')
server_pid=$(T display-message -p '#{pid}')
say "private server $SERVER (pid $server_pid): $(T list-panes -a | wc -l | tr -d ' ') panes"

# The driver, told which view to open.
drive="$work/drive.js"
{ echo "window[\"__rlxDriveMode\"] = \"$view\";"; cat "$DRIVE"; } >"$drive"

stand_in_rlx "$work/bin"
start_check_app "$app" "$work/app.log" -u TMUX -u TMUX_PANE \
  SHELL= PATH="$work/bin:$PATH" \
  RLXAPP_STARTUP_PROBE="$work/probe.txt" \
  RLXAPP_TMUX_SOCKET="$socket_path" \
  RLXAPP_DASHBOARDS_DIR="$work/dashboards" \
  RLXAPP_TERMINAL_DRIVE="$drive" \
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
grep -q "^ready idle " "$notes" || die "the fleet sidebar never showed"
say "idle on: $(sed -n 's/^ready idle //p' "$notes")"

# focus_view <terminal | frame> <round>: the driver moves focus to the shown view's terminal (as a
# click in it) or back to its frame (F12), and the script waits until it is there.
focus_view() {
  local name="go-$1-$2"
  : >"$notes.$name"
  for _ in $(seq 1 120); do
    grep -q "^error " "$notes" && die "driver: $(grep '^error ' "$notes" | head -1)"
    grep -qx "ready $name" "$notes" && return 0
    sleep 0.25
  done
  die "the driver didn't move focus to the view's $1 within 30 s"
}

idle_begin
states=(focused)
sleep 5 # start-up work settles
idle_sample focused
say "$IDLE_LINE"
focus_rounds="$work/ab-focus.txt"
: >"$focus_rounds"
if [[ $view == terminal ]]; then
  focus_view frame 0
  idle_sample focus-out
  say "$IDLE_LINE"
  states+=(focus-out)
  # --ab-focus: the terminal focused, then focus out, 10 s each, N times, the window key all through.
  # Their span is timed only when there are some: the report then says what the page saw through it.
  if ((ab_focus)); then
    focus_from=$(idle_now_ms)
    for ((round = 1; round <= ab_focus; round++)); do
      focus_view terminal "r$round"
      focused=$(idle_ab_half)
      focus_view frame "r$round"
      out=$(idle_ab_half)
      printf '%s\t%s\t%s\n' "$round" "$focused" "$out" >>"$focus_rounds"
    done
    focus_to=$(idle_now_ms)
    say "A/B: $ab_focus rounds of the terminal focused and focus out"
  fi
  # The terminal holds focus again, so the view the deck reopens gets it back.
  focus_view terminal back
fi
# Hidden, as ⌘H does: macOS then activates another app.
check_app_do "$app_pid" "$app" hide
idle_sample hidden
say "$IDLE_LINE"
# Shown again without being activated: the window shows while another app stays active.
# (macOS won't let a script activate another app over this one, so this is how it gets there.)
check_app_do "$app_pid" "$app" unhide
idle_sample background
say "$IDLE_LINE"
states+=(hidden background)

if ((gpu_trace)); then
  idle_gpu_level "${states[@]}"
  [[ -n $IDLE_GPU_LEVEL ]] && say "$(idle_gpu_said)"
fi

# --ab: shown, then hidden, 10 s each, N times.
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
for _ in $(seq 1 120); do
  grep -qx done "$notes" && break
  grep -q "^error " "$notes" && die "driver: $(grep '^error ' "$notes" | head -1)"
  sleep 0.25
done
log=$(sed -n 's/^result log //p' "$notes")
counts=$(sed -n 's/^result counts //p' "$notes")
[[ -n "$log" && -n "$counts" ]] || die "the driver sent no log"
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
say "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

# page_saw <log> <samples> <view>: each state, what the page saw through it (shown or hidden,
# focused or not, and which part of the view held focus), from the driver's log: its last mark
# before the sample and each inside it. Then what a state the window is key in must have seen,
# and nothing else, for its numbers to count: focused, with agent-1's terminal holding focus when
# its view is open; in focus out, the view's frame holding it.
page_saw() {
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    const want = { focused: process.argv[3] === "terminal" ? "focused (terminal)" : "focused", "focus-out": "focused (frame)" };
    for (const [state, t0, t1] of fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split("\t"))) {
      const inside = log.filter((e) => e.at >= Number(t0) && e.at <= Number(t1));
      const earlier = log.filter((e) => e.at < Number(t0));
      const before = earlier[earlier.length - 1];
      const seen = [...new Set([before?.presence, ...inside.map((e) => e.presence)].filter(Boolean))].join(", ");
      console.log(`${state}\t${seen}\t${want[state] ?? ""}`);
    }
  ' "$1" "$2" "$3"
}
saw="$work/saw.tsv"
page_saw "$log" "$work/samples.txt" "$view" >"$saw"
# Started from a terminal, the app may not come to the front, or something may take focus during a
# sample: that state's numbers are then not a key window's. The report names it FAILED, and the
# run fails once the report is written.
failed=$(awk -F '\t' '$3 != "" && $2 != $3 { printf "%s%s (the page saw %s, not %s alone)", (n++ ? "; " : ""), $1, ($2 == "" ? "nothing" : $2), $3 }' "$saw")

report() {
  if [[ $view == terminal ]]; then
    echo "Idle, agent-1's terminal view open and focused (it prints nothing; its cursor waits at a prompt), ten stand-in agents on a private server; ${idle} s per state."
  else
    echo "Idle, the Fleet screen with no terminal view open, ten stand-in agents on a private server; ${idle} s per state."
  fi
  echo "$(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion). CPU in % of one core; memory = app + WebKit + clients."
  echo "Total = app + WebKit (WebContent, GPU, other) + tmux clients + tmux server. WindowServer is the whole screen's (every app's): compare it state against state."
  echo "Page: per second, the frames the page asked for (requestAnimationFrame), WebGL draw calls and DOM updates (mutation batches)."
  echo
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    const counts = JSON.parse(process.argv[2]);
    const rows = fs.readFileSync(process.argv[3], "utf8").trim().split("\n").map((l) => l.split("\t"));
    // For each state, its GPU process seconds above the one level of the run (argv[5], MB).
    const above = new Map(fs.readFileSync(process.argv[4], "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")));
    const names = { focused: "focused", "focus-out": "focus out (F12)", hidden: "hidden", background: "background" };
    // Each state: what the page saw through it, and what it had to see alone (page_saw).
    const saw = new Map(fs.readFileSync(process.argv[8], "utf8").split("\n").filter(Boolean).map((l) => { const [state, seen, want] = l.split("\t"); return [state, { seen, want }]; }));
    // A count over [t0, t1), per second.
    const rate = (pairs, t0, t1) => {
      const from = Math.floor(t0 / 1000), to = Math.floor(t1 / 1000);
      const n = pairs.filter(([s]) => s >= from && s < to).reduce((sum, [, c]) => sum + c, 0);
      return (n / Math.max(1, to - from)).toFixed(2);
    };
    const seenIn = (t0, t1) => {
      const inside = log.filter((e) => e.at >= t0 && e.at <= t1);
      const earlier = log.filter((e) => e.at < t0);
      const before = earlier[earlier.length - 1];
      return [...new Set([before?.presence, ...inside.map((e) => e.presence)].filter(Boolean))].join(", ");
    };
    console.log("| State | Page saw | App % | WebContent % | GPU % | Other WebKit % | tmux clients % | tmux server % | Total % | WindowServer % | Total + WindowServer % | Memory MB | GPU process floor / median / peak, s above the level | Page frames/s | WebGL draws/s | DOM updates/s | fleet_read calls (timed) | Other IPC calls | Clients |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const [state, a, b, app, content, gpu, other, cli, srv, total, ws, mem, trace, clients] of rows) {
      const t0 = Number(a), t1 = Number(b);
      const inside = log.filter((e) => e.at >= t0 && e.at <= t1);
      const reads = inside.filter((e) => e.what.startsWith("fleet_read"));
      const timed = reads.filter((e) => e.what.includes("\"ifActive\":true"));
      const ipc = inside.filter((e) => e.what.startsWith("ipc ")).length;
      const withWs = (Number(total) + Number(ws)).toFixed(2);
      const traced = above.has(state) ? `${trace}, ${above.get(state)} above ${process.argv[5]} MB` : trace;
      const { seen = "", want = "" } = saw.get(state) ?? {};
      const named = want && seen !== want ? `${names[state] ?? state} (FAILED: not "${want}" all through)` : names[state] ?? state;
      console.log(`| ${named} | ${seen} | ${app} | ${content} | ${gpu} | ${other} | ${cli} | ${srv} | ${total} | ${ws} | ${withWs} | ${mem} | ${traced} | ${rate(counts.frames, t0, t1)} | ${rate(counts.draws, t0, t1)} | ${rate(counts.mutations, t0, t1)} | ${reads.length} (${timed.length}) | ${ipc} | ${clients} |`);
    }
    // The --ab-focus rounds: what the page saw, and its rendering work, through them.
    const [from, to] = [Number(process.argv[6]), Number(process.argv[7])];
    if (from && to > from) {
      console.log("");
      console.log(`Through the focus rounds the page saw: ${seenIn(from, to)}; per second, ${rate(counts.frames, from, to)} frames asked for, ${rate(counts.draws, from, to)} WebGL draws, ${rate(counts.mutations, from, to)} DOM updates (the moves of focus included).`);
    }
    // Every fleet call and change of state, in seconds from the start of the first sample.
    const start = Number(rows[0][1]);
    const calls = log
      .filter((e) => e.at >= start && !e.what.startsWith("ipc "))
      .map((e) => `${((e.at - start) / 1000).toFixed(0)} s ${e.what} [${e.presence}]`);
    console.log("");
    console.log("Fleet calls and the changes of state and focus the page saw, from the start of the first sample:");
    console.log("");
    for (const line of calls) console.log(`- ${line}`);
  ' "$log" "$counts" "$work/samples.txt" "$work/gpu-above.tsv" "${IDLE_GPU_LEVEL-}" "${focus_from-0}" "${focus_to-0}" "$saw"
  if ((ab_focus)); then
    idle_ab_report "$focus_rounds" "Terminal focused" "focus out" "what a focused terminal costs over the same view without focus, the window key all through"
  fi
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
if [[ -n $failed ]]; then
  die "a state failed: $failed. Its numbers aren't a key window's with focus where the state puts it. Run it again with the app's window in front and nothing taking focus."
fi
