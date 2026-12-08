#!/usr/bin/env bash
# The fleet shell's idle cost on macOS (docs/architecture.md §20): the real app on a PRIVATE tmux
# server with ten stand-in agents, on the Fleet screen with no terminal view open, measured while
# its window is focused, in the background (another app active, the window still showing) and
# hidden (the app hidden, as ⌘H does).
#
#   scripts/mac-fleet-idle.sh [--build] [--app <binary>] [--idle-seconds 120] [--report <file>]
#
#   --build          build the test build first, release profile, as the check build:
#                    `npm run tauri build -- --no-bundle --features terminal-drive
#                    --config src-tauri/tauri.check.conf.json`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature (no product build has the driver) and
#                    as the check build: any other is refused.
#   --idle-seconds S how long each sample lasts (default 120: four 30 s timer periods)
#   --report <file>  also write the report there
#
# It never touches the app's real data dir, rlx's fleet server (asq), rlx or ~/.rlx. The app is
# the check build, rlx-check (studio.aisquare.rlx.check, scripts/lib/check-identity.sh), never
# rlx itself, and its dashboards store is the run's temp dir (RLXAPP_DASHBOARDS_DIR). It starts
# its own server, `tmux -L rlxapp-test-<random> -f /dev/null`, points the app at it
# (RLXAPP_TMUX_SOCKET: the server's session is the sidebar's one project; rlx isn't asked for
# agents), and kills that server and its temp dir when it ends, however it ends. The app runs
# with a stand-in rlx first on its PATH and no login shell (SHELL empty), so what it still asks
# rlx (fleet.host) goes to the stand-in, never to the real rlx and the owner's rlx home. The driver (scripts/lib/fleet-idle-drive.js)
# makes storage writes no-ops, so the run changes no settings on this device, and logs the fleet
# calls the UI made in each state. It refuses to run while an rlx-check is running (rlx itself
# may run: the check build is a separate app).
#
# The states come in this order: focused (as launched), hidden (the app hidden), background (the
# app unhidden without being activated). The report says what the page itself saw in each.
#
# Measures (MB = 10^6 bytes), as scripts/mac-terminal-check.sh does:
#   CPU     ps cputime over the sample, as % of one core: the app, its WebKit processes, its tmux
#           control clients (the fleet watcher), and the private tmux server.
#   memory  phys_footprint (footprint(1)) of the app, its WebKit processes and its clients.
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
idle=120
report_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --report) report_file=$2; shift ;;
    *) echo "fleet-idle: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf 'fleet-idle: %s\n' "$*"; }
die() { printf 'fleet-idle: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || { echo "fleet-idle: macOS only" >&2; exit 2; }
TMUX_BIN=$(command -v tmux) || { echo "fleet-idle: tmux not found" >&2; exit 2; }
if [[ -n "$(app_running "$CHECK_ID" "$CHECK_NAME")" ]]; then
  echo "fleet-idle: an $CHECK_NAME is running; quit it first (this never touches a running app)" >&2
  exit 2
fi

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive --config "$CHECK_CONFIG"
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"
require_check_app fleet-idle "$app"

readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
work=$(mktemp -d -t rlxapp-fleet-idle)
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

T new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 1"
for i in 2 3 4 5 6 7 8 9 10; do
  T new-window -d -t asq-demo -n "agent-$i" "bash '$DEMO' $i"
done
socket_path=$(T display-message -p '#{socket_path}')
server_pid=$(T display-message -p '#{pid}')
say "private server $SERVER (pid $server_pid): $(T list-panes -a | wc -l | tr -d ' ') panes"

stand_in_rlx "$work/bin"
start_check_app "$app" "$work/app.log" -u TMUX -u TMUX_PANE \
  SHELL= PATH="$work/bin:$PATH" \
  RLXAPP_STARTUP_PROBE="$work/probe.txt" \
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
grep -q "^ready idle " "$notes" || die "the fleet sidebar never showed"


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
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$state" "$t0" "$t1" "$(pct "$a0" "$a1")" "$(pct "$w0" "$w1")" \
    "$(pct "$c0" "$c1")" "$(pct "$s0" "$s1")" "$total" "$(mb "$mem")" "$(clients | wc -w | tr -d ' ')" >>"$samples"
  say "$state: total ${total}% of a core, $(mb "$mem") MB"
}

sleep 5 # start-up work settles
sample focused
# Hidden, as ⌘H does: macOS then activates another app.
check_app_do "$app_pid" "$app" hide
sample hidden
# Shown again without being activated: the window shows while another app stays active.
# (macOS won't let a script activate another app over this one, so this is how it gets there.)
check_app_do "$app_pid" "$app" unhide
sample background

: >"$notes.report"
for _ in $(seq 1 120); do grep -qx done "$notes" && break; sleep 0.25; done
log=$(sed -n 's/^result log //p' "$notes")
[[ -n "$log" ]] || die "the driver sent no log"
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
say "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

report() {
  echo "Idle, the Fleet screen with no terminal view open, ten stand-in agents on a private server; ${idle} s per state."
  echo "$(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion). CPU in % of one core; memory = app + WebKit + clients."
  echo
  node -e '
    const fs = require("fs");
    const log = JSON.parse(process.argv[1]);
    const rows = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split("\t"));
    console.log("| State | Page saw | App % | WebKit % | Watcher client % | tmux server % | Total % | Memory MB | Clients | fleet_read calls (timed) | Other IPC calls |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|");
    for (const [state, t0, t1, app, web, cli, srv, total, mem, clients] of rows) {
      const inside = log.filter((e) => e.at >= Number(t0) && e.at <= Number(t1));
      const before = log.filter((e) => e.at < Number(t0)).at(-1);
      const seen = [...new Set([before?.presence, ...inside.map((e) => e.presence)].filter(Boolean))].join(", ");
      const reads = inside.filter((e) => e.what.startsWith("fleet_read"));
      const timed = reads.filter((e) => e.what.includes("\"ifActive\":true"));
      const ipc = inside.filter((e) => e.what.startsWith("ipc ")).length;
      console.log(`| ${state} | ${seen} | ${app} | ${web} | ${cli} | ${srv} | ${total} | ${mem} | ${clients} | ${reads.length} (${timed.length}) | ${ipc} |`);
    }
    // Every fleet call and change of state, in seconds from the start of the first sample.
    const start = Number(rows[0][1]);
    const calls = log
      .filter((e) => e.at >= start && !e.what.startsWith("ipc "))
      .map((e) => `${((e.at - start) / 1000).toFixed(0)} s ${e.what} [${e.presence}]`);
    console.log("");
    console.log("Fleet calls and the changes of state the page saw, from the start of the first sample:");
    console.log("");
    for (const line of calls) console.log(`- ${line}`);
  ' "$log" "$samples"
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
fi
