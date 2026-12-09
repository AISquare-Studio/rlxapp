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
# to run while an rlx-check is running (rlx itself may run: the check build is a separate app).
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
if [[ -n "$(app_running "$CHECK_ID" "$CHECK_NAME")" ]]; then
  echo "dashboard-idle: an $CHECK_NAME is running; quit it first (this never touches a running app)" >&2
  exit 2
fi

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive --config "$CHECK_CONFIG"
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"
require_check_app dashboard-idle "$app"

readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
work=$(mktemp -d -t rlxapp-dashboard-idle)
notes="$work/notes.txt"
: >"$notes"
socket_path=""
app_pid=""
server_pid=""

T() { run_test_tool tmux "$TMUX_BIN" -u TMUX -u TMUX_PANE -- -L "$SERVER" -f /dev/null "$@"; }

cleanup() {
  # The app only while its pid still runs it: once it has exited, the pid may be another's.
  stop_check_app "$app_pid" "$app"
  T kill-server 2>/dev/null || true
  # Only ever this run's own server: its command line names its private socket.
  end_test_server "$server_pid" "$SERVER"
  [[ -n "$socket_path" && "$(basename "$socket_path")" == rlxapp-test-* ]] && rm -f "$socket_path"
  rm -rf "$work"
}
trap cleanup EXIT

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


seconds() { awk -F: '{ s = 0; for (i = 1; i <= NF; i++) s = s * 60 + $i; printf "%.2f", s }'; }
cpu_of() {
  local total=0 p t
  for p in "$@"; do
    t=$(ps -o cputime= -p "$p" 2>/dev/null | tr -d ' ' | seconds || echo 0)
    total=$(awk -v a="$total" -v b="${t:-0}" 'BEGIN { printf "%.2f", a + b }')
  done
  echo "$total"
}
# helpers [WebContent | GPU | other]: the app's WebKit processes, or those of one kind.
helpers() {
  launchctl print "pid/$app_pid" | awk -v kind="${1-}" '
    /^\tservices = \{/ { inside = 1; next }
    inside && /^\t\}/ { inside = 0 }
    inside && $1 > 0 && $3 ~ /^com\.apple\.WebKit\./ {
      is = $3 ~ /^com\.apple\.WebKit\.WebContent/ ? "WebContent" : $3 ~ /^com\.apple\.WebKit\.GPU/ ? "GPU" : "other"
      if (kind == "" || kind == is) print $1
    }'
}
# The screen's compositor: the whole session's, not the app's alone.
window_server() { pgrep -x WindowServer || true; }
clients() { pgrep -P "$app_pid" -x tmux || true; }
footprint_of() {
  local total=0 p fp
  for p in "$@"; do
    fp=$(footprint --noCategories -f bytes "$p" 2>/dev/null | awk '/phys_footprint:/ { print $2; exit }' || true)
    total=$((total + ${fp:-0}))
  done
  echo "$total"
}
pct() { awk -v a="$1" -v b="$2" -v s="$idle" 'BEGIN { printf "%.2f", (b - a) / s * 100 }'; }
mb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1e6 }'; }
now_ms() { node -e 'console.log(Date.now())'; }

samples="$work/samples.txt"
: >"$samples"
gpu_series="$work/gpu.tsv"
: >"$gpu_series"
# gpu_durations STATE: each of its GPU samples as MB, then the seconds it counts for. footprint
# samples when it can, not every 0.5 s on the dot: each counts for the time until the next one by
# their stamps (the last, for their mean gap), so the seconds are real.
gpu_durations() {
  awk -v state="$1" -F '\t' '
    $1 == state { if (n++) print v "\t" ($2 - t); else first = $2; t = $2; v = $3 }
    END { if (n) print v "\t" (n > 1 ? (t - first) / (n - 1) : 0) }' "$gpu_series"
}
# gpu_note <what the trace gave>: the GPU process's part of a state's line, or nothing untraced.
gpu_note() {
  if [[ $1 == "no GPU process" ]]; then printf ', no GPU process'; elif [[ -n $1 ]]; then printf ', GPU process: %s' "$1"; fi
}
sample() {
  local state=$1 h hc hg ho c ws a0 wc0 wg0 wo0 c0 s0 x0 a1 wc1 wg1 wo1 c1 s1 x1 t0 t1 total mem trace="" gpu=""
  pause 10 # the change of state settles
  h=$(helpers | xargs)
  hc=$(helpers WebContent | xargs)
  hg=$(helpers GPU | xargs)
  ho=$(helpers other | xargs)
  c=$(clients | xargs)
  ws=$(window_server | head -1)
  t0=$(now_ms)
  # shellcheck disable=SC2086
  { a0=$(cpu_of "$app_pid"); wc0=$(cpu_of $hc); wg0=$(cpu_of $hg); wo0=$(cpu_of $ho); c0=$(cpu_of $c); s0=$(cpu_of "$server_pid"); x0=$(cpu_of $ws); }
  # On a HUP, INT or TERM the run ends at once and this footprint may go on for up to $idle s: it
  # only reads the GPU process, its output is a file in $work (gone with it), and it ends on its own.
  if ((gpu_trace)) && [[ -n "$hg" ]]; then
    footprint --noCategories -f bytes --sample 0.5 --sample-duration "$idle" ${hg%% *} >"$work/gpu-$state.txt" 2>/dev/null &
    trace=$!
  fi
  pause "$idle"
  # shellcheck disable=SC2086
  { a1=$(cpu_of "$app_pid"); wc1=$(cpu_of $hc); wg1=$(cpu_of $hg); wo1=$(cpu_of $ho); c1=$(cpu_of $c); s1=$(cpu_of "$server_pid"); x1=$(cpu_of $ws); }
  t1=$(now_ms)
  if [[ -n "$trace" ]]; then
    wait "$trace" || true
    # Each sample: its time of day (seconds) and phys_footprint (bytes), as state, s into the sample, MB.
    # A sample past midnight reads a day on.
    awk -v state="$state" '
      /^Time: / { split($3, hms, ":"); t = hms[1] * 3600 + hms[2] * 60 + hms[3]; if (t0 != "" && t < t0) t += 86400; if (t0 == "") t0 = t }
      /phys_footprint:/ && t0 != "" { printf "%s\t%.1f\t%.1f\n", state, t - t0, $2 / 1e6 }' "$work/gpu-$state.txt" >>"$gpu_series"
    # Its seconds above the run's level come once every state is in (gpu_level, below).
    gpu=$(gpu_durations "$state" | sort -n | awk -F '\t' '
      { v[NR] = $1 }
      END {
        if (NR == 0) { print "no samples"; exit }
        printf "%.1f / %.1f / %.1f MB", v[1], v[int((NR + 1) / 2)], v[NR]
      }')
  elif ((gpu_trace)); then
    gpu="no GPU process"
  fi
  total=$(awk -v a="$a0" -v b="$a1" -v c="$wc0" -v d="$wc1" -v e="$wg0" -v f="$wg1" -v g="$wo0" -v k="$wo1" -v m="$c0" -v n="$c1" -v o="$s0" -v q="$s1" -v s="$idle" \
    'BEGIN { printf "%.2f", ((b - a) + (d - c) + (f - e) + (k - g) + (n - m) + (q - o)) / s * 100 }')
  # shellcheck disable=SC2086
  mem=$(footprint_of "$app_pid" $h $(clients | xargs))
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$state" "$t0" "$t1" "$(pct "$a0" "$a1")" "$(pct "$wc0" "$wc1")" \
    "$(pct "$wg0" "$wg1")" "$(pct "$wo0" "$wo1")" "$(pct "$c0" "$c1")" "$(pct "$s0" "$s1")" "$total" "$(pct "$x0" "$x1")" "$(mb "$mem")" "${gpu:-not traced}" >>"$samples"
  say "$state: total ${total}% of a core, WindowServer $(pct "$x0" "$x1")%, $(mb "$mem") MB$(gpu_note "$gpu")"
}

sleep 5 # start-up work settles
sample focused
check_app_do "$app_pid" "$app" hide
sample hidden
check_app_do "$app_pid" "$app" unhide
sample background

# The GPU process's seconds above one level for the whole run, set once every state is in: twice
# the run's lowest sample, which is the hidden state's floor, where nothing draws. Against each
# state's own floor, a state the tiles held high all through would read 0 s, as a quiet one does.
# gpu_above: each state with its seconds above, as "S s of T".
gpu_above="$work/gpu-above.tsv"
: >"$gpu_above"
gpu_level=""
gpu_low=""
gpu_low_state=""
gpu_hidden=0
gpu_seconds_above() {
  local state
  [[ -s $gpu_series ]] || return 0
  read -r gpu_level gpu_low gpu_low_state gpu_hidden <<<"$(awk -F '\t' '
    NR == 1 || $3 < low { low = $3; at = $1 }
    $1 == "hidden" { hidden++ }
    END { printf "%.1f %.1f %s %d", 2 * low, low, at, hidden }' "$gpu_series")"
  for state in focused hidden background; do
    gpu_durations "$state" | awk -F '\t' -v state="$state" -v level="$gpu_level" '
      { span += $2; if ($1 > level + 0) above += $2 }
      END { if (NR) printf "%s\t%.1f s of %.1f\n", state, above, span }' >>"$gpu_above"
  done
}
if ((gpu_trace)); then
  gpu_seconds_above
  if [[ -n $gpu_level ]]; then
    gpu_without=""
    ((gpu_hidden)) || gpu_without="; no hidden sample set it, so it may be too high"
    say "GPU process above $gpu_level MB (twice the run's lowest sample, $gpu_low MB, $gpu_low_state$gpu_without): $(awk -F '\t' '{ printf "%s%s %s", (NR > 1 ? ", " : ""), $1, $2 }' "$gpu_above")"
  fi
fi

# --ab: shown, then hidden, 10 s each, N times; CPU % of one core in each half.
rounds="$work/ab.txt"
: >"$rounds"
half() {
  local h ws a0 w0 a1 w1
  pause 3
  # shellcheck disable=SC2086
  { h=$(helpers | xargs); ws=$(window_server | head -1); a0=$(cpu_of "$app_pid" $h); w0=$(cpu_of $ws); }
  pause 10
  # shellcheck disable=SC2086
  { a1=$(cpu_of "$app_pid" $h); w1=$(cpu_of $ws); }
  printf '%s\t%s' "$(awk -v a="$w0" -v b="$w1" 'BEGIN { printf "%.2f", (b - a) / 10 * 100 }')" "$(awk -v a="$a0" -v b="$a1" 'BEGIN { printf "%.2f", (b - a) / 10 * 100 }')"
}
for ((round = 1; round <= ab; round++)); do
  check_app_do "$app_pid" "$app" unhide
  shown=$(half)
  check_app_do "$app_pid" "$app" hide
  hidden=$(half)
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
page_saw "$log" "$samples" >"$saw"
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
  ' "$log" "$samples" "$gpu_above" "$gpu_level" "$saw"
  if ((ab)); then
    echo
    echo "Shown minus hidden, $ab rounds of 10 s each way (mean ± standard error, % of one core): what drawing this window costs."
    echo
    local stats
    stats=$(awk -F '\t' '
      { n++; dw = $2 - $4; da = $3 - $5; sw += dw; sw2 += dw * dw; sa += da; sa2 += da * da; ws += $2; wh += $4 }
      # The standard error of a mean; rounding can take the variance of equal rounds just below 0.
      function se(sum2, mean) { var = (sum2 - n * mean * mean) / (n - 1) / n; return var > 0 ? sqrt(var) : 0 }
      END {
        if (n < 2) exit
        mw = sw / n; ma = sa / n
        printf "%+.2f %.2f %.2f %.2f %+.2f %.2f", mw, se(sw2, mw), ws / n, wh / n, ma, se(sa2, ma)
      }' "$rounds")
    if [[ -z "$stats" ]]; then
      echo "(too few rounds)"
    else
      read -r mw ew wsm whm ma ea <<<"$stats"
      # ps reads CPU time to 10 ms, so a 10 s half steps by 0.1 %: rounds that agree to within
      # that give an error of 0.00, which is below what ps can tell, not none.
      if [[ $ew == 0.00 ]]; then ew="<0.1 (below ps resolution)"; fi
      if [[ $ea == 0.00 ]]; then ea="<0.1 (below ps resolution)"; fi
      echo "| | Shown − hidden | Shown / hidden (mean) |"
      echo "|---|---|---|"
      echo "| WindowServer | $mw ± $ew | $wsm / $whm |"
      echo "| App + WebKit | $ma ± $ea | |"
      echo
      echo "ps reads CPU time to 10 ms, so each half's value steps by 0.1 % of a core."
    fi
    echo
    echo "Each round (% of one core). WindowServer is the whole screen's: a round far from the others is other windows drawing, not this one."
    echo
    echo "| Round | WindowServer shown | App + WebKit shown | WindowServer hidden | App + WebKit hidden |"
    echo "|---|---|---|---|---|"
    local round ws_shown app_shown ws_hidden app_hidden
    while read -r round ws_shown app_shown ws_hidden app_hidden; do
      echo "| $round | $ws_shown | $app_shown | $ws_hidden | $app_hidden |"
    done <"$rounds"
  fi
  if ((gpu_trace)) && [[ ! -s $gpu_series ]]; then
    echo
    echo "GPU process: no samples (no GPU process found in any state, or footprint read none)."
  elif ((gpu_trace)); then
    echo
    echo "GPU process level: $gpu_level MB, twice the run's lowest sample ($gpu_low MB, in the $gpu_low_state state). The table counts each state's seconds above this one level, so a state held high all through counts them all."
    if ((gpu_hidden == 0)); then
      echo "No sample came from the hidden state, where nothing draws, so the level may be too high and the seconds above it too few."
    fi
    echo
    echo "GPU process phys_footprint, one mark a second (its highest sample; a space for a second with none), on a fixed scale: ▁ under 19 MB … █ 131 MB and over:"
    echo
    echo '```'
    awk -F '\t' '
      BEGIN { split("▁ ▂ ▃ ▄ ▅ ▆ ▇ █", bar, " ") }
      { s = int($2); if (!(($1, s) in mx) || $3 > mx[$1, s]) mx[$1, s] = $3; if (!($1 in last) || s > last[$1]) last[$1] = s
        if (!($1 in order)) { order[$1] = ++n; names[n] = $1 } }
      END {
        for (k = 1; k <= n; k++) {
          st = names[k]
          line = sprintf("%-10s ", st)
          for (s = 0; s <= last[st]; s++) {
            if (!((st, s) in mx)) { line = line " "; continue }
            level = int(mx[st, s] / 150 * 8) + 1
            if (level < 1) level = 1
            if (level > 8) level = 8
            line = line bar[level]
          }
          print line
        }
      }' "$gpu_series"
    echo '```'
  fi
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
  if ((gpu_trace)); then
    cp "$gpu_series" "$report_file.gpu.tsv"
    say "GPU process series: $report_file.gpu.tsv"
  fi
fi
if [[ $focused_saw != focused ]]; then
  die "the focused state failed: the page saw ${focused_saw:-nothing} through it, not focus alone, so its numbers aren't a focused window's. Run it again with the app's window in front and nothing taking focus."
fi
