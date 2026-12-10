# The checks' own app identity: sourced by every scripts/mac-*.sh. Tested by
# check-identity.test.mjs, with each of those scripts.
#
# A check builds and runs the app as rlx-check (studio.aisquare.rlx.check, from the config overlay
# src-tauri/tauri.check.conf.json), never as rlx itself (studio.aisquare.rlx). macOS keys an app's
# data by its identifier: Tauri's data dir, where the dashboards store lives
# (~/Library/Application Support/<id>), WebKit's storage (~/Library/WebKit/<id>,
# ~/Library/Caches/<id>), its preferences and its saved windows. The single-instance lock is
# keyed by it too. So a check never reads or writes the owner's app data, and a second launch
# goes to the check's own process, never to the owner's rlx.
#
# For scripts only: it traps HUP, INT, TERM and USR1 (a script traps only EXIT), so in an
# interactive shell Ctrl-C, or a refusal, would end that shell.
#
# A script's cleanup (its EXIT trap) runs where the exit came: inside the function that was
# running then, when a set -e failure, a refusal or a signal ends the run there. Bash's scope is
# dynamic, so the cleanup then sees that function's locals in place of the script's variables of
# the same names. So no function here, and none a script defines, has a local named as a variable
# a script's cleanup reads (check-identity.test.mjs checks each), and each cleanup step goes
# through cleanup_step, so none ends the cleanup early. And a cleanup removes only through
# remove_private_dir and remove_test_socket, which check the path in the removal's own step: a
# wrong value, however it came, is refused there and removes nothing.

CHECK_CONFIG=src-tauri/tauri.check.conf.json
CHECK_ID=studio.aisquare.rlx.check
CHECK_NAME=rlx-check
STOCK_ID=studio.aisquare.rlx
# The check identity's single-instance lock (tauri-plugin-single-instance on macOS: /tmp/<the
# identifier, its . and - as _>_si.sock). Whichever check build runs listens on it, and a launch
# that reaches it hands its arguments over and exits at once.
CHECK_SOCKET=/tmp/studio_aisquare_rlx_check_si.sock
# The largest file the running-check scan reads (512 MB), far past any build of the app.
CHECK_SCAN_MAX=536870912

# The owner's app data: every place macOS, WebKit and Tauri keep rlx's (STOCK_ID's).
STOCK_DATA=(
  "$HOME/Library/Application Support/$STOCK_ID"
  "$HOME/Library/WebKit/$STOCK_ID"
  "$HOME/Library/Caches/$STOCK_ID"
  "$HOME/Library/HTTPStorages/$STOCK_ID"
  "$HOME/Library/Preferences/$STOCK_ID.plist"
  "$HOME/Library/Saved Application State/$STOCK_ID.savedState"
  "$HOME/Library/Logs/$STOCK_ID"
)

# app_running <bundle id> <product name>: a running app of that identity, by bundle id through
# lsappinfo, or as any process whose executable (ps) lies inside a <product name>.app bundle (the
# build directory's, /Applications', or another copy). Never by its command line (pgrep -f): a
# process whose arguments only name such a path (a shell, an agent's notes) isn't one. Prints
# what it found ("<pid> <executable>" for a process), or nothing. For rlx itself, in
# mac-native-check.sh: --install refuses while it runs, and the real-data check doesn't count a
# change to rlx's app data made while it ran. A check build, bundled or bare, is
# check_builds_running's.
app_running() {
  local asn procs
  asn=$(lsappinfo find "bundleID=$1" 2>/dev/null || true)
  procs=$(ps -axo pid=,comm= 2>/dev/null | LC_ALL=C awk -v dir="$2.app/Contents/MacOS/" '{
    pid = $1; sub(/^ *[0-9]+ /, "")
    if (index($0, dir) == 1 || index($0, "/" dir) > 0) print pid " " $0
  }' || true)
  echo "$asn $procs" | tr '\n' ' ' | sed -E 's/  +/ /g; s/^ //; s/ $//'
}

# bundle_id <app.app>: the bundle's CFBundleIdentifier, or nothing.
bundle_id() {
  plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist" 2>/dev/null || true
}

# require_check_app <who> <app.app | binary>: returns only when it is a check build. Otherwise it
# says why and ends the script (exit 2), so the caller has launched, found and signalled nothing.
#   - A bundle, or a binary inside one: the bundle's identifier is CHECK_ID (macOS and WebKit key
#     their data by it), and so is its binary's, below.
#   - A binary: Tauri compiles the config's identifier in (Tauri's data dir comes from it), so a
#     check build's binary holds CHECK_ID. rlx's own never does: nothing else names it.
# The functions below run it on the exact path they are given, each time, right before they
# launch, find or signal anything: a script launches, finds and ends the app only through them.
require_check_app() {
  check_build "$2" || refuse_app "$1" "$CHECK_FAULT"
}
# check_build <app.app | binary>: require_check_app's test, without the end: 0 for a check build;
# otherwise 1, with why in CHECK_FAULT.
check_build() {
  local target=${1%/} bundle="" bin="" id
  CHECK_FAULT=""
  case "$target" in
    *.app) bundle=$target ;;
    *.app/Contents/MacOS/*) bundle=${target%%.app/Contents/MacOS/*}.app bin=$target ;;
    *) bin=$target ;;
  esac
  if [[ -n "$bundle" ]]; then
    id=$(bundle_id "$bundle")
    if [[ "$id" != "$CHECK_ID" ]]; then
      CHECK_FAULT="$bundle is ${id:-no app bundle}, not $CHECK_ID"
      return 1
    fi
    [[ -n "$bin" ]] || bin="$bundle/Contents/MacOS/$(plutil -extract CFBundleExecutable raw -o - "$bundle/Contents/Info.plist" 2>/dev/null || true)"
  fi
  if [[ ! -f "$bin" ]] || ! LC_ALL=C grep -qaF "$CHECK_ID" "$bin" 2>/dev/null; then
    CHECK_FAULT="$bin wasn't built as $CHECK_ID"
    return 1
  fi
}

# check_builds_running: every running check build, bundled or bare, as "<pid> <executable>" lines
# by pid. A check build that runs, from any tree and for any session, holds the identity's
# single-instance lock (CHECK_SOCKET): a launch next to it hands its arguments to it (which shows
# its window) and exits at once, so the check would measure, drive or end that app, not its own.
# Found by:
#   - its executable: each process whose executable (ps) passes check_build, as require_check_app
#     vets a path: a bare binary (target/*/rlxapp) that holds CHECK_ID, or one in a bundle whose
#     identifier is CHECK_ID, wherever it lies. rlx's own app never passes (its bundle is
#     STOCK_ID's, and nothing rlx is built from names CHECK_ID), and the owner's
#     /Applications/rlx.app isn't even read; nor is what macOS seals (/System, /usr but
#     /usr/local, /bin, /sbin), where no build can be, nor a file over CHECK_SCAN_MAX (grep
#     could take minutes over a large one with no line breaks).
#   - the lock: whatever listens on CHECK_SOCKET, however it was started (lsof, by the socket's
#     path; nothing connects to it, which would wake the app).
#   - LaunchServices: an app registered as CHECK_ID (lsappinfo).
# Never by its command line (pgrep -f): a process whose arguments only name a check build's path
# (a shell, an agent's notes) isn't one, and would block every check for as long as it ran. A
# process inside a CHECK_NAME.app bundle is found by its executable, as any other.
# It only reads: it never connects to, signals or stops what it finds.
check_builds_running() {
  local pids="" procs exe pid asn size passed=$'\n'
  for asn in $(lsappinfo find "bundleID=$CHECK_ID" 2>/dev/null | LC_ALL=C grep -oE 'ASN:0x[0-9A-Fa-f]+-0x[0-9A-Fa-f]+-' || true); do
    pids+=" $(lsappinfo info -only pid "$asn" 2>/dev/null | LC_ALL=C sed -nE 's/^(.*[^A-Za-z_])?pid = ([0-9]+).*$/\2/p' || true)"
  done
  pids+=" $(lsof -nP -t -- "$CHECK_SOCKET" 2>/dev/null || true)"
  # Each process's executable, by the path it was started by, outside the sealed system and the
  # owner's rlx.app; each path vetted once. A build started by a relative path (say --app
  # src-tauri/target/release/rlxapp) is found only through the lock, which is what collides.
  procs=$(ps -axo pid=,comm= | LC_ALL=C awk '{
    pid = $1; sub(/^ *[0-9]+ /, "")
    if ($0 !~ /^\// || $0 ~ /^\/(System|bin|sbin)\// || ($0 ~ /^\/usr\// && $0 !~ /^\/usr\/local\//) || index($0, "/Applications/rlx.app/") == 1) next
    print pid " " $0
  }')
  while IFS= read -r exe; do
    [[ -n "$exe" ]] || continue
    # Its size as the file it leads to (-L: not a link's own); one stat can't read gives none.
    size=$(stat -L -f %z -- "$exe" 2>/dev/null || true)
    if [[ "$size" =~ ^[0-9]+$ ]] && ((size > CHECK_SCAN_MAX)); then continue; fi
    if check_build "$exe"; then passed+="$exe"$'\n'; fi
  done < <(printf '%s\n' "$procs" | LC_ALL=C sed 's/^[0-9]* //' | LC_ALL=C sort -u)
  while IFS=' ' read -r pid exe; do
    case "$passed" in *$'\n'"$exe"$'\n'*) pids+=" $pid" ;; esac
  done <<<"$procs"
  # Each once, with its executable now; one that has exited since runs no more.
  for pid in $(printf '%s\n' $pids | LC_ALL=C grep -E '^[0-9]+$' | sort -un || true); do
    exe=$(ps -o comm= -p "$pid" 2>/dev/null || true)
    if [[ -n "$exe" ]]; then echo "$pid $exe"; fi
  done
}

# refuse_running_check <who>: ends the script (exit 2) while a check build runs
# (check_builds_running), naming each one's pid and executable. One started by a relative path
# (found through the lock alone) is named with its working directory too, so the refusal says
# which tree (lsof, which only reads). It never touches one: a check launches next to none, and
# stops or signals only the app it started.
refuse_running_check() {
  local found pid exe cwd
  if (($# != 1)); then refuse refuse_running_check "it takes only the script's name, and looks for every check build itself"; fi
  found=$(check_builds_running)
  [[ -n "$found" ]] || return 0
  echo "$1: an $CHECK_NAME is running, so a launch now would go to it (the single-instance lock is the check identity's), and this check would test that app, not its own:" >&2
  while IFS=' ' read -r pid exe; do
    cwd=""
    if [[ "$exe" != /* ]]; then
      cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | LC_ALL=C awk 'sub(/^n/, "") { print; exit }' || true)
    fi
    echo "  pid $pid: $exe${cwd:+ (working directory $cwd)}" >&2
  done <<<"$found"
  echo "Quit it, or let its run end, first. A check never stops or signals an app it didn't start." >&2
  end_script
}
refuse_app() {
  echo "$1: $2." >&2
  echo "A check runs only the check build ($CHECK_NAME, $CHECK_ID), never rlx itself ($STOCK_ID): macOS and WebKit keep the owner's app data under rlx's identifier." >&2
  echo "Build it with --config $CHECK_CONFIG (the script's --build does)." >&2
  end_script
}
# refuse <who> <why>: the same end for a call the functions below don't make: an option, a tool
# or a text that could reach another app than the check build.
refuse() {
  echo "$1: $2." >&2
  echo "A check launches, finds, drives and signals only its check build ($CHECK_NAME, $CHECK_ID) and its own test tools, never rlx itself ($STOCK_ID) or another app." >&2
  end_script
}
end_script() {
  # The whole script ends, also when the refusal comes inside $( ): its subshell sends the
  # script ($$, the same in a subshell) USR1, which ends it with 2 once the $( ) returns.
  kill -USR1 "$$" 2>/dev/null || true
  exit 2
}
trap 'exit 2' USR1
# A signal that ends a run (Ctrl-C, SIGTERM, a closed terminal) ends it after the command it
# came in, as an exit with 128 + its number. The script's EXIT trap, its cleanup, then runs as on
# any exit. Untrapped, bash runs that cleanup from inside the signal's handler, where the lib's
# own vetting (a grep of the app's binary) at times reads as failed and refuses the check app.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The only ways a script launches, finds, drives or signals the app. Each vets the exact path it
# is given (require_check_app), every time, so a path of rlx's is refused however a script came by
# it, and nothing is launched, found or signalled. The words they pass on are only those listed:
# any other (another app or file, an option that picks the app, a command) is refused too.

# open_check_app <app.app> [-n | -F | --env NAME=value | --t0 <file>]…: opens the bundle through
# LaunchServices with those options, and nothing else. --t0 is the lib's own, for a cold start's
# t0 (scripts/measure-budgets.sh): perl writes the wall-clock time (epoch ms) to <file>, then
# execs open in its place, so nothing runs between the two.
open_check_app() {
  local bundle=$1 options=() t0=""
  require_check_app open_check_app "$bundle"
  shift
  while (($#)); do
    case "$1" in
      -n | -F) options+=("$1"); shift ;;
      --env)
        if [[ $# -lt 2 || ! "$2" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then refuse open_check_app "--env takes NAME=value, not '${2-}'"; fi
        options+=("$1" "$2")
        shift 2
        ;;
      --t0)
        if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then refuse open_check_app "--t0 takes a file, not '${2-}'"; fi
        t0=$2
        shift 2
        ;;
      *) refuse open_check_app "'$1' isn't an option it passes on (-n, -F, --env NAME=value, --t0 <file>)" ;;
    esac
  done
  # A path open can't read as an option.
  [[ "$bundle" == /* ]] || bundle="./$bundle"
  if [[ -n "$t0" ]]; then
    perl -MTime::HiRes=time -e '
      my $out = shift;
      open(my $fh, ">", $out) or die "t0: $!";
      printf $fh "%.3f\n", time() * 1000;
      close $fh;
      exec @ARGV or die "exec open: $!";
    ' "$t0" open ${options[@]+"${options[@]}"} "$bundle"
  else
    open ${options[@]+"${options[@]}"} "$bundle"
  fi
}

# env_args <who> <arguments…>: the leading -u NAME and NAME=value words, into ENV_ARGS; how many
# words they took, into ENV_TAKEN. A caller refuses what follows when it expects none.
env_args() {
  local who=$1
  shift
  ENV_ARGS=()
  ENV_TAKEN=0
  while (($#)); do
    if [[ "$1" == -u && $# -ge 2 && "$2" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      ENV_ARGS+=("$1" "$2")
      ENV_TAKEN=$((ENV_TAKEN + 2))
      shift 2
    elif [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
      ENV_ARGS+=("$1")
      ENV_TAKEN=$((ENV_TAKEN + 1))
      shift
    else
      return 0
    fi
  done
}

# start_check_app <binary> <log> [-u NAME | NAME=value]…: runs the binary in the background under
# `env` with those arguments, its output to <log>. Sets CHECK_APP_PID. Any other word (a command
# env would run instead, an option) is refused.
start_check_app() {
  local bin=$1 log=$2
  require_check_app start_check_app "$bin"
  shift 2
  env_args start_check_app "$@"
  shift "$ENV_TAKEN"
  if (($#)); then refuse start_check_app "'$1' isn't an env argument (-u NAME, NAME=value)"; fi
  # A path env runs as given: not looked up on PATH, and not read as NAME=value.
  [[ "$bin" == */* ]] || bin="./$bin"
  if [[ "$bin" == *=* ]]; then refuse start_check_app "env would read $bin as NAME=value"; fi
  env ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$bin" >"$log" 2>&1 &
  CHECK_APP_PID=$!
}

# check_app_pids <binary>: the pids that run the binary (ps's executable path, compared as a
# plain string: the path the app was started by), one a line.
check_app_pids() {
  require_check_app check_app_pids "$1"
  ps -axo pid=,comm= | LC_ALL=C awk -v bin="$1" '{ pid = $1; sub(/^ *[0-9]+ /, ""); if ($0 == bin) print pid }'
}

# is_check_app <pid> <binary>: the pid is alive and runs the binary (is_app, quit-app.sh).
is_check_app() {
  require_check_app is_check_app "$2"
  is_app "$1" "$2"
}

# await_check_app <pid> <binary> [tenths]: the pid start_check_app gave runs this shell's fork,
# then env, until env has exec'd the app, so is_check_app is false for a moment after the start
# (longer under load). This waits up to <tenths> tenths of a second (default 100, 10 s) for the pid
# to run the binary: 0 once it does; 1 the pid ended first (or isn't one); 2 it still runs
# something else.
await_check_app() {
  local pid=$1 bin=$2 tenths=${3:-100}
  require_check_app await_check_app "$bin"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$tenths" =~ ^[1-9][0-9]*$ ]] || refuse await_check_app "'$tenths' isn't a count of tenths of a second"
  for _ in $(seq 1 "$tenths"); do
    is_app "$pid" "$bin" && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.1
  done
  is_app "$pid" "$bin" && return 0
  kill -0 "$pid" 2>/dev/null || return 1
  return 2
}

# stop_check_app <pid> <binary>: SIGTERM, only while the pid runs the binary; no wait (a cleanup).
stop_check_app() {
  if is_check_app "$1" "$2"; then kill "$1" 2>/dev/null || true; fi
}

# end_check_app <pid> <binary> [tenths]: end_app_pid (quit-app.sh): SIGTERM while the pid runs
# the binary, then up to <tenths> for it to exit. 0 exited, 1 still runs, 2 nothing was sent.
end_check_app() {
  require_check_app end_check_app "$2"
  end_app_pid "$@"
}

# check_app_do <pid> <binary> <hide | unhide>: hides or shows the check app, through
# NSRunningApplication (no permission needed), only while the pid runs the binary.
check_app_do() {
  local pid=$1 bin=$2 what=$3
  require_check_app check_app_do "$bin"
  case "$what" in hide | unhide) ;; *) refuse check_app_do "'$what' isn't hide or unhide" ;; esac
  if [[ ! "$pid" =~ ^[0-9]+$ ]] || ! is_app "$pid" "$bin"; then return 1; fi
  osascript -l JavaScript -e "ObjC.import('AppKit');
    const a = \$.NSRunningApplication.runningApplicationWithProcessIdentifier($pid);
    a.$what; ''" >/dev/null
}

# system_events <seconds> <text>: tells System Events <text> (osascript), with a time limit
# (with_timeout); osascript's own messages are dropped. The text may name a process only as
# "(first process whose unix id is <pid>)", and that pid must run a check build (one that has
# exited: nothing is told, status 1). Any other mention of a process or an application, and any
# script or shell it would run, is refused. "count processes" alone is the permission probe's.
# So is input that goes to whichever app is frontmost (keystroke, key down/up, click at, a key
# code), but for "key code 53" alone: the Escape that closes the check app's open menu.
system_events() {
  local seconds=$1 text=$2 rest exe
  local by_pid='\(first process whose unix id is ([0-9]+)\)'
  rest=$text
  while [[ "$rest" =~ $by_pid ]]; do
    exe=$(ps -o comm= -p "${BASH_REMATCH[1]}" 2>/dev/null || true)
    [[ -n "$exe" ]] || return 1
    require_check_app system_events "$exe"
    rest=${rest/"${BASH_REMATCH[0]}"/}
  done
  if [[ "$rest" != "count processes" ]] && printf '%s' "$rest" | LC_ALL=C grep -qiE '(^|[^a-z])(process|processes|app|apps|application|applications|script|shell)([^a-z]|$)'; then
    refuse system_events "'$text' names an app or a process other than a check build's by pid, or runs a script"
  fi
  if [[ "$text" != "key code 53" ]] && printf '%s' "$text" | LC_ALL=C grep -qiE '(^|[^a-z])(keystroke|key code|key down|key up|click at)([^a-z]|$)'; then
    refuse system_events "'$text' sends input to whichever app is frontmost"
  fi
  with_timeout "$seconds" osascript -e "tell application \"System Events\" to $text" 2>/dev/null
}

# A check's own tools: never an app, and never the owner's.

# run_test_tool <tmux | rlxd> <binary> [-u NAME | NAME=value]… -- [arguments…]: runs the private
# tmux server's tmux, or the private rlxd, under `env` with those arguments. The binary must be
# named tmux or rlxd and lie outside any app bundle, so no app runs through it. And it must reach
# only a private one: tmux's arguments start with -L rlxapp-test-<name>, or -S with a socket
# under a /tmp/rlxapp-tmux.* folder (never the owner's server, asq or another), and no -L or -S
# follows (tmux takes the last one it is given); rlxd runs with AISQUARE_HOME unset, and not set
# again, and RLX_HOME=/tmp/rlxapp-rlxd.* (never the owner's rlx home).
# With TEST_TOOL_SECONDS set for the call (TEST_TOOL_SECONDS=10 R stop), the tool gets that many
# seconds (with_timeout) once these checks have passed: a refusal still ends the caller, as
# without it, and a tool that blocks can't hang the caller. Only a value set in the script counts:
# one the script was started with is cleared here, as the lib loads. And the tool never sees it.
unset TEST_TOOL_SECONDS
run_test_tool() {
  local kind=$1 bin=$2
  case "$kind" in tmux | rlxd) ;; *) refuse run_test_tool "'$kind' isn't a test tool (tmux, rlxd)" ;; esac
  if [[ "$bin" != */"$kind" || "$bin" == *.app/* || ! -f "$bin" ]]; then
    refuse run_test_tool "$bin isn't a $kind outside any app bundle"
  fi
  shift 2
  env_args run_test_tool "$@"
  shift "$ENV_TAKEN"
  if [[ "${1-}" != -- ]]; then refuse run_test_tool "'${1-}' isn't an env argument (-u NAME, NAME=value) or --"; fi
  shift
  local arg home="" unset_home=0 set_home=0
  for arg in ${ENV_ARGS[@]+"${ENV_ARGS[@]}"}; do
    case "$arg" in
      RLX_HOME=*) home=${arg#*=} ;;
      # env_args takes a bare NAME only after -u.
      AISQUARE_HOME) unset_home=1 ;;
      # Set after the -u, env would hand it to rlxd.
      AISQUARE_HOME=*) set_home=1 ;;
    esac
  done
  # A socket's path: no . or .. among its parts, so it stays in the folder. Each pattern's local
  # ends in _re: mac-terminal-check.sh's cleanup reads $rlxd_home, and may run inside this.
  local name_re='^rlxapp-test-[A-Za-z0-9_-]+$' socket_re='^/tmp/rlxapp-tmux\.[A-Za-z0-9]+(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$'
  local home_re='^/tmp/rlxapp-rlxd\.[A-Za-z0-9]+$'
  if [[ "$kind" == tmux ]] && ! [[ ("${1-}" == -L && "${2-}" =~ $name_re) || ("${1-}" == -S && "${2-}" =~ $socket_re) ]]; then
    refuse run_test_tool "tmux reaches only a private server: -L rlxapp-test-<name>, or -S <socket under /tmp/rlxapp-tmux.*>"
  fi
  # tmux takes the last -L or -S it is given, alone or among other flags (-vL asq, -Lasq), so none
  # may follow the first: `T -L asq kill-server` would reach asq.
  if [[ "$kind" == tmux ]]; then
    for arg in "${@:3}"; do
      if [[ "$arg" =~ ^-[A-Za-z0-9]*[LS] ]]; then refuse run_test_tool "tmux takes the last -L or -S, so '$arg' may not follow the private server's"; fi
    done
  fi
  if [[ "$kind" == rlxd ]] && ! [[ $unset_home == 1 && $set_home == 0 && "$home" =~ $home_re ]]; then
    refuse run_test_tool "rlxd runs only on a private home: -u AISQUARE_HOME (and no AISQUARE_HOME= after it) and RLX_HOME=/tmp/rlxapp-rlxd.*"
  fi
  # Set for the call, bash exports it to what the call runs: env takes it out of the tool's.
  if [[ -z "${TEST_TOOL_SECONDS-}" ]]; then
    env -u TEST_TOOL_SECONDS ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$bin" "$@"
  elif [[ "$TEST_TOOL_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
    with_timeout "$TEST_TOOL_SECONDS" env -u TEST_TOOL_SECONDS ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$bin" "$@"
  else
    refuse run_test_tool "TEST_TOOL_SECONDS is a whole number of seconds, not '$TEST_TOOL_SECONDS'"
  fi
}

# end_test_server <pid> <server name>: SIGTERM to a check's private tmux server (rlxapp-test-*),
# only while the pid's command line names it (-L <name>): never another process.
end_test_server() {
  local pid=$1 name=$2
  if [[ "$name" != rlxapp-test-* ]]; then refuse end_test_server "$name isn't a check's private server (rlxapp-test-*)"; fi
  if [[ -n "$pid" ]] && ps -o command= -p "$pid" 2>/dev/null | grep -qF -- "-L $name "; then
    kill "$pid" 2>/dev/null || true
  fi
}

# cleanup_step <command…>: one step of a script's cleanup (its EXIT trap), run in a subshell of
# its own under set -e. A step that fails, or that a refusal or a die ends, ends only itself: it
# is reported (its status and command, on stderr, and in CLEANUP_FAILED for end_cleanup), and the
# cleanup goes on with its next step. A refusal ends the step when it comes in the step's own
# shell (its exit, wherever it is called from), or in a $( ) whose status set -e sees (an
# assignment: pids=$(…)); nothing past it in the step runs or is signalled. In a $( ) whose
# status nothing checks (a for's list, a command's argument) it ends only that $( ), and the step
# would go on with what it printed: so a step assigns a lookup first, then loops over it. USR1 is
# ignored only while the step runs, so a refusal ends the step, not the script. The command is a
# function of the lib's or the script's, or a tool. A HUP, INT or TERM still ends the cleanup, as
# it ends any command.
CLEANUP_FAILED=""
cleanup_step() {
  local step_status
  trap '' USR1
  set +e
  (
    set -e
    "$@"
  )
  step_status=$?
  set -e
  # As at the top: mac-native-check.sh goes on after its own cleanup.
  trap 'exit 2' USR1
  if ((step_status != 0)); then
    echo "${0##*/}: a cleanup step ended with status $step_status ($*); the rest of the cleanup still runs." >&2
    CLEANUP_FAILED+="${CLEANUP_FAILED:+; }$* (status $step_status)"
  fi
}

# remove_private_dir <path> <prefix>: rm -rf of one of the run's own folders, and of nothing else:
# <prefix>.<letters and digits>, right in the folder that kind is made in. The prefix is the one
# the script made it with (remove_private_dir "$work" rlxapp-terminal-check), so a script's
# removal never takes another check's folder, and it names where that kind lies:
#   - rlxapp-rlxd, rlxapp-tmux: an rlxd home or a tmux folder mac-terminal-check.sh made (mktemp -d
#     /tmp/<prefix>.XXXXXX), right in /tmp.
#   - rlxapp-<check>, rlx-shot: a run's work dir (mktemp -d -t <prefix>), right in the folder
#     mktemp -t uses: the user's temp folder (getconf DARWIN_USER_TEMP_DIR, whatever TMPDIR says);
#     only without one, TMPDIR, else /tmp. One folder: a TMPDIR elsewhere widens nothing.
# A cleanup may read a wrong value (a function's local of the same name, above): any path that
# isn't empty and isn't one of these is refused here, in the removal's own step, on stderr and with
# status 2, and nothing is removed. An empty one is nothing to remove; an unknown prefix is
# refused, the path empty or not. A cleanup removes only through it and remove_test_socket.
remove_private_dir() {
  local target=${1-} prefix=${2-} parent temp name_re
  case "$prefix" in
    rlxapp-rlxd | rlxapp-tmux) temp=/tmp ;;
    rlxapp-budgets | rlxapp-dashboard-idle | rlxapp-fleet-idle | rlxapp-native-check | rlxapp-terminal-check | rlx-shot)
      temp=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)
      [[ -n "$temp" ]] || temp=${TMPDIR:-/tmp}
      ;;
    *)
      echo "${0##*/}: not removing '$target': '$prefix' isn't the prefix of a check's own folder (rlxapp-rlxd, rlxapp-tmux, rlxapp-<check>, rlx-shot)." >&2
      return 2
      ;;
  esac
  [[ -n "$target" ]] || return 0
  parent=${target%/*}
  while [[ "$parent" == */ ]]; do parent=${parent%/}; done
  while [[ "$temp" == */ ]]; do temp=${temp%/}; done
  name_re="^$prefix\\.[A-Za-z0-9]+\$"
  if [[ "$temp" == /?* && "$parent" == "$temp" && "${target##*/}" =~ $name_re ]]; then
    rm -rf -- "$target"
    return
  fi
  echo "${0##*/}: not removing '$target': it isn't this run's $prefix.* folder, right in ${temp:-the temp folder}." >&2
  return 2
}

# remove_test_socket <path>: rm -f of a check's private tmux server's socket, and of nothing else:
# rlxapp-test-<name>, not a folder, right in the folder where tmux puts -L rlxapp-test-<name>'s
# (end_test_server's server): <TMUX_TMPDIR, else /tmp>/tmux-<uid>, by its real path, as tmux names
# it (/tmp is /private/tmp). Any other path that isn't empty is refused, as remove_private_dir
# refuses one, and nothing is removed.
remove_test_socket() {
  local target=${1-} sockets
  local name_re='^rlxapp-test-[A-Za-z0-9_-]+$'
  [[ -n "$target" ]] || return 0
  sockets=$(CDPATH='' cd -P -- "${TMUX_TMPDIR:-/tmp}/tmux-$UID" 2>/dev/null && pwd -P) || sockets=""
  if [[ "$sockets" == /?* && "${target%/*}" == "$sockets" && "${target##*/}" =~ $name_re && ! -d "$target" ]]; then
    rm -f -- "$target"
    return
  fi
  echo "${0##*/}: not removing '$target': it isn't a check's private tmux socket (${sockets:-${TMUX_TMPDIR:-/tmp}/tmux-$UID}/rlxapp-test-<name>)." >&2
  return 2
}

# end_cleanup <the run's status>: a script's cleanup's last command. When the run's own result was
# a pass (0) but a cleanup step failed, it names those steps (CLEANUP_FAILED) and ends the run with
# 1: what they were to end or remove (an rlxd, a server, a folder) may be left, and a pass mustn't
# hide that. Any other status stands; each failed step was said as it ended. The cleanup reads its
# status first, as the EXIT trap came (local run_status=$?).
end_cleanup() {
  if [[ "$1" == 0 && -n "$CLEANUP_FAILED" ]]; then
    echo "${0##*/}: the run passed, but its cleanup didn't: $CLEANUP_FAILED. It ends with status 1: what those steps end or remove may be left behind." >&2
    exit 1
  fi
}

# pause <seconds>: a long sleep that a HUP, INT or TERM cuts short. The lib's traps act when a
# command ends, and `wait` ends on them at once, where a plain sleep would be waited out first.
# The sleep holds none of the script's output, so one left running after such an end holds up
# nothing (a pipe, a $( )); it ends on its own.
pause() {
  sleep "$1" </dev/null >/dev/null 2>&1 &
  wait "$!"
}

# with_timeout <seconds> <command…>: runs the command with a time limit, so a permission prompt or
# a stuck menu can't hang the run. At the limit the command gets SIGTERM, and 2 s later SIGKILL if
# it still runs: one that ignores SIGTERM can't outlive the limit plus that 2 s grace. Only the
# command's own process is signalled, not a child it started, which may run on. Its status is the
# command's, or 124 once the limit came: whatever it did then (ended on the TERM, the KILL, or even
# exited 0 on its own trap), it didn't end in time.
with_timeout() {
  local seconds=$1; shift
  "$@" &
  local job=$!
  # Which process it is: its parent (this shell, which may be a subshell, $( ) or a call run
  # with &, where $$ is still the script's, and bash 3.2 has no $BASHPID) and its start time.
  # A command that ends at once may already be reaped here (bash reaps its jobs as they end):
  # then `started` is empty, the watchdog sends nothing, and under set -e the caller goes on.
  local started
  started=$(ps -o ppid=,lstart= -p "$job" 2>/dev/null) || true
  # Signalled only while that pid is still that process: once reaped, its pid may be another's.
  # The watchdog keeps none of the caller's output open: its sleep, left behind when the command
  # ends first, would hold a $( ) open until the limit. Before the limit, the TERM sent below ends
  # it at once (its sleep is a plain one); once it has signalled, it ends with 3, also on that TERM,
  # and that 3 is how this knows. Its grace is 20 short sleeps in the foreground: bash runs the trap
  # as soon as the one under way ends, so that TERM ends it within 0.1 s. (A `sleep 2 & wait` isn't
  # cut short by a TERM that comes before the wait begins: the call would end 2 s late.)
  (
    sleep "$seconds"
    [[ -n "$started" && "$(ps -o ppid=,lstart= -p "$job" 2>/dev/null)" == "$started" ]] || exit 0
    trap 'exit 3' TERM
    kill -TERM "$job" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do sleep 0.1; done
    if [[ "$(ps -o ppid=,lstart= -p "$job" 2>/dev/null)" == "$started" ]]; then kill -KILL "$job" 2>/dev/null; fi
    exit 3
  ) </dev/null >/dev/null 2>&1 &
  local watchdog=$!
  local status=0 watched=0
  # Its stderr is bash's alone here: the notice of a job a signal ended ("Terminated: 15").
  wait "$job" 2>/dev/null || status=$?
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || watched=$?
  if ((watched == 3)); then return 124; fi
  return "$status"
}

# The kill rules these use.
if ! declare -F is_app >/dev/null; then
  # shellcheck source=quit-app.sh
  source "$(dirname "${BASH_SOURCE[0]}")/quit-app.sh"
fi

# The idle checks' measures (CPU, memory, WindowServer, the GPU process's trace, paired rounds):
# they find only the check app's own processes, from the pid start_check_app gave.
# shellcheck source=idle-measure.sh
source "$(dirname "${BASH_SOURCE[0]}")/idle-measure.sh"

# stand_in_rlx <dir>: an rlx in <dir> that answers every call with a refusal, and logs each to
# <dir>/rlx-calls. A check launches the app with <dir> first on its PATH and SHELL empty (the app
# then reads no login shell), next to a private tmux server (RLXAPP_TMUX_SOCKET), so the app never
# runs the real rlx, which would read the owner's rlx home (its config, for fleet.host).
stand_in_rlx() {
  mkdir -p "$1"
  printf '#!/bin/sh\n# A check'"'"'s stand-in rlx (scripts/lib/check-identity.sh): it answers nothing.\necho "$*" >>"%s/rlx-calls"\necho '"'"'{"error":"stand_in","detail":"a check runs no rlx"}'"'"'\nexit 1\n' "$1" >"$1/rlx"
  chmod +x "$1/rlx"
}

# app_data_listing: every file of the owner's app data (STOCK_DATA) with its SHA-256, size and
# modification time, every other entry (folders, links) by name, and each place that doesn't
# exist. Sorted, so two listings compare with cmp or diff.
app_data_listing() {
  local place
  for place in "${STOCK_DATA[@]}"; do
    if [[ ! -e "$place" && ! -L "$place" ]]; then
      echo "absent $place"
      continue
    fi
    find "$place" ! -type f -exec sh -c 'for p; do printf "entry %s\n" "$p"; done' sh {} +
    find "$place" -type f -exec sh -c 'for p; do
      printf "%s %s %s\n" "$(shasum -a 256 <"$p" | cut -d" " -f1)" "$(stat -f "%z %m" "$p")" "$p"
    done' sh {} +
  done 2>&1 | LC_ALL=C sort
}
