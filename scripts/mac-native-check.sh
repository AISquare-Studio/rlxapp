#!/usr/bin/env bash
# macOS native checks of the built app: window, second launch, app menu, no tray or login item,
# close, reopen and quit, a dashboards file put back on SIGTERM, and the owner's app data left as
# it was.
#
#   scripts/mac-native-check.sh [--no-build | --app <rlx-check.app> | --install] [--dry-run] [--skip CHECK]...
#
# It checks the check build, rlx-check (studio.aisquare.rlx.check), never rlx itself
# (studio.aisquare.rlx). The check build is the app built with the config overlay
# src-tauri/tauri.check.conf.json: the same code under its own identifier and product name, so
# its data dir, WebKit storage, preferences and single-instance lock are its own
# (scripts/lib/check-identity.sh). A bundle with any other identifier is refused before anything
# is launched. The app runs on a private tmux server (`tmux -L rlxapp-test-<random>`, one
# stand-in agent; RLXAPP_TMUX_SOCKET) with a stand-in rlx first on its PATH and no login shell
# (SHELL empty), so it never runs rlx, reads the owner's rlx home or attaches to rlx's fleet
# server.
#
# macOS has no WebDriver for WKWebView, so this drives the app with osascript and captures ONLY
# the app's own windows with `screencapture -l <windowid>`. It never takes a full-screen capture
# and never builds a DMG (building one opens Finder windows).
#
# It never touches a running rlx-check: if one runs, bundled or bare, from any tree (whatever
# holds the check identity: scripts/lib/check-identity.sh, check_builds_running), it refuses with
# its pid and path and exits 2 before it builds or launches anything. rlx itself may run
# meanwhile: the check runs next to it and never drives it. With --install it refuses while rlx
# itself runs too. --dry-run runs only those checks, prints the plan, and exits. RLX_INSTALL_DIR
# overrides /Applications for --install, for the script's own test.
#
# What it does:
#   1. builds the check build:
#      `npm run tauri build -- --bundles app --config src-tauri/tauri.check.conf.json` (skip with
#      --no-build; --app checks the given bundle instead);
#   2. launches it with `open` (LaunchServices) under the startup probe, finds the main window's
#      id (CGWindowList, by the app's pid), waits for the page's first paint, checks the title
#      and shoots it;
#   3. launches it again: the existing process must take it and show its window, with no
#      second process;
#   4. opens the app menu with osascript and shoots the menu's own window;
#   5. checks the app has no menu-bar (tray) item and no login item. The tray belongs to the
#      rlx service, not the app;
#   6. closes the main window: the process stays up with no window on screen. Then reopens it
#      with `open` (as a Dock click does): the window comes back;
#   7. quits through the app menu (rlx-check → Quit rlx-check) and checks that the process exits;
#   8. launches it once more, on a temp HOME whose store holds the dashboard Main, hides it,
#      removes the dashboards file, and ends it with a plain SIGTERM: the app must put the file
#      back, with Main, as it quits (needs no permission);
#   9. compares the owner's app data (studio.aisquare.rlx's data dir, WebKit storage, caches,
#      preferences, saved state and logs) with a listing taken before the launch, file by file
#      with SHA-256: it must be unchanged;
#  10. with --install, and only when every check passed: builds rlx itself
#      (`npm run tauri build -- --bundles app`) and copies it to /Applications/rlx.app, replacing
#      it. That copy is never launched. It installs only a build this run made, of the tree whose
#      check build it just checked, so it takes neither --app nor --no-build.
#
# (The widget isolation probe that ran last is kept in deprecated/e2e/native/ with the widget
# host it measured.)
#
# Checks: window, second-launch, menu, no-tray, no-login-item, close, reopen, quit, sigterm,
# real-data.
# `--skip CHECK` turns one into a SKIP line, for a build that lacks a behaviour so far. Any
# FAIL exits non-zero.
#
# Screenshots: e2e/screenshots/macos-native--<shot>.png. scripts/screenshot-gallery.sh turns them into a
# PR gallery.
#
# Permissions. The app that runs this shell (usually your terminal) needs:
#   - Screen Recording, for `screencapture -l` (window, menu);
#   - Accessibility, and Automation of "System Events", to read the window, open menus and close
#     the window (every check but sigterm and real-data).
# The script checks the ones its checks need first, without prompting, and stops with the exact
# setting to change, rather than hanging on a prompt or capturing a blank window.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd -P)
SHOTS="$ROOT/e2e/screenshots"
JXA="$ROOT/scripts/lib/mac-windows.js"
DEMO="$ROOT/scripts/lib/terminal-demo-agent.sh"
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
BUNDLES="$ROOT/src-tauri/target/release/bundle/macos"
APP_BUNDLE="$BUNDLES/$CHECK_NAME.app"
STOCK_BUNDLE="$BUNDLES/rlx.app"

build=1
given=""
install=0
dry_run=0
skips=" "
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build) build=0 ;;
    --app) given=$2; build=0; shift ;;
    --install) install=1 ;;
    --dry-run) dry_run=1 ;;
    --skip) skips+="$2 "; shift ;;
    -h|--help) awk 'NR > 1 { if (!/^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
if ((install && build == 0)); then
  echo "mac-native-check: --install builds and checks this tree before it installs, so it takes neither --app nor --no-build." >&2
  exit 2
fi
if [[ -n "$given" ]]; then
  [[ -d "$given" ]] || { echo "mac-native-check: no app bundle at $given" >&2; exit 2; }
  APP_BUNDLE=$(cd "$given" && pwd -P)
fi

if [[ "$(uname -s)" != Darwin ]]; then
  echo "mac-native-check: macOS only. Windows and Linux run 'npm run e2e' under tauri-driver." >&2
  exit 2
fi

INSTALL_DIR=${RLX_INSTALL_DIR:-/Applications}

refuse_if_running() {
  local found
  refuse_running_check mac-native-check
  if ((install)); then
    found=$(app_running "$STOCK_ID" rlx)
    if [[ -n "$found" ]]; then
      echo "mac-native-check: rlx is running ($found)." >&2
      echo "Quit it first. This script never replaces a running rlx." >&2
      exit 2
    fi
  fi
}

# --- Before anything: never touch a running app, and never rlx's own identity --------------
refuse_if_running
if ((build == 0)); then
  [[ -d "$APP_BUNDLE" ]] || { echo "no app at $APP_BUNDLE; drop --no-build" >&2; exit 2; }
  require_check_app mac-native-check "$APP_BUNDLE"
fi
if ((dry_run)); then
  if ((install)); then echo "dry run: no $CHECK_NAME is running, and no rlx"; else echo "dry run: no $CHECK_NAME is running"; fi
  if ((build)); then
    echo "dry run: would build $CHECK_NAME.app ($CHECK_ID): npm run tauri build -- --bundles app --config $CHECK_CONFIG"
  fi
  echo "dry run: would launch $APP_BUNDLE on a private tmux server and run the checks"
  if ((install)); then
    echo "dry run: once every check passed, would build rlx.app ($STOCK_ID) and replace $INSTALL_DIR/rlx.app with the build, without launching it"
  fi
  echo "dry run: nothing was done"
  exit 0
fi

failures=0
pass() { printf 'PASS  %s: %s\n' "$1" "$2"; }
fail() { printf 'FAIL  %s: %s\n' "$1" "$2"; failures=$((failures + 1)); }
info() { printf 'info  %s\n' "$*"; }
skipped() { [[ "$skips" == *" $1 "* ]] && { printf 'SKIP  %s (--skip %s)\n' "$1" "$1"; return 0; }; return 1; }
wanted() { [[ "$skips" != *" $1 "* ]]; }
any_wanted() { local c; for c in "$@"; do wanted "$c" && return 0; done; return 1; }

json_get() { node -e 'const v = JSON.parse(process.argv[1]); const k = process.argv[2]; console.log(v[k]);' "$1" "$2"; }

# --- 0. Permissions, for the checks that run --------------------------------------------
UI_CHECKS=(window second-launch menu no-tray no-login-item close reopen quit)
SHOT_CHECKS=(window menu)
preflight=$(osascript -l JavaScript "$JXA" preflight $$)
responsible_pid=$(json_get "$preflight" responsiblePid)
responsible=$(ps -o comm= -p "$responsible_pid" 2>/dev/null || true)
terminal_app=${responsible%%.app/*}
if [[ "$terminal_app" != "$responsible" ]]; then terminal_app="$terminal_app.app"; fi
terminal_name=$(basename "${terminal_app:-your terminal}" .app)

missing=()
if any_wanted "${SHOT_CHECKS[@]}" && [[ "$(json_get "$preflight" screenRecording)" != true ]]; then
  missing+=("Screen Recording: System Settings > Privacy & Security > Screen & System Audio Recording > turn on $terminal_name")
fi
if any_wanted "${UI_CHECKS[@]}"; then
  if [[ "$(json_get "$preflight" accessibility)" != true ]]; then
    missing+=("Accessibility: System Settings > Privacy & Security > Accessibility > turn on $terminal_name")
  fi
  if ! system_events 10 'count processes' >/dev/null; then
    missing+=("Automation: System Settings > Privacy & Security > Automation > $terminal_name > turn on System Events")
  fi
fi
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "mac-native-check: macOS hasn't granted the permissions these checks need to $terminal_name" >&2
  echo "(${terminal_app:-pid $responsible_pid}, the app this shell runs under):" >&2
  for line in "${missing[@]}"; do echo "  - grant $line" >&2; done
  echo "Then quit and reopen $terminal_name, and run this again. Nothing was captured." >&2
  exit 3
fi
if any_wanted "${SHOT_CHECKS[@]}"; then
  pass permissions "Screen Recording, Accessibility and System Events granted to $terminal_name"
elif any_wanted "${UI_CHECKS[@]}"; then
  pass permissions "Accessibility and System Events granted to $terminal_name (no shots: window and menu skipped)"
else
  info "permissions: none needed (every check but sigterm and real-data skipped)"
fi

# --- 1. Build the check build -------------------------------------------------------------
if ((build)); then
  echo "mac-native-check: building $CHECK_NAME.app (npm run tauri build -- --bundles app --config $CHECK_CONFIG)"
  npm run tauri build -- --bundles app --config "$CHECK_CONFIG"
fi
[[ -d "$APP_BUNDLE" ]] || { echo "no app at $APP_BUNDLE; drop --no-build" >&2; exit 2; }
# Again after the build, and right before the launch.
require_check_app mac-native-check "$APP_BUNDLE"
refuse_if_running
mkdir -p "$SHOTS"

# --- 2. Launch and shoot the main window ----------------------------------------------
EXE="$APP_BUNDLE/Contents/MacOS/$(plutil -extract CFBundleExecutable raw -o - "$APP_BUNDLE/Contents/Info.plist")"
app_pids() { check_app_pids "$EXE"; }
if [[ -n "$(app_pids)" ]]; then
  echo "mac-native-check: $CHECK_NAME from $APP_BUNDLE is already running; quit it first." >&2
  exit 2
fi

# The fleet the app shows: a private tmux server with one stand-in agent, never rlx's (asq).
# Without tmux, a socket no server listens on: the app then lists no agents.
readonly SERVER="rlxapp-test-$RANDOM$RANDOM"
TMUX_BIN=$(command -v tmux || true)
# What the cleanup reads, each set before it is trapped (set -u); the run's work dir is made only
# once it is, so no exit leaves it behind.
work=""
socket_path=""
server_pid=""
APP_PID=""
T() { run_test_tool tmux "$TMUX_BIN" -u TMUX -u TMUX_PANE -- -L "$SERVER" -f /dev/null "$@"; }
# The cleanup: each step through cleanup_step (the lib), so one that fails, or that a refusal
# ends, is reported and the rest still run; each removal through the lib's removers, which refuse
# any path but this run's own. A server that never started isn't a failure.
stop_apps() {
  # The check app only, and each pid only while it still runs the app: once it has exited, the
  # pid may be another's. The lookup is assigned first: a refusal in it then ends the step.
  local pid pids
  pids=$(app_pids)
  for pid in $pids; do
    stop_check_app "$pid" "$EXE"
  done
}
end_server() {
  if [[ -n "$TMUX_BIN" ]]; then T kill-server 2>/dev/null || true; fi
}
cleanup() {
  # The run's status, as the EXIT trap came, or as given (below): a step that fails turns a pass
  # into 1 (end_cleanup).
  local run_status=${1-$?}
  cleanup_step stop_apps
  cleanup_step end_server
  # Only ever this run's own server: its command line names its private socket.
  cleanup_step end_test_server "$server_pid" "$SERVER"
  cleanup_step remove_test_socket "$socket_path"
  cleanup_step remove_private_dir "$work" rlxapp-native-check
  end_cleanup "$run_status"
}
trap cleanup EXIT
work=$(mktemp -d -t rlxapp-native-check)
if [[ -n "$TMUX_BIN" ]]; then
  T new-session -d -s asq-demo -x 100 -y 30 -n agent-1 "bash '$DEMO' 1"
  socket_path=$(T display-message -p '#{socket_path}')
  server_pid=$(T display-message -p '#{pid}')
  info "private tmux server $SERVER (pid $server_pid)"
else
  info "no tmux: the app gets a socket no server listens on"
fi
fleet_socket=${socket_path:-$work/no-server}
stand_in_rlx "$work/bin"

data_before="$work/app-data-before.txt"
app_data_listing >"$data_before"
rlx_ran=$(app_running "$STOCK_ID" rlx)

probe="$work/probe.txt"
open_check_app "$APP_BUNDLE" --env "RLXAPP_TMUX_SOCKET=$fleet_socket" --env SHELL= --env "PATH=$work/bin:$PATH" --env "RLXAPP_STARTUP_PROBE=$probe"
for _ in $(seq 1 40); do
  APP_PID=$(app_pids | head -1)
  [[ -n "$APP_PID" ]] && break
  sleep 0.25
done
[[ -n "$APP_PID" ]] || { echo "mac-native-check: $CHECK_NAME didn't start" >&2; exit 1; }
info "launched $APP_BUNDLE ($CHECK_ID), pid $APP_PID"
SE_PROCESS="first process whose unix id is $APP_PID"

windows() { osascript -l JavaScript "$JXA" windows "$APP_PID"; }
# The id of the largest on-screen window at a layer test: '== N' or '> N'.
window_id() {
  windows | node -e '
    const [, op, n] = process.argv[1].match(/^(==|>) (\d+)$/);
    const test = (layer) => (op === "==" ? layer === Number(n) : layer > Number(n));
    const ws = JSON.parse(require("fs").readFileSync(0, "utf8")).filter((w) => w.onScreen && test(w.layer));
    ws.sort((a, b) => b.width * b.height - a.width * a.height);
    console.log(ws.length ? ws[0].id : "");' "$1"
}
wait_window() { # wait_window <seconds>: the main window's id once it is on screen
  local id=""
  for _ in $(seq 1 $(( $1 * 4 ))); do
    id=$(window_id '== 0')
    [[ -n "$id" ]] && break
    kill -0 "$APP_PID" 2>/dev/null || break
    sleep 0.25
  done
  echo "$id"
}
shoot() { # shoot <window id> <name>
  local file="$SHOTS/macos-native--$2.png"
  if with_timeout 15 screencapture -l "$1" -o -x "$file" && [[ -s "$file" ]]; then
    info "captured window $1 → e2e/screenshots/macos-native--$2.png"
  else
    fail "$2" "screencapture -l $1 produced no image"
    return 1
  fi
}

main_id=$(wait_window 30)
# The page's first paint (the startup probe's first_paint line), so the shot shows the screen
# rather than the empty window before it.
painted=""
for _ in $(seq 1 120); do
  painted=$(grep -m1 '^first_paint ' "$probe" 2>/dev/null || true)
  [[ -n "$painted" ]] && break
  kill -0 "$APP_PID" 2>/dev/null || break
  sleep 0.25
done
if [[ -n "$painted" ]]; then
  info "the page painted ($painted)"
  sleep 1 # the first screen settles
else
  info "no first paint within 30 s"
fi
layer0=$(windows | node -e 'const ws = JSON.parse(require("fs").readFileSync(0, "utf8")).filter((w) => w.layer === 0); console.log(ws.map((w) => `${w.id} ${w.width}x${w.height}${w.onScreen ? "" : " (off screen)"}`).join(", "))')
info "the app's layer-0 windows: $layer0"
if ! skipped window; then
  title=$(system_events 10 "get name of window 1 of ($SE_PROCESS)" || true)
  if [[ -z "$main_id" ]]; then
    fail window "no on-screen window for pid $APP_PID"
  elif [[ -z "$painted" ]]; then
    fail window "the page in window $main_id never painted (no first_paint from the startup probe)"
  elif [[ "$title" != rlx ]]; then
    fail window "the main window's title is '$title', not 'rlx'"
  elif shoot "$main_id" main-window; then
    pass window "window $main_id, title 'rlx'"
  fi
fi

# --- 3. A second launch goes to the running app -----------------------------------------
# Each later launch carries the first's environment too: if the app had exited, it would start
# a new one, and that one too must get the private server, the stand-in rlx and no login shell.
if ! skipped second-launch; then
  open_check_app "$APP_BUNDLE" --env "RLXAPP_TMUX_SOCKET=$fleet_socket" --env SHELL= --env "PATH=$work/bin:$PATH"
  sleep 2
  count=$(app_pids | wc -l | tr -d ' ')
  front=$(system_events 10 "get frontmost of ($SE_PROCESS)" || true)
  if [[ "$count" != 1 ]]; then
    fail second-launch "$count $CHECK_NAME processes after a second launch"
  elif [[ -z "$(window_id '== 0')" || "$front" != true ]]; then
    fail second-launch "the running app didn't come forward with its window (frontmost: ${front:-unknown})"
  else
    pass second-launch "one process; its window is on screen and frontmost"
  fi
fi

# --- 4. The app menu ---------------------------------------------------------------------
# Its name is the product name: rlx-check here, rlx in a release.
QUIT_ITEM="Quit $CHECK_NAME"
if ! skipped menu; then
  system_events 10 "set frontmost of ($SE_PROCESS) to true" >/dev/null || true
  sleep 0.5
  # Clicking a menu-bar item blocks osascript until the menu closes, so click in the
  # background, shoot the menu's window, then close it with Escape.
  system_events 20 "tell ($SE_PROCESS) to click menu bar item 2 of menu bar 1" >/dev/null &
  clicker=$!
  menu_id=""
  for _ in $(seq 1 20); do
    sleep 0.25
    menu_id=$(window_id '> 0')
    [[ -n "$menu_id" ]] && break
  done
  items=$(system_events 10 "tell ($SE_PROCESS) to get name of menu items of menu 1 of menu bar item 2 of menu bar 1" || true)
  if [[ -z "$menu_id" ]]; then
    fail menu "the app menu didn't open (no menu window for pid $APP_PID)"
  elif [[ "$items" != *"$QUIT_ITEM"* ]]; then
    shoot "$menu_id" app-menu || true
    fail menu "the app menu has no '$QUIT_ITEM' item: $items"
  elif shoot "$menu_id" app-menu; then
    pass menu "window $menu_id; items: $items"
  fi
  system_events 5 'key code 53' >/dev/null || true
  wait "$clicker" 2>/dev/null || true
fi

# --- 5. No tray item, no login item ------------------------------------------------------
# The tray belongs to the rlx service (rlxd), not the app.
if ! skipped no-tray; then
  status_id=$(window_id '== 25')
  extras=$(system_events 10 "tell ($SE_PROCESS) to count menu bar items of menu bar 2" || echo 0)
  if [[ -n "$status_id" || "${extras:-0}" -gt 0 ]]; then
    if [[ -n "$status_id" ]]; then shoot "$status_id" unexpected-menu-bar-item || true; fi
    fail no-tray "the app put an item in the menu bar (window ${status_id:-none}, $extras through System Events)"
  else
    pass no-tray "no status-item window and no menu-bar extra"
  fi
fi
if ! skipped no-login-item; then
  # The app's own: a login item by its name, or a launch agent under its identifier (or rlx's
  # own, studio.aisquare.rlx.plist). The rlx service's (studio.aisquare.rlx.service) is rlx's.
  login_items=$(system_events 10 "get the name of every login item" || true)
  agents=$(ls "$HOME/Library/LaunchAgents" 2>/dev/null | grep -E "^(${CHECK_ID//./\\.}.*|${STOCK_ID//./\\.})\.plist$" || true)
  if [[ ",${login_items// /}," == *",$CHECK_NAME,"* || ",${login_items// /}," == *",rlx,"* || -n "$agents" ]]; then
    fail no-login-item "found a login item (${login_items:-none}) or launch agent (${agents:-none})"
  else
    pass no-login-item "no $CHECK_NAME or rlx login item, and no launch agent of the app's"
  fi
fi

# --- 6. Close the window, then reopen it ------------------------------------------------
if ! skipped close; then
  system_events 10 "tell ($SE_PROCESS) to click (first button of window 1 whose subrole is \"AXCloseButton\")" >/dev/null || true
  sleep 2
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    fail close "closing the window quit the app"
  elif [[ -n "$(window_id '== 0')" ]]; then
    fail close "the main window is still on screen after Close"
  else
    pass close "process $APP_PID up with no window on screen"
  fi
fi
if ! skipped reopen; then
  if kill -0 "$APP_PID" 2>/dev/null; then
    open_check_app "$APP_BUNDLE" --env "RLXAPP_TMUX_SOCKET=$fleet_socket" --env SHELL= --env "PATH=$work/bin:$PATH"
    reopened=$(wait_window 10)
    if [[ -n "$reopened" && "$(app_pids | wc -l | tr -d ' ')" == 1 ]]; then
      pass reopen "window $reopened back on screen, same process"
    else
      fail reopen "no window after reopening the running app"
    fi
  else
    fail reopen "the app was gone before Reopen"
  fi
fi

# --- 7. Quit through the app menu ------------------------------------------------------
if ! skipped quit; then
  if kill -0 "$APP_PID" 2>/dev/null; then
    system_events 10 "set frontmost of ($SE_PROCESS) to true" >/dev/null || true
    system_events 10 "tell ($SE_PROCESS) to click menu item \"$QUIT_ITEM\" of menu 1 of menu bar item 2 of menu bar 1" >/dev/null || true
    for _ in $(seq 1 40); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.25; done
    if kill -0 "$APP_PID" 2>/dev/null; then
      fail quit "$CHECK_NAME → $QUIT_ITEM didn't end the process"
    else
      pass quit "the process exited"
    fi
  else
    fail quit "the app was already gone before Quit"
  fi
fi
# Whatever the checks left running ends now (SIGTERM, then up to 10 s), so the data check below
# sees everything the app wrote, and the next launch is a process of its own.
for pid in $(app_pids); do
  end_check_app "$pid" "$EXE" || true
done

# --- 8. A plain SIGTERM puts back a dashboards file removed while the window was hidden --------
# `kill <pid>` (or a service manager stopping the app) quits it as Quit does, so it puts back
# what it had before it ends. On a store of its own: the check build's data dir under a temp HOME,
# holding the dashboard "Main" (RLXAPP_DASHBOARDS_DIR, which a debug build would read, unset).
# The window is hidden first, as ⌘H does (no permission needed): hidden, the app doesn't look at
# the file, so it can only come back from the quit. SIGKILL still loses it: it can't be caught.
if ! skipped sigterm; then
  sig_home="$work/sigterm-home"
  sig_store="$sig_home/Library/Application Support/$CHECK_ID/dashboards.json"
  sig_probe="$work/sigterm-probe.txt"
  mkdir -p "$(dirname "$sig_store")"
  printf '%s\n' '{"version":1,"migrated":true,"dashboards":[{"id":"d_main234567","name":"Main","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","placements":[]}],"widgets":[],"pending":[]}' >"$sig_store"
  start_check_app "$EXE" "$work/sigterm.log" -u TMUX -u TMUX_PANE -u RLXAPP_DASHBOARDS_DIR \
    HOME="$sig_home" SHELL= PATH="$work/bin:$PATH" RLXAPP_TMUX_SOCKET="$fleet_socket" RLXAPP_STARTUP_PROBE="$sig_probe"
  sig_pid=$CHECK_APP_PID
  sig_painted=""
  # The app first: until env has exec'd it, its pid runs something else, and is_check_app below
  # would end the paint wait before the app had begun.
  sig_ran=0
  await_check_app "$sig_pid" "$EXE" 100 || sig_ran=$?
  if ((sig_ran == 0)); then
    for _ in $(seq 1 120); do
      sig_painted=$(grep -m1 '^first_paint ' "$sig_probe" 2>/dev/null || true)
      [[ -n "$sig_painted" ]] && break
      is_check_app "$sig_pid" "$EXE" || break
      sleep 0.25
    done
  fi
  if ((sig_ran == 1)); then
    fail sigterm "pid $sig_pid ended before it ran the app (log: $(tail -3 "$work/sigterm.log" | tr '\n' ' '))"
  elif ((sig_ran != 0)); then
    fail sigterm "pid $sig_pid didn't run the app within 10 s of its start (log: $(tail -3 "$work/sigterm.log" | tr '\n' ' '))"
  elif [[ -z "$sig_painted" ]]; then
    fail sigterm "the app (pid $sig_pid) never painted on its temp HOME (log: $(tail -3 "$work/sigterm.log" | tr '\n' ' '))"
  elif ! check_app_do "$sig_pid" "$EXE" hide; then
    fail sigterm "couldn't hide the app (pid $sig_pid)"
  else
    pause 2 # the page says it's hidden: the app stops looking at the file
    rm -f "$sig_store"
    pause 3 # longer than a look (2 s), had the app still been looking
    if [[ -e "$sig_store" ]]; then
      fail sigterm "the app put the file back while hidden, so this can't tell what the SIGTERM did"
    else
      ended=0
      end_check_app "$sig_pid" "$EXE" 100 || ended=$?
      if [[ $ended != 0 ]]; then
        fail sigterm "the app (pid $sig_pid) still ran 10 s after SIGTERM"
      elif [[ ! -e "$sig_store" ]]; then
        fail sigterm "SIGTERM ended the app without putting back the file removed while it was hidden"
      elif ! grep -qE '"name": ?"Main"' "$sig_store"; then
        fail sigterm "the file came back without the dashboard Main"
      else
        pass sigterm "removed while hidden, put back with Main when SIGTERM ended the app"
      fi
    fi
  fi
fi
rlx_calls=$(sort "$work/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
info "rlx calls, each answered by the stand-in (never the real rlx): ${rlx_calls:-none}"

# --- 9. The owner's app data, unchanged ---------------------------------------------------
if ! skipped real-data; then
  data_after="$work/app-data-after.txt"
  app_data_listing >"$data_after"
  places=$(grep -c . "$data_before" || true)
  if cmp -s "$data_before" "$data_after"; then
    pass real-data "$STOCK_ID's app data unchanged ($places entries, each file by SHA-256, size and time)"
  else
    # diff's status is 1 when they differ, as they do here: not an end of the run (pipefail).
    changed=$(diff "$data_before" "$data_after" | grep '^[<>]' | head -5 | tr '\n' ';' || true)
    rlx_ran+=$(app_running "$STOCK_ID" rlx)
    if [[ -n "$rlx_ran" ]]; then
      info "real-data: $STOCK_ID's app data changed while rlx itself ran, so not counted: $changed"
    else
      fail real-data "$STOCK_ID's app data changed: $changed"
    fi
  fi
fi
# The app and the private server end now, before the summary and --install's build; the EXIT
# trap's cleanup then finds nothing left. With the run's result so far: when it is a pass, a step
# that fails ends the run here with 1, before --install.
cleanup "$((failures > 0))"

if [[ $failures -gt 0 ]]; then
  echo "mac-native-check: FAIL ($failures)"
  exit 1
fi

# --- 10. Install rlx itself (--install), never launched --------------------------------
if ((install)); then
  echo "mac-native-check: building rlx.app (npm run tauri build -- --bundles app)"
  npm run tauri build -- --bundles app
  [[ "$(bundle_id "$STOCK_BUNDLE")" == "$STOCK_ID" ]] || { echo "mac-native-check: $STOCK_BUNDLE isn't $STOCK_ID; not installing it" >&2; exit 1; }
  # Again right before replacing anything: rlx may have started during the checks or the build.
  refuse_if_running
  rm -rf "$INSTALL_DIR/rlx.app"
  cp -R "$STOCK_BUNDLE" "$INSTALL_DIR/rlx.app"
  info "installed rlx ($STOCK_ID) to $INSTALL_DIR/rlx.app; not launched"
fi
echo "mac-native-check: PASS (screenshots in e2e/screenshots/)"
