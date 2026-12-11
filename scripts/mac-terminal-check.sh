#!/usr/bin/env bash
# macOS check of the fleet shell's terminals in the real app, on a PRIVATE tmux server: idle CPU and
# memory with 0, 1 and 10 views open (the shown one focused, then not), keystroke latency,
# window-only shots in the dark and light themes, and the server and its panes surviving the
# app's quit.
#
#   scripts/mac-terminal-check.sh [--build] [--app <binary>] [--idle-seconds 30] [--no-measure]
#                                 [--shots <dir>] [--report <file>] [--rlxd <binary>]
#
#   --build          build the test build first, release profile, as the check build:
#                    `npm run tauri build -- --no-bundle --features terminal-drive
#                    --config src-tauri/tauri.check.conf.json`
#   --app <binary>   the test build to run (default src-tauri/target/release/rlxapp). It must be
#                    built with the terminal-drive feature (no product build has the driver) and
#                    as the check build: any other is refused.
#   --idle-seconds S how long each idle CPU sample lasts (default 30)
#   --no-measure     shots and the quit check only (CI)
#   --shots <dir>    where the PNGs go (default e2e/screenshots)
#   --report <file>  also write the report (tables, latency, quit check) there
#   --rlxd <binary>  then the rlxd part: one rlxd view against one tmux view (below), with this
#                    rlxd (built from rlx at the rev src-tauri/Cargo.toml pins rlxd-client to)
#
# It never touches the app's real data dir, rlx's fleet server (asq) or ~/.rlx. The app is the
# check build, rlx-check (studio.aisquare.rlx.check, scripts/lib/check-identity.sh), never rlx
# itself, and its dashboards store is the run's temp dir (RLXAPP_DASHBOARDS_DIR). It starts its
# own server, `tmux -L rlxapp-test-<random> -f /dev/null`, with ten stand-in agents
# (scripts/lib/terminal-demo-agent.sh), points the app at it (RLXAPP_TMUX_SOCKET), and kills
# that server and its temp dir when it ends, however it ends. The app runs with a stand-in rlx
# first on its PATH and no login shell (SHELL empty), so what it still asks rlx (fleet.host) goes
# to the stand-in, never to the real rlx and the owner's rlx home. It runs under the startup
# probe (it opens past setup) and the driver (scripts/lib/terminal-drive.js) turns storage
# writes into no-ops, so the run changes no settings on this device. It refuses to run while an
# rlx-check is running, bundled or bare, from any tree (rlx itself may run: the check build is a
# separate app).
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
# The rlxd part (--rlxd) runs the app again, in fleet mode, over throwaway stand-ins only: its
# own rlxd on a temp home (RLX_HOME=/tmp/rlxapp-rlxd.*, rlxd started and stopped by this script,
# with one PTY running the stand-in agent), its own tmux server named asq (rlx's fleet name)
# under a temp TMUX_TMPDIR, and a stand-in rlx first on PATH whose fleet lists agent-1 (that
# server's pane) and agent-pty (that PTY). SHELL is empty, so the app reads no login shell and
# sees only these. A check build reaches a fleet only where it is told: RLXAPP_TMUX_SOCKET names
# that server by its socket's path, and RLXAPP_TMUX_FLEET=1 says it is a fleet's (rlx names its
# agents, and rlxd is RLX_HOME's). It measures idle CPU and memory with no view, agent-1's view alone and
# agent-pty's alone (the server columns are tmux's and rlxd's), shoots agent-pty's view in both
# themes, and checks that the app's quit leaves rlxd and its PTY running, with no tui client.
# It checks the lazy connection too: with the agent list shown and no rlxd view open, rlxd has
# no tui client; with agent-pty's view open, two (its stream and the request connection).
#
# Shots need Screen Recording for the app that runs this shell (`screencapture -l <window>`,
# the app's window only, never the full screen). Without it, the shots are skipped and said so.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
JXA="$ROOT/scripts/lib/mac-windows.js"
DEMO="$ROOT/scripts/lib/terminal-demo-agent.sh"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
DRIVE="$ROOT/scripts/lib/terminal-drive.js"

build=0
app="$ROOT/src-tauri/target/release/rlxapp"
idle=30
measure=1
shots="$ROOT/e2e/screenshots"
report_file=""
rlxd_bin=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) build=1 ;;
    --app) app=$2; shift ;;
    --idle-seconds) idle=$2; shift ;;
    --no-measure) measure=0 ;;
    --shots) shots=$2; shift ;;
    --report) report_file=$2; shift ;;
    --rlxd) rlxd_bin=$2; shift ;;
    -h|--help) awk 'NR > 1 { if (!/^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf 'terminal-check: %s\n' "$*"; }
die() { printf 'terminal-check: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || { echo "terminal-check: macOS only" >&2; exit 2; }
TMUX_BIN=$(command -v tmux) || { echo "terminal-check: tmux not found" >&2; exit 2; }
refuse_running_check terminal-check

if ((build)); then
  npm run tauri build -- --no-bundle --features terminal-drive --config "$CHECK_CONFIG"
fi
[[ -x "$app" ]] || die "no test build at $app (run with --build)"
require_check_app terminal-check "$app"
[[ -z "$rlxd_bin" || -x "$rlxd_bin" ]] || die "no rlxd at $rlxd_bin"

readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
# What the cleanup reads, each set before it is trapped (set -u); the run's work dir is made only
# once it is (below), so no exit leaves it behind.
work=""
socket_path=""
app_pid=""
server_pid=""

# The private server only: -L names it, and the throwaway config keeps the user's out.
T() { run_test_tool tmux "$TMUX_BIN" -u TMUX -u TMUX_PANE -- -L "$SERVER" -f /dev/null "$@"; }

# The rlxd part's own: an rlxd on a temp home, and a tmux server named asq under a temp
# TMUX_TMPDIR, where the app looks for it. The script reaches it by its socket's path there.
# Each refuses to run without its temp folder, so neither can reach a real one.
rlxd_home=""
tmux_dir=""
R() {
  [[ "$rlxd_home" == /tmp/rlxapp-rlxd.* ]] || die "no private rlxd home"
  run_test_tool rlxd "$rlxd_bin" -u AISQUARE_HOME RLX_HOME="$rlxd_home" RLXD_RLX_BIN="$rlxd_home/no-rlx" RLXD_CLAUDE_BIN="$rlxd_home/no-claude" -- "$@"
}
T2() {
  [[ "$tmux_dir" == /tmp/rlxapp-tmux.* ]] || die "no private TMUX_TMPDIR"
  run_test_tool tmux "$TMUX_BIN" -u TMUX -u TMUX_PANE TMUX_TMPDIR="$tmux_dir" -- -S "$tmux_dir/tmux-$UID/asq" -f /dev/null "$@"
}

# The cleanup: each step through cleanup_step (the lib), so one that fails, or that a refusal
# ends, is reported and the rest still run; each removal through the lib's removers, which refuse
# any path but this run's own. An rlxd or a server that never started, or has gone already, isn't
# a failure. rlxd's stop gets 10 s (run_test_tool's TEST_TOOL_SECONDS, then SIGTERM and SIGKILL):
# one still running then fails the step, as rlxd may still run. Its output is dropped, not its
# stderr: a refusal of the call says there why the step ended.
stop_rlxd() {
  local stopped=0
  TEST_TOOL_SECONDS=10 R stop >/dev/null || stopped=$?
  if ((stopped == 124)); then
    echo "terminal-check: rlxd's stop on $rlxd_home didn't end within 10 s, so rlxd may still run." >&2
    return 1
  fi
}
end_fleet_server() { T2 kill-server 2>/dev/null || true; }
end_server() { T kill-server 2>/dev/null || true; }
cleanup() {
  # The run's status, as the EXIT trap came: a step that fails turns a pass into 1 (end_cleanup).
  local run_status=$?
  # The app only while its pid still runs it: once it has exited, the pid may be another's.
  cleanup_step stop_check_app "$app_pid" "$app"
  if [[ -n "$rlxd_home" ]]; then
    cleanup_step stop_rlxd
    cleanup_step remove_private_dir "$rlxd_home" rlxapp-rlxd
  fi
  if [[ -n "$tmux_dir" ]]; then
    cleanup_step end_fleet_server
    cleanup_step remove_private_dir "$tmux_dir" rlxapp-tmux
  fi
  cleanup_step end_server
  # Only ever this run's own server: its command line names its private socket.
  cleanup_step end_test_server "$server_pid" "$SERVER"
  cleanup_step remove_test_socket "$socket_path"
  cleanup_step remove_private_dir "$work" rlxapp-terminal-check
  end_cleanup "$run_status"
}
trap cleanup EXIT
work=$(mktemp -d -t rlxapp-terminal-check)
notes="$work/notes.txt"
: >"$notes"

T new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 1"
for i in 2 3 4 5 6 7 8 9 10; do
  T new-window -d -t asq-demo -n "agent-$i" "bash '$DEMO' $i"
done
socket_path=$(T display-message -p '#{socket_path}')
server_pid=$(T display-message -p '#{pid}')
panes_before=$(T list-panes -a -F '#{pane_id} #{pane_pid} #{pane_dead}' | sort)
say "private server $SERVER (pid $server_pid): $(wc -l <<<"$panes_before" | tr -d ' ') panes"

stand_in_rlx "$work/bin"
start_check_app "$app" "$work/app.log" -u TMUX -u TMUX_PANE \
  SHELL= PATH="$work/bin:$PATH" \
  RLXAPP_STARTUP_PROBE="$work/probe.txt" \
  RLXAPP_TMUX_SOCKET="$socket_path" \
  RLXAPP_DASHBOARDS_DIR="$work/dashboards" \
  RLXAPP_TERMINAL_DRIVE="$DRIVE" \
  RLXAPP_TERMINAL_DRIVE_OUT="$notes"
app_pid=$CHECK_APP_PID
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
  pause 15 # start-up work, and the views' first frames, settle
  h=$(helpers | xargs)
  c=$(clients | xargs)
  # shellcheck disable=SC2086
  { a0=$(cpu_of "$app_pid"); w0=$(cpu_of $h); c0=$(cpu_of $c); s0=$(cpu_of "$server_pid"); }
  pause "$idle"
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

# Quit: the app quits as Cmd+Q does (rlx catches the SIGTERM: src-tauri/src/signals.rs); a crash
# or SIGKILL isn't exercised here. The server and every pane stay. The SIGTERM goes only while the
# pid still runs the app (end_check_app): one that already exited may have left its pid to another
# process.
ended=0
end_check_app "$app_pid" "$app" || ended=$?
((ended != 2)) || die "the app exited before the quit check (log: $(tail -5 "$work/app.log"))"
((ended == 0)) || die "the app didn't exit"
app_pid=""
sleep 1
panes_after=$(T list-panes -a -F '#{pane_id} #{pane_pid} #{pane_dead}' | sort)
left=$(T list-clients -F '#{client_pid}' | wc -l | tr -d ' ')
if [[ "$panes_after" == "$panes_before" && "$left" == 0 ]]; then
  say "PASS quit: the server and its $(wc -l <<<"$panes_after" | tr -d ' ') panes are untouched; no client left attached"
else
  die "FAIL quit: panes before/after differ or $left clients remain"
fi
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
say "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

# The rlxd part (--rlxd): see the header. One view at a time, so each sample is one view's cost.
json() { node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); const at = process.argv[1].split(".").reduce((o, k) => o?.[k], v); if (at === undefined) process.exit(1); console.log(typeof at === "object" ? JSON.stringify(at) : at);' "$1"; }
rlxd_table="$work/rlxd-table.md"
rlxd_sample() {
  local view=$1 h c a0 w0 c0 t0 r0 a1 w1 c1 t1 r1 total mem
  pause 15
  h=$(helpers | xargs)
  c=$(clients | xargs)
  # shellcheck disable=SC2086
  { a0=$(cpu_of "$app_pid"); w0=$(cpu_of $h); c0=$(cpu_of $c); t0=$(cpu_of "$tmux_server"); r0=$(cpu_of "$rlxd_pid"); }
  pause "$idle"
  # shellcheck disable=SC2086
  { a1=$(cpu_of "$app_pid"); w1=$(cpu_of $h); c1=$(cpu_of $c); t1=$(cpu_of "$tmux_server"); r1=$(cpu_of "$rlxd_pid"); }
  total=$(awk -v a="$a0" -v b="$a1" -v c="$w0" -v d="$w1" -v e="$c0" -v f="$c1" -v g="$t0" -v k="$t1" -v m="$r0" -v n="$r1" -v s="$idle" \
    'BEGIN { printf "%.1f", ((b - a) + (d - c) + (f - e) + (k - g) + (n - m)) / s * 100 }')
  # shellcheck disable=SC2086
  mem=$(footprint_of "$app_pid" $h $c)
  printf '| %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' "$view" "$(pct "$a0" "$a1")" "$(pct "$w0" "$w1")" \
    "$(pct "$c0" "$c1")" "$(pct "$t0" "$t1")" "$(pct "$r0" "$r1")" "$total" "$(mb "$mem")" \
    "$(mb "$(footprint_of "$tmux_server")")" "$(mb "$(footprint_of "$rlxd_pid")")" "$(R status --json | json data.clients.tui)" >>"$rlxd_table"
  say "rlxd part, $view: $(tail -1 "$rlxd_table")"
}
# Whether the private asq server has $1 view clients within 5 s (a closed view's detaches). A view
# attaches with pause-after; the fleet shell's watcher, also a client there, doesn't.
asq_clients() {
  for _ in $(seq 1 20); do
    [[ "$(T2 list-clients -F '#{client_flags}' | grep -c 'pause-after=' || true)" == "$1" ]] && return 0
    sleep 0.25
  done
  return 1
}
rlxd_ptys() { R call pty.list | json data.ptys | node -e 'for (const p of JSON.parse(require("fs").readFileSync(0, "utf8"))) console.log(p.pty_id, p.pid, p.exited)' | sort; }

rlxd_part() {
  rlxd_home=$(mktemp -d /tmp/rlxapp-rlxd.XXXXXX)
  tmux_dir=$(mktemp -d /tmp/rlxapp-tmux.XXXXXX)
  # Where tmux -L asq looks under that TMUX_TMPDIR; tmux makes it only for -L, not for -S.
  mkdir -m 700 "$tmux_dir/tmux-$UID"
  local bin="$work/bin-rlxd" listing="$work/listing.json" drive="$work/drive-rlxd.js" pty pane ptys_before ptys_after
  # The fleet server, by its socket's path: where the app is told its fleet is (RLXAPP_TMUX_SOCKET).
  local fleet_socket="$tmux_dir/tmux-$UID/asq"
  R serve --detach >/dev/null || die "rlxd serve on its temp home failed"
  rlxd_pid=$(R status --json | json data.pid)
  pty=$(R call pty.spawn "$(node -e 'console.log(JSON.stringify({ argv: ["bash", process.argv[1], "1"], cols: 100, rows: 30, label: "agent-pty" }))' "$DEMO")" | json data.pty_id)
  T2 new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 1"
  tmux_server=$(T2 display-message -p '#{pid}')
  [[ "$(T2 display-message -p '#{socket_path}')" == "$fleet_socket" ]] || die "the rlxd part's tmux isn't under its temp TMUX_TMPDIR"
  pane=$(T2 display-message -p -t asq-demo:agent-1 '#{pane_id}')
  ptys_before=$(rlxd_ptys)
  say "rlxd part: private rlxd (pid $rlxd_pid) with PTY $pty, private asq server (pid $tmux_server) with pane $pane"

  # The stand-in rlx: one project, whose fleet is agent-1 in tmux and agent-pty on rlxd, every
  # key of rlx 0.11.0's pinned shape, the other host's null. agent-1's socket_path is the
  # server's, as rlx records the socket an agent was spawned on. It logs each call to rlx-calls.
  mkdir -p "$bin"
  node -e '
    const [pane, pty, socket] = process.argv.slice(1);
    const row = (label, host, tmux, ptyId) => ({
      agent: { id: `agt_${label}`, project_id: "prj_check", label, role: "coder", tmux_socket: tmux ? "asq" : null,
               pane_id: tmux, socket_path: tmux ? socket : null, pty_id: ptyId, cwd: "/work/demo-app", created_at: "2026-12-07T10:00:00Z", ended_at: null },
      state: "live", host, tmux_session: tmux ? "asq-demo" : null, socket_at: null, held: false,
    });
    console.log(JSON.stringify({ project: { id: "prj_check" }, name: "demo-app", codename: "check", tmux_session: "asq-demo", spawn_host: "rlxd",
      agents: [row("agent-1", "tmux", pane, null), row("agent-pty", "rlxd", null, pty)] }));
  ' "$pane" "$pty" "$fleet_socket" >"$listing"
  printf '#!/bin/sh\n# The check'"'"'s stand-in rlx (scripts/mac-terminal-check.sh --rlxd).\necho "$*" >>"%s/rlx-calls"\ncase "$2" in project) echo '"'"'[{"id": "prj_check", "codename": "check", "name": "demo-app"}]'"'"' ;; *) cat '"'"'%s'"'"' ;; esac\n' "$bin" "$listing" >"$bin/rlx"
  chmod +x "$bin/rlx"
  { echo 'window["__rlxDriveMode"] = "rlxd";'; cat "$DRIVE"; } >"$drive"

  notes="$work/notes-rlxd.txt"
  : >"$notes"
  start_check_app "$app" "$work/app-rlxd.log" -u TMUX -u TMUX_PANE -u AISQUARE_HOME \
    SHELL= PATH="$bin:$PATH" RLX_HOME="$rlxd_home" TMUX_TMPDIR="$tmux_dir" \
    RLXAPP_TMUX_SOCKET="$fleet_socket" RLXAPP_TMUX_FLEET=1 \
    RLXAPP_STARTUP_PROBE="$work/probe-rlxd.txt" \
    RLXAPP_DASHBOARDS_DIR="$work/dashboards-rlxd" \
    RLXAPP_TERMINAL_DRIVE="$drive" \
    RLXAPP_TERMINAL_DRIVE_OUT="$notes"
  app_pid=$CHECK_APP_PID
  disown "$app_pid"
  say "rlxd part: app pid $app_pid"

  {
    echo "| View shown | App % | WebKit % | tmux clients % | tmux server % | rlxd % | Total % | Memory MB (app + WebKit + clients) | tmux server MB | rlxd MB | rlxd tui connections |"
    echo "|---|---|---|---|---|---|---|---|---|---|---|"
  } >"$rlxd_table"
  wait_note rlxd-views-0
  tui_is 0 "the agent list is shown (agent-pty in it) with no view open"
  ((measure)) && rlxd_sample "none"
  go go-tmux
  wait_note rlxd-tmux
  asq_clients 1 || die "agent-1's view isn't on the private asq server"
  ((measure)) && rlxd_sample "agent-1 (tmux), focused"
  go go-rlxd
  wait_note rlxd-rlxd
  asq_clients 0 || die "closing agent-1's view left its tmux client"
  tui_is 2 "agent-pty's view is open (its stream and the request connection)"
  ((measure)) && rlxd_sample "agent-pty (rlxd), focused"
  go go-shots
  for shot in rlxd-dark rlxd-light; do
    wait_note "shot-$shot"
    shoot "$shot"
    go "go-after-$shot"
  done
  for _ in $(seq 1 40); do grep -qx done "$notes" && break; sleep 0.25; done

  # As the tmux part's quit: the app quits as Cmd+Q does (no crash or SIGKILL here), and the
  # SIGTERM goes only while the pid still runs the app.
  local ended=0
  end_check_app "$app_pid" "$app" || ended=$?
  ((ended != 2)) || die "the app exited before the quit check (log: $(tail -5 "$work/app-rlxd.log"))"
  ((ended == 0)) || die "the app didn't exit"
  app_pid=""
  sleep 1
  ptys_after=$(rlxd_ptys)
  local tui still
  tui=$(R status --json | json data.clients.tui)
  still=$(R status --json | json data.pid)
  if [[ "$ptys_after" == "$ptys_before" && "$tui" == 0 && "$still" == "$rlxd_pid" ]]; then
    say "PASS rlxd quit: rlxd (pid $rlxd_pid) and its PTY run on, same pid, not exited; no tui connection left"
  else
    die "FAIL rlxd quit: PTYs before/after differ, $tui tui connections remain, or rlxd's pid is $still (was $rlxd_pid)"
  fi
  local calls
  calls=$(sort "$bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
  say "rlxd part: rlx calls, each answered by its stand-in (never the real rlx): ${calls:-none}"
}
# rlxd's tui connections come to `want` within 5 s (the lazy rule; rlxd counts a closed one
# gone once it reads the close), or the check fails.
tui_is() {
  local want="$1" when="$2" tui
  for _ in $(seq 1 20); do
    tui=$(R status --json | json data.clients.tui)
    [[ "$tui" == "$want" ]] && break
    sleep 0.25
  done
  [[ "$tui" == "$want" ]] || die "FAIL rlxd lazy: $tui tui connections, not $want, when $when"
  say "PASS rlxd lazy: $want tui connections when $when"
}
rlxd_pid=""
tmux_server=""
[[ -n "$rlxd_bin" ]] && rlxd_part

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
  if [[ -n "$rlxd_bin" ]]; then
    if ((measure)); then
      echo
      echo "The rlxd part: one view at a time, idle over ${idle} s (% of one core), in fleet mode over a private rlxd and a private asq server:"
      echo
      cat "$rlxd_table"
    fi
    echo
    echo "rlxd lazy: no tui connection with the agent list shown and no view open; two with agent-pty's view open."
    echo "rlxd quit: rlxd and its PTY run on (same pid, not exited), no tui connection left."
  fi
  sed -n 's/^diagnose \([a-z-]*\) /The shown view before the \1 shot (sizes, readPixels after an echo, CSP): /p' "$notes"
}
echo
report
if [[ -n "$report_file" ]]; then
  mkdir -p "$(dirname "$report_file")"
  report >"$report_file"
  say "report: $report_file"
fi
