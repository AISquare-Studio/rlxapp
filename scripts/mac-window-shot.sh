#!/usr/bin/env bash
# A window-only capture of the built rlx app on macOS, for CI (the macOS job) and the PR gallery:
# the main window with the native traffic lights over the app's own bar.
#
#   scripts/mac-window-shot.sh <rlx.app> <out.png>
#
# It launches the bundle the way Finder does, under the startup probe (the app opens on
# Developer, as every launch does), waits for first paint, finds the main window's id with
# CGWindowList (scripts/lib/mac-windows.js), and captures ONLY that window with
# `screencapture -l <id>`. It never takes a full-screen capture, and it quits the app after.
#
# It never touches a running rlx: if one is running (by bundle id), it exits 2 before launching.
#
# Exit codes: 0 the PNG is written; 3 macOS refused the capture (the process lacks Screen
# Recording; the preflight says which); 1 anything else (no window, no first paint).
set -euo pipefail

[[ $# -eq 2 ]] || { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[[ "$(uname -s)" == Darwin ]] || { echo "mac-window-shot: macOS only" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
JXA="$ROOT/scripts/lib/mac-windows.js"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
app=$(cd "$1" && pwd -P)
out=$2
bin="$app/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")"
bundle_id=$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")

if lsappinfo list 2>/dev/null | grep -qF "bundleID=\"$bundle_id\""; then
  echo "mac-window-shot: an rlx is already running; not launching another" >&2
  exit 2
fi

echo "mac-window-shot: preflight $(osascript -l JavaScript "$JXA" preflight $$)"

# PIDs of this exact binary (a plain compare on ps's executable path, as measure-budgets.sh does).
find_app_pid() {
  ps -axo pid=,comm= | LC_ALL=C awk -v bin="$bin" '{ pid = $1; sub(/^ *[0-9]+ /, ""); if ($0 == bin) print pid }' | head -1
}

probe=$(mktemp -t rlx-shot-probe)
app_pid=""
cleanup() {
  # The app only while its pid still runs it: once it has exited, the pid may be another's.
  is_app "$app_pid" "$bin" && kill "$app_pid" 2>/dev/null || true
  rm -f "$probe"
}
trap cleanup EXIT

open -n -F --env "RLXAPP_STARTUP_PROBE=$probe" "$app"
for _ in $(seq 1 80); do
  app_pid=$(find_app_pid)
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
