#!/usr/bin/env bash
# macOS check of Developer › Terminals in the real app, on a PRIVATE tmux server: idle CPU and
# memory with 0, 1 and 10 views open (the shown one focused, then not), keystroke latency,
# window-only shots in the dark and light themes, and the server and its panes surviving the
# app's quit.
#
#   scripts/mac-terminal-check.sh [--build] [--app <binary>] [--idle-seconds 30] [--no-measure]
#                                 [--shots <dir>] [--report <file>]
#
#   --build          build the test build first, release profile:
#                    `npm run tauri build -- --no-bundle --features terminal-drive`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature: no product build has the driver.
#   --idle-seconds S how long each idle CPU sample lasts (default 30)
#   --no-measure     shots and the quit check only (CI)
#   --shots <dir>    where the PNGs go (default e2e/screenshots)
#   --report <file>  also write the report (tables, latency, quit check) there
#
# It never touches rlx's fleet server (asq) or ~/.rlx. It starts its own server,
# `tmux -L rlxapp-test-<random> -f /dev/null`, with ten stand-in agents
# (scripts/lib/terminal-demo-agent.sh), points the app at it (RLXAPP_TMUX_SOCKET), and kills
# that server and its temp dir when it ends, however it ends. The app runs under the startup
# probe (it opens past setup) and the driver (scripts/lib/terminal-drive.js) turns storage
# writes into no-ops, so the run changes no settings on this device. It refuses to run while
# any rlx is running.
#
# Measures (MB = 10^6 bytes):
#   CPU     each process's CPU time (ps cputime) over the idle window, as % of one core:
#           the app, its WebKit processes (`launchctl print pid/<app>`: WebContent, GPU,
#           Networking), its tmux control clients (the app's child processes), and the
#           private tmux server.
#   memory  phys_footprint (footprint(1)), as scripts/measure-budgets.sh measures idle RAM:
#           the app, its WebKit processes and its tmux control clients.
#   latency from a key entering xterm.js's input path to its echo reaching the page, and to
#           the next frame after it (scripts/lib/terminal-drive.js).
#
# Shots need Screen Recording for the app that runs this shell (`screencapture -l <window>`,
# the app's window only, never the full screen). Without it, the shots are skipped and said so.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
JXA="$ROOT/scripts/lib/mac-windows.js"
DEMO="$ROOT/scripts/lib/terminal-demo-agent.sh"
DRIVE="$ROOT/scripts/lib/terminal-drive.js"
BUNDLE_ID=studio.aisquare.rlx

build=0
app="$ROOT/src-tauri/target/release/rlxapp"
idle=30
measure=1
shots="$ROOT/e2e/screenshots"
report_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --no-measure) measure=0 ;;
    --shots) shots=$2; shift ;;
    --report) report_file=$2; shift ;;
    -h|--help) sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf 'terminal-check: %s\n' "$*"; }
die() { printf 'terminal-check: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || { echo "terminal-check: macOS only" >&2; exit 2; }
TMUX_BIN=$(command -v tmux) || { echo "terminal-check: tmux not found" >&2; exit 2; }
if lsappinfo list 2>/dev/null | grep -qF "bundleID=\"$BUNDLE_ID\""; then
  echo "terminal-check: an rlx is running; quit it first (this never touches a running rlx)" >&2
  exit 2
fi

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"

readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
work=$(mktemp -d -t rlxapp-terminal-check)
notes="$work/notes.txt"
: >"$notes"
socket_path=""
app_pid=""

# The private server only: -L names it, and the throwaway config keeps the user's out.
T() { env -u TMUX -u TMUX_PANE "$TMUX_BIN" -L "$SERVER" -f /dev/null "$@"; }

server_pid=""
cleanup() {
  [[ -n "$app_pid" ]] && kill "$app_pid" 2>/dev/null || true
  T kill-server 2>/dev/null || true
  # Only ever this run's own server: its command line names its private socket.
  if [[ -n "$server_pid" ]] && ps -o command= -p "$server_pid" 2>/dev/null | grep -qF -- "-L $SERVER "; then
    kill "$server_pid" 2>/dev/null || true
  fi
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
panes_before=$(T list-panes -a -F '#{pane_id} #{pane_pid} #{pane_dead}' | sort)
say "private server $SERVER (pid $server_pid): $(wc -l <<<"$panes_before" | tr -d ' ') panes"

env -u TMUX -u TMUX_PANE \
  RLXAPP_STARTUP_PROBE="$work/probe.txt" \
  RLXAPP_TMUX_SOCKET="$socket_path" \
  RLXAPP_TERMINAL_DRIVE="$DRIVE" \
  RLXAPP_TERMINAL_DRIVE_OUT="$notes" \
  "$app" >"$work/app.log" 2>&1 &
app_pid=$!
disown "$app_pid" # its end is checked below, not reported by the shell
say "app pid $app_pid"

wait_note() {
  local step=$1 limit=${2:-180}
  for _ in $(seq 1 $((limit * 4))); do
    grep -q "^error " "$notes" && die "driver: $(grep '^error ' "$notes" | head -1)"
    grep -qx "ready $step" "$notes" && return 0
    kill -0 "$app_pid" 2>/dev/null || die "the app exited (log: $(tail -5 "$work/app.log"))"
    sleep 0.25
  done
  die "no '$step' from the driver within ${limit}s (its last notes: $(tail -3 "$notes" | tr '\n' ';'))"
}
go() { : >"$notes.$1"; }

seconds() { # ps cputime ([[h:]m:]s.cc) as seconds
  awk -F: '{ s = 0; for (i = 1; i <= NF; i++) s = s * 60 + $i; printf "%.2f", s }'
}
cpu_of() { # summed CPU seconds of the given pids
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
pct() { awk -v a="$1" -v b="$2" -v s="$idle" 'BEGIN { printf "%.1f", (b - a) / s * 100 }'; }
mb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1e6 }'; }

table="$work/table.md"
{
  echo "| Views open | App % | WebKit % | tmux clients % | tmux server % | Total % | Memory MB (app + WebKit + clients) | Control clients |"
  echo "|---|---|---|---|---|---|---|---|"
} >"$table"

sample() {
  local views=$1 step=$2 h c a0 w0 c0 s0 a1 w1 c1 s1 total mem
  [[ "$(sed -n "s/^window $step //p" "$notes" | tail -1)" == covered ]] && views+=" (window covered)"
  sleep 15 # start-up work, and the views' first frames, settle
  h=$(helpers | xargs)
  c=$(clients | xargs)
  # shellcheck disable=SC2086
  { a0=$(cpu_of "$app_pid"); w0=$(cpu_of $h); c0=$(cpu_of $c); s0=$(cpu_of "$server_pid"); }
  sleep "$idle"
  # shellcheck disable=SC2086
  { a1=$(cpu_of "$app_pid"); w1=$(cpu_of $h); c1=$(cpu_of $c); s1=$(cpu_of "$server_pid"); }
  total=$(awk -v a="$a0" -v b="$a1" -v c="$w0" -v d="$w1" -v e="$c0" -v f="$c1" -v g="$s0" -v k="$s1" -v s="$idle" \
    'BEGIN { printf "%.1f", ((b - a) + (d - c) + (f - e) + (k - g)) / s * 100 }')
  # shellcheck disable=SC2086
  mem=$(footprint_of "$app_pid" $h $c)
  printf '| %s | %s | %s | %s | %s | %s | %s | %s |\n' "$views" "$(pct "$a0" "$a1")" "$(pct "$w0" "$w1")" \
    "$(pct "$c0" "$c1")" "$(pct "$s0" "$s1")" "$total" "$(mb "$mem")" "$(wc -w <<<"$c" | tr -d ' ')" >>"$table"
  say "views $views: $(tail -1 "$table")"
}

shoot() {
  local theme=$1 pre id out
  pre=$(osascript -l JavaScript "$JXA" preflight $$)
  if [[ "$pre" != *'"screenRecording":true'* ]]; then
    say "shot $theme: skipped, no Screen Recording for the app running this shell ($pre)"
    return 0
  fi
  id=$(osascript -l JavaScript "$JXA" windows "$app_pid" | node -e '
    const ws = JSON.parse(require("fs").readFileSync(0, "utf8")).filter((w) => w.onScreen && w.layer === 0);
    ws.sort((a, b) => b.width * b.height - a.width * a.height);
    console.log(ws.length ? ws[0].id : "");')
  [[ -n "$id" ]] || { say "shot $theme: no on-screen window"; return 0; }
  mkdir -p "$shots"
  out="$shots/macos-terminals--$theme.png"
  if screencapture -l "$id" -o -x "$out" && [[ -s "$out" ]]; then
    say "shot $theme: $out"
  else
    rm -f "$out"
    say "shot $theme: macOS refused the window capture"
  fi
}

wait_note views-0
((measure)) && sample 0 views-0
go go-1
wait_note views-1
((measure)) && sample "1, focused" views-1
go go-10
wait_note views-10
((measure)) && sample "10, the shown one focused" views-10
go go-unfocused
wait_note views-10-unfocused
((measure)) && sample "10, focus out (F12)" views-10-unfocused
go go-latency
for shot in dark dark-dom light light-dom; do
  wait_note "shot-$shot"
  shoot "$shot"
  go "go-after-$shot"
done
for _ in $(seq 1 40); do grep -qx done "$notes" && break; sleep 0.25; done

# Quit: the app goes (as Cmd+Q or a crash would end it), the server and every pane stay.
kill -TERM "$app_pid" 2>/dev/null || true
for _ in $(seq 1 40); do kill -0 "$app_pid" 2>/dev/null || break; sleep 0.25; done
kill -0 "$app_pid" 2>/dev/null && die "the app didn't exit"
app_pid=""
sleep 1
panes_after=$(T list-panes -a -F '#{pane_id} #{pane_pid} #{pane_dead}' | sort)
left=$(T list-clients -F '#{client_pid}' | wc -l | tr -d ' ')
if [[ "$panes_after" == "$panes_before" && "$left" == 0 ]]; then
  say "PASS quit: the server and its $(wc -l <<<"$panes_after" | tr -d ' ') panes are untouched; no client left attached"
else
  die "FAIL quit: panes before/after differ or $left clients remain"
fi

report() {
  if ((measure)); then
    echo "Idle CPU over ${idle} s (% of one core) and memory, $(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion):"
    echo
    cat "$table"
    echo
  fi
  local latency
  latency=$(sed -n 's/^result latency //p' "$notes")
  [[ -n "$latency" ]] && node -e '
    const r = JSON.parse(process.argv[1]);
    const frame = r.frame
      ? `next frame (${r.frames} of ${r.keys}) median ${r.frame.median}, p95 ${r.frame.p95}, max ${r.frame.max}`
      : "no frames drawn (the window was covered)";
    console.log(`Keystroke latency, ${r.keys} keys (ms): echo in the page median ${r.echo.median}, p95 ${r.echo.p95}, max ${r.echo.max}; ${frame}`);
  ' "$latency"
  echo
  echo "Quit: the server and its panes untouched, no client left attached."
  sed -n 's/^diagnose \([a-z-]*\) /The shown view before the \1 shot (sizes, readPixels after an echo, CSP): /p' "$notes"
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
fi
