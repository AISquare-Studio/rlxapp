#!/usr/bin/env bash
# A window-only capture of the built app on macOS, for CI (the macOS job) and the PR gallery:
# the main window with the native traffic lights over the app's own bar.
#
#   scripts/mac-window-shot.sh <rlx-check.app> <out.png>
#
# The bundle must be the check build, rlx-check (studio.aisquare.rlx.check: built with
# --config src-tauri/tauri.check.conf.json; scripts/lib/check-identity.sh), never rlx itself:
# any other is refused (exit 2) before anything is launched, so the owner's app data is never
# used. It launches the bundle the way Finder does, under the startup probe (the app opens on
# Developer, as every launch does), on a tmux socket no server listens on (RLXAPP_TMUX_SOCKET)
# and with a stand-in rlx first on its PATH and no login shell (SHELL empty), so it never runs
# rlx or attaches to rlx's fleet server. It waits for first paint, finds the main window's id
# with CGWindowList (scripts/lib/mac-windows.js), and captures ONLY that window with
# `screencapture -l <id>`. It never takes a full-screen capture, and it quits the app after.
#
# It never touches a running app of the bundle's identity: if one is running, bundled or bare,
# from any tree (scripts/lib/check-identity.sh, check_builds_running), it exits 2 before
# launching, with its pid and path.
#
# Exit codes: 0 the PNG is written; 3 macOS refused the capture (the process lacks Screen
# Recording; the preflight says which); 1 anything else (no window, no first paint).
set -euo pipefail

[[ $# -eq 2 ]] || { awk 'NR > 1 { if (!/^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[[ "$(uname -s)" == Darwin ]] || { echo "mac-window-shot: macOS only" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
JXA="$ROOT/scripts/lib/mac-windows.js"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
[[ -d "$1" ]] || { echo "mac-window-shot: no app bundle at $1" >&2; exit 2; }
app=$(cd "$1" && pwd -P)
out=$2
require_check_app mac-window-shot "$app"
# The bundle's binary, in capitals as no function's local is: the cleanup reads it, and may run
# inside a function (check-identity.sh).
BIN="$app/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")"

refuse_running_check mac-window-shot

echo "mac-window-shot: preflight $(osascript -l JavaScript "$JXA" preflight $$)"


# What the cleanup reads, each set before it is trapped (set -u); the run's work dir is made only
# once it is, so no exit leaves it behind. Each step goes through cleanup_step (the lib), so one
# that fails, or that a refusal ends, is reported and the rest still run; the removal through the
# lib's remover, which refuses any path but this run's own.
work=""
app_pid=""
cleanup() {
  # The run's status, as the EXIT trap came: a step that fails turns a pass into 1 (end_cleanup).
  local run_status=$?
  # The app only while its pid still runs it: once it has exited, the pid may be another's.
  cleanup_step stop_check_app "$app_pid" "$BIN"
  cleanup_step remove_private_dir "$work" rlx-shot
  end_cleanup "$run_status"
}
trap cleanup EXIT
work=$(mktemp -d -t rlx-shot)
probe="$work/probe.txt"

stand_in_rlx "$work/bin"
open_check_app "$app" -n -F --env "RLXAPP_STARTUP_PROBE=$probe" --env "RLXAPP_TMUX_SOCKET=$work/no-server" --env SHELL= --env "PATH=$work/bin:$PATH"
for _ in $(seq 1 80); do
  app_pid=$(check_app_pids "$BIN" | head -1)
  [[ -n "$app_pid" ]] && break
  sleep 0.25
done
[[ -n "$app_pid" ]] || { echo "mac-window-shot: rlx didn't start" >&2; exit 1; }
for _ in $(seq 1 120); do
  grep -q '^first_paint ' "$probe" 2>/dev/null && break
  sleep 0.25
done
grep -q '^first_paint ' "$probe" || { echo "mac-window-shot: no first paint within 30 s" >&2; exit 1; }
sleep 2 # the first screen settles

# The largest on-screen window at the normal layer: the main window.
id=$(osascript -l JavaScript "$JXA" windows "$app_pid" | node -e '
  const ws = JSON.parse(require("fs").readFileSync(0, "utf8")).filter((w) => w.onScreen && w.layer === 0);
  ws.sort((a, b) => b.width * b.height - a.width * a.height);
  console.log(ws.length ? ws[0].id : "");')
[[ -n "$id" ]] || { echo "mac-window-shot: no on-screen window for pid $app_pid" >&2; exit 1; }

mkdir -p "$(dirname "$out")"
if ! screencapture -l "$id" -o -x "$out" || [[ ! -s "$out" ]]; then
  echo "mac-window-shot: macOS refused the window capture (window $id): this process has no Screen Recording grant" >&2
  rm -f "$out"
  exit 3
fi
echo "mac-window-shot: wrote $out (window $id, $(sips -g pixelWidth -g pixelHeight "$out" | awk '/pixel/ { printf "%s ", $2 }'))"
