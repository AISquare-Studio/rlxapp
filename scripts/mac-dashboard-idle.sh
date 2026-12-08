#!/usr/bin/env bash
# A dashboard's idle cost on macOS (docs/architecture.md §5, the CPU rule): the real app showing
# the dashboard "Main" with a clock, a running timer and a running stopwatch, measured while its
# window is focused, hidden (as ⌘H does) and in the background (showing, another app active).
# Targets: at most 1% of a core while it shows, 0.3% while hidden.
#
#   scripts/mac-dashboard-idle.sh [--build] [--app <binary>] [--tiles time|paused|none] [--idle-seconds 120] [--report <file>]
#
#   --build          build the test build first, release profile, as the check build:
#                    `npm run tauri build -- --no-bundle --features terminal-drive
#                    --config src-tauri/tauri.check.conf.json`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature (no product build has the driver, nor
#                    RLXAPP_DASHBOARDS_DIR) and as the check build: any other is refused.
#   --tiles T        time (default): the clock, the running timer and stopwatch; paused: the same
#                    tiles with the timer and stopwatch paused (what the once-a-second repaint
#                    costs); none: an empty Main, the same app's baseline
#   --idle-seconds S how long each sample lasts (default 120)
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
# core, for the app, its WebKit processes, its tmux control clients and the private server; and
# memory as phys_footprint of the app, its WebKit processes and its clients (MB = 10^6 bytes).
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
report_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --tiles) tiles=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --report) report_file=$2; shift ;;
    *) echo "dashboard-idle: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[[ $tiles == time || $tiles == paused || $tiles == none ]] || { echo "dashboard-idle: --tiles is time, paused or none" >&2; exit 2; }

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

# The store: Main with the tiles, already migrated, the timer and stopwatch running from now (or
# paused, part way).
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
helpers() {
  launchctl print "pid/$app_pid" | awk '
    /^\tservices = \{/ { inside = 1; next }
    inside && /^\t\}/ { inside = 0 }
    inside && $1 > 0 && $3 ~ /^com\.apple\.WebKit\./ { print $1 }'
}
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
sample() {
  local state=$1 h c a0 w0 c0 s0 a1 w1 c1 s1 t0 t1 total mem
  pause 10 # the change of state settles
  h=$(helpers | xargs)
  c=$(clients | xargs)
  t0=$(now_ms)
  # shellcheck disable=SC2086
  { a0=$(cpu_of "$app_pid"); w0=$(cpu_of $h); c0=$(cpu_of $c); s0=$(cpu_of "$server_pid"); }
  pause "$idle"
  # shellcheck disable=SC2086
  { a1=$(cpu_of "$app_pid"); w1=$(cpu_of $h); c1=$(cpu_of $c); s1=$(cpu_of "$server_pid"); }
  t1=$(now_ms)
  total=$(awk -v a="$a0" -v b="$a1" -v c="$w0" -v d="$w1" -v e="$c0" -v f="$c1" -v g="$s0" -v k="$s1" -v s="$idle" \
    'BEGIN { printf "%.2f", ((b - a) + (d - c) + (f - e) + (k - g)) / s * 100 }')
  # shellcheck disable=SC2086
  mem=$(footprint_of "$app_pid" $h $(clients | xargs))
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$state" "$t0" "$t1" "$(pct "$a0" "$a1")" "$(pct "$w0" "$w1")" \
    "$(pct "$c0" "$c1")" "$(pct "$s0" "$s1")" "$total" "$(mb "$mem")" >>"$samples"
  say "$state: total ${total}% of a core, $(mb "$mem") MB"
}

sleep 5 # start-up work settles
sample focused
check_app_do "$app_pid" "$app" hide
sample hidden
check_app_do "$app_pid" "$app" unhide
sample background

: >"$notes.report"
for _ in $(seq 1 120); do grep -qx done "$notes" && break; sleep 0.25; done
log=$(sed -n 's/^result log //p' "$notes")
[[ -n "$log" ]] || die "the driver sent no log"
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
say "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

report() {
  echo "Idle on the dashboard Main with $(sed -n 's/^ready idle //p' "$notes") tiles (--tiles $tiles), one quiet stand-in agent on a private server; ${idle} s per state."
  echo "$(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion). CPU in % of one core; memory = app + WebKit + clients."
  echo
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    const rows = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split("\t"));
    console.log("| State | Page saw | App % | WebKit % | Watcher client % | tmux server % | Total % | Memory MB | Tile repaints | IPC calls |");
    console.log("|---|---|---|---|---|---|---|---|---|---|");
    for (const [state, t0, t1, app, web, cli, srv, total, mem] of rows) {
      const inside = log.filter((e) => e.at >= Number(t0) && e.at <= Number(t1));
      const before = log.filter((e) => e.at < Number(t0)).at(-1);
      const seen = [...new Set([before?.presence, ...inside.map((e) => e.presence)].filter(Boolean))].join(", ");
      const repaints = inside.filter((e) => e.what === "repaint").length;
      const ipc = inside.filter((e) => e.what.startsWith("ipc "));
      const kinds = [...new Set(ipc.map((e) => e.what.slice(4)))].join(", ");
      console.log(`| ${state} | ${seen} | ${app} | ${web} | ${cli} | ${srv} | ${total} | ${mem} | ${repaints} | ${ipc.length}${kinds ? ` (${kinds})` : ""} |`);
    }
  ' "$log" "$samples"
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
fi
