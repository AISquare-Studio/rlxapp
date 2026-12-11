#!/usr/bin/env bash
#
# measure-budgets.sh: measure rlx (the app built from this repo) against its size and speed budgets (macOS only).
#
# Usage:
#   scripts/measure-budgets.sh [--build] [--app <rlx-check.app>] [--runs N] [--idle-runs N] [--idle-seconds S] [--purge] [--enforce]
#
#   --build           build the check bundle first: `npm run tauri build -- --bundles app --config
#                     src-tauri/tauri.check.conf.json` (default: measure the existing one)
#   --app <bundle>    the check bundle to measure (default src-tauri/target/release/bundle/macos/rlx-check.app)
#   --runs N          number of timed cold-start launches (default: 5)
#   --idle-runs N     number of idle-memory launches; the budget uses their median (default: 3)
#   --idle-seconds S  idle time after first paint before memory is sampled (default: 30)
#   --purge           run `sudo purge` before every launch to drop the file cache (prompts for a password)
#   --enforce         exit 1 if any budget is exceeded (default: report only)
#
# Budgets (Apple silicon): installer <= 25 MB, cold start <= 1500 ms, idle RAM <= 150 MB, idle CPU
# <= 1% of one core while the window shows (docs/architecture.md). MB means 10^6 bytes throughout,
# the stricter reading of the budgets.
#
# What it launches
# ----------------
# The check build, rlx-check (studio.aisquare.rlx.check; scripts/lib/check-identity.sh), never rlx
# itself (studio.aisquare.rlx): the same code built with the config overlay
# src-tauri/tauri.check.conf.json, which changes only the identifier and the product name. macOS
# keys an app's data by its identifier, so a run never reads or writes the owner's app data, and
# rlx itself may run meanwhile (its single-instance lock is its own). Any other bundle is refused
# before anything is launched. Each launch gets a tmux socket no server listens on
# (RLXAPP_TMUX_SOCKET), a stand-in rlx first on its PATH and no login shell (SHELL empty), so the
# app never runs rlx, reads the owner's rlx home or reaches rlx's fleet server. The numbers are
# rlx's: the two bundles differ by those names only, and the app does the same work.
#
# Method
# ------
# Installer size
#   The installer is the unsigned .dmg. DMGs are built only in CI, because building
#   one opens Finder windows. Local builds use `--bundles app`, so locally the
#   script reports:
#     - the .app bundle size (the sum of its file sizes);
#     - a compressed estimate: the size of `ditto -c -k --keepParent rlx-check.app`
#       (a zip). The DMG's zlib compression lands close to it.
#   When a rlx_*.dmg newer than this tree's rlx.app is present (the macOS CI job builds
#   both, from the same code, before this runs), its byte size is reported too, with when
#   it, that rlx.app and the measured check build were made: a DMG from an earlier build
#   reads older than the check build. The budget is then checked against the DMG; otherwise
#   it is checked against the zip estimate.
#
# Cold start: launch to first window paint
#   Every run starts with the app not running. The app is launched the way Finder
#   launches it, through LaunchServices (open_check_app, scripts/lib/check-identity.sh):
#     open -n -F --env RLXAPP_STARTUP_PROBE=<file> … rlx-check.app
#   t0 is the wall-clock time that perl records immediately before it execs `open`
#   (open_check_app --t0).
#   The web UI waits for the browser's First Contentful Paint entry, which is the first
#   frame showing the placeholder screen. It converts that entry to wall-clock time
#   with performance.timeOrigin + startTime and sends it to the Rust core. The core
#   appends it to the probe file; see src/platform/firstPaint.ts and
#   src-tauri/src/probe.rs. Cold start is first paint minus t0, which covers
#   LaunchServices, process start, Tauri/WebKit setup, page load and React's first
#   render. WebKit rounds paint timestamps to 1 ms.
#   Without --purge, the OS file cache stays warm after run 1. Run 1 is therefore the
#   closest to a cold boot, and later runs show the typical relaunch. The budget is
#   checked against the median of all runs.
#
# Idle RAM (the budget's measure, as decided for rlx: phys_footprint)
#   After the timed runs, the app is launched N more times (default 3). Each launch
#   is left idle with its default window open for S seconds past first paint. Under
#   the probe, app_info reports `measuring`; the UI opens on Developer, as every
#   launch does, with its default runs and widgets. The
#   script then samples every process that belongs to the app:
#     - the app process itself;
#     - the WebKit XPC helpers that launchd started on its behalf:
#       com.apple.WebKit.WebContent, .Networking and .GPU, as listed by
#       `launchctl print pid/<app pid>`. They are not child processes by parent PID,
#       which is why launchd attributes them.
#   For each process it reads phys_footprint from footprint(1), which is the "Memory"
#   column in Activity Monitor and is what the 150 MB budget applies to. It also reads
#   the resident set size (`ps -o rss=`). RSS counts shared system framework pages
#   again in every process, so the RSS sum overstates memory; it is printed as a
#   secondary number. The budget is checked against the median of the N
#   phys_footprint totals.
#
# Idle CPU
#   In the same idle runs, the CPU time (`ps -o cputime=`) the app and those WebKit
#   helpers used from 10 s after first paint (start-up work done) to the memory
#   sample, as % of one core over that time; nothing when S is 10 or less. The
#   budget is checked against the median of the N runs.

set -euo pipefail

BUDGET_DMG_MB=25
BUDGET_COLD_MS=1500
BUDGET_RAM_MB=150
BUDGET_CPU_PCT=1
CPU_SETTLE=10

runs=5
idle_runs=3
idle_seconds=30
do_build=0
do_purge=0
enforce=0
given=""

die() {
  echo "measure-budgets: $*" >&2
  exit 2
}

usage() {
  sed -n '2,/^$/s/^# \{0,1\}//p' "$0"
  exit "${1:-0}"
}

while (($#)); do
  case "$1" in
    --build) do_build=1 ;;
    --purge) do_purge=1 ;;
    --enforce) enforce=1 ;;
    --app)
      [[ -n ${2:-} ]] || die "--app needs a bundle"
      given=$2
      shift
      ;;
    --runs)
      [[ ${2:-} =~ ^[1-9][0-9]*$ ]] || die "--runs needs a positive integer"
      runs=$2
      shift
      ;;
    --idle-runs)
      [[ ${2:-} =~ ^[1-9][0-9]*$ ]] || die "--idle-runs needs a positive integer"
      idle_runs=$2
      shift
      ;;
    --idle-seconds)
      [[ ${2:-} =~ ^[0-9]+$ ]] || die "--idle-seconds needs a non-negative integer"
      idle_seconds=$2
      shift
      ;;
    -h | --help) usage 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

[[ $(uname -s) == Darwin ]] || die "macOS only"

# Physical path (-P), so BIN matches the executable path that ps reports.
cd "$(dirname "$0")/.."
ROOT=$(pwd -P)
# shellcheck source=lib/quit-app.sh
source "$ROOT/scripts/lib/quit-app.sh"
# shellcheck source=lib/check-identity.sh
source "$ROOT/scripts/lib/check-identity.sh"
BUNDLE_DIR="$ROOT/src-tauri/target/release/bundle"
APP="$BUNDLE_DIR/macos/$CHECK_NAME.app"
if [[ -n $given ]]; then
  [[ -d $given ]] || die "no app bundle at $given"
  APP=$(cd "$given" && pwd -P)
fi

# Never next to a running rlx-check, bundled or bare, from any tree: a launch would go to it (the
# single-instance lock is the identity's). rlx itself may run: the check build is a separate app.
refuse_running_check measure-budgets
if [[ -n $given ]]; then
  require_check_app measure-budgets "$APP"
fi

if ((do_build)); then
  npm run tauri build -- --bundles app --config "$CHECK_CONFIG"
fi

[[ -f $APP/Contents/Info.plist ]] || die "no $APP; run 'npm run tauri build -- --bundles app --config $CHECK_CONFIG' or pass --build"
# Again after a build, before anything is read or launched.
require_check_app measure-budgets "$APP"
BIN="$APP/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$APP/Contents/Info.plist")"
[[ -x $BIN ]] || die "no app binary at $BIN"

# A DMG counts only if it was built from this tree's rlx.app, the same code (CI builds both in
# one run, before this). Its file is only read for its size: rlx itself is never launched.
DMG=""
STOCK_BIN="$BUNDLE_DIR/macos/rlx.app/Contents/MacOS/rlxapp"
for candidate in $(ls -t "$BUNDLE_DIR"/dmg/rlx_*.dmg 2>/dev/null || true); do
  [[ -f $STOCK_BIN && $candidate -nt $STOCK_BIN ]] && DMG=$candidate
  break
done

# The pids that run this exact binary (check_app_pids: a plain string compare on ps's
# executable path).
running_pid() {
  check_app_pids "$BIN" | head -n 1
}

# SIGTERM, then up to 10 s for it to exit, each only while the pid still runs $BIN.
quit_app() {
  local pid ended
  for pid in $(check_app_pids "$BIN"); do
    ended=0
    end_check_app "$pid" "$BIN" 100 || ended=$?
    ((ended != 1)) || die "the app (pid $pid) did not quit within 10 s of SIGTERM"
  done
}

# What the cleanup reads, set before it is trapped (set -u); the run's work dir is made only once
# it is, so no exit leaves it behind. Each step goes through cleanup_step (the lib), so one that
# fails, or that a refusal ends, is reported and the rest still run; the removal through the lib's
# remover, which refuses any path but this run's own.
WORK=""
stop_apps() {
  # The lookup is assigned first: a refusal in it then ends the step.
  local pid pids
  pids=$(check_app_pids "$BIN")
  for pid in $pids; do
    stop_check_app "$pid" "$BIN"
  done
}
cleanup() {
  # The run's status, as the EXIT trap came: a step that fails turns a pass into 1 (end_cleanup).
  local run_status=$?
  cleanup_step stop_apps
  cleanup_step remove_private_dir "$WORK" rlxapp-budgets
  end_cleanup "$run_status"
}
trap cleanup EXIT
WORK=$(mktemp -d -t rlxapp-budgets)

[[ -z $(running_pid) ]] || die "$CHECK_NAME is already running from $APP; quit it first"

# The app's stand-in rlx, and a socket no tmux server listens on.
stand_in_rlx "$WORK/bin"

# Launches the app through LaunchServices with the startup probe enabled.
# Writes the launch wall-clock time (epoch ms) to $2.
launch() {
  local probe=$1 t0_file=$2
  if ((do_purge)); then sudo purge; fi
  open_check_app "$APP" -n -F --env "RLXAPP_STARTUP_PROBE=$probe" --env "RLXAPP_TMUX_SOCKET=$WORK/rlxapp-test-no-server" \
    --env SHELL= --env "PATH=$WORK/bin:$PATH" --t0 "$t0_file"
}

# Waits up to 30 s for the first-paint line; prints "<epoch_ms> <source>".
wait_for_paint() {
  local probe=$1 line deadline=$((SECONDS + 30))
  while ((SECONDS < deadline)); do
    if line=$(grep -m 1 '^first_paint ' "$probe" 2>/dev/null); then
      sed -E 's/^first_paint epoch_ms=([0-9.]+) source=([a-z]+)$/\1 \2/' <<<"$line"
      return 0
    fi
    sleep 0.02
  done
  return 1
}

mb() { awk -v b="$1" 'BEGIN { printf "%.2f", b / 1e6 }'; }
# made <file>: its modification time, local.
made() { stat -f %Sm -t '%Y-%m-%d %H:%M:%S' "$1"; }

# The summed CPU time of the given pids, in seconds (ps cputime is [[h:]m:]s.cc).
cpu_of() {
  local total=0 p t
  for p in "$@"; do
    t=$(ps -o cputime= -p "$p" 2>/dev/null | tr -d ' ' | awk -F: '{ s = 0; for (i = 1; i <= NF; i++) s = s * 60 + $i; printf "%.2f", s }' || true)
    total=$(awk -v a="$total" -v b="${t:-0}" 'BEGIN { printf "%.2f", a + b }')
  done
  echo "$total"
}
now_ms() { node -e 'console.log(Date.now())'; }

# The WebKit helpers launchd started for the app.
helpers() {
  launchctl print "pid/$app_pid" | awk '
    /^\tservices = \{/ { inside = 1; next }
    inside && /^\t\}/ { inside = 0 }
    inside && $1 > 0 && $3 ~ /^com\.apple\.WebKit\./ { print $1 }'
}

# Reads numbers (one per line) on stdin; prints "<min> <median> <max>".
min_median_max() {
  sort -n | awk '
    { v[NR] = $1 }
    END {
      m = (NR % 2) ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2
      printf "%s %s %s\n", v[1], m, v[NR]
    }'
}
verdict() { awk -v v="$1" -v max="$2" 'BEGIN { print (v <= max ? "OK" : "OVER") }'; }

over=0
note_verdict() { [[ $1 == OK ]] || over=1; }

echo "rlx budgets"
echo "  host:  $(sysctl -n machdep.cpu.brand_string), macOS $(sw_vers -productVersion) ($(uname -m))"
echo "  app:   ${APP#"$ROOT"/} ($CHECK_ID: rlx's code under the check identity)"
echo

# 1. Installer size --------------------------------------------------------------
# The sum of the bundle's regular files' sizes (symlinks not followed).
app_bytes=$(node -e '
  const fs = require("fs");
  const size = (p) => {
    const s = fs.lstatSync(p);
    return s.isDirectory() ? fs.readdirSync(p).reduce((t, n) => t + size(p + "/" + n), 0) : s.isFile() ? s.size : 0;
  };
  console.log(size(process.argv[1]));' "$APP")
ditto -c -k --keepParent "$APP" "$WORK/rlx.zip"
zip_bytes=$(stat -f %z "$WORK/rlx.zip")
echo "installer:"
echo "  $CHECK_NAME.app bundle  $(mb "$app_bytes") MB ($app_bytes bytes)"
echo "  zip estimate        $(mb "$zip_bytes") MB ($zip_bytes bytes)"
if [[ -n $DMG ]]; then
  dmg_bytes=$(stat -f %z "$DMG")
  echo "  $(basename "$DMG")  $(mb "$dmg_bytes") MB ($dmg_bytes bytes)"
  # When it was made, next to the measured build: a DMG left from an earlier build of rlx.app
  # (made after it, so it counts) reads older than the check build.
  echo "    made $(made "$DMG"); this tree's rlx.app $(made "$STOCK_BIN"); the check build measured $(made "$BIN")"
  installer_label="dmg"
  installer_mb=$(mb "$dmg_bytes")
else
  echo "  dmg                 not built locally (DMGs are CI-only; see the macOS CI job)"
  installer_label="zip est."
  installer_mb=$(mb "$zip_bytes")
fi
installer_verdict=$(verdict "$installer_mb" "$BUDGET_DMG_MB")
note_verdict "$installer_verdict"
echo

# 2. Cold start ------------------------------------------------------------------
if ((do_purge)); then purged=', file cache purged before each'; else purged=''; fi
echo "cold start: launch -> first contentful paint, $runs run(s)$purged"
: >"$WORK/cold.txt"
for i in $(seq 1 "$runs"); do
  launch "$WORK/probe-$i.txt" "$WORK/t0-$i.txt"
  painted=$(wait_for_paint "$WORK/probe-$i.txt") || die "run $i: no first paint within 30 s"
  read -r paint source <<<"$painted"
  t0=$(cat "$WORK/t0-$i.txt")
  ms=$(awk -v p="$paint" -v t="$t0" 'BEGIN { printf "%.0f", p - t }')
  echo "$ms" >>"$WORK/cold.txt"
  printf '  run %d: %5d ms  (%s)\n' "$i" "$ms" "$source"
  quit_app
  [[ -z $(running_pid) ]] || die "run $i: the app did not quit"
  sleep 1 # let the WebKit helpers exit before the next launch
done
read -r cold_min cold_median cold_max <<<"$(min_median_max <"$WORK/cold.txt")"
cold_median=$(printf '%.0f' "$cold_median")
cold_verdict=$(verdict "$cold_median" "$BUDGET_COLD_MS")
note_verdict "$cold_verdict"
echo "  median $cold_median ms (min $cold_min, max $cold_max)"
echo

# 3. Idle RAM and CPU --------------------------------------------------------------
echo "idle memory: $idle_runs run(s), sampled ${idle_seconds} s after first paint"
: >"$WORK/footprint.txt"
: >"$WORK/rss.txt"
: >"$WORK/cpu.txt"
for i in $(seq 1 "$idle_runs"); do
  launch "$WORK/probe-idle-$i.txt" "$WORK/t0-idle-$i.txt"
  wait_for_paint "$WORK/probe-idle-$i.txt" >/dev/null || die "idle run $i: no first paint within 30 s"
  app_pid=$(running_pid)
  [[ -n $app_pid ]] || die "idle run $i: the app is not running after its first paint"
  cpu=""
  if ((idle_seconds > CPU_SETTLE)); then
    sleep "$CPU_SETTLE"
    cpu_pids="$app_pid $(helpers | tr '\n' ' ')"
    # shellcheck disable=SC2086
    { c0=$(cpu_of $cpu_pids); w0=$(now_ms); }
    sleep $((idle_seconds - CPU_SETTLE))
    # shellcheck disable=SC2086
    { c1=$(cpu_of $cpu_pids); w1=$(now_ms); }
    cpu=$(awk -v a="$c0" -v b="$c1" -v s="$w0" -v e="$w1" 'BEGIN { printf "%.2f", (b - a) / ((e - s) / 1000) * 100 }')
    echo "$cpu" >>"$WORK/cpu.txt"
  else
    sleep "$idle_seconds"
  fi
  [[ "$(running_pid)" == "$app_pid" ]] || die "idle run $i: app exited during the idle period"

  helper_pids=$(helpers)
  [[ -n $helper_pids ]] || die "idle run $i: no WebKit helper processes found for pid $app_pid"

  rss_total=0
  footprint_total=0
  ((i == 1)) && printf '  run 1 by process:\n    %-28s %15s %10s\n' process "footprint MB" "RSS MB"
  for p in $app_pid $helper_pids; do
    name=$(basename "$(ps -o comm= -p "$p")")
    rss=$(($(ps -o rss= -p "$p" | tr -d ' ') * 1024))
    fp=$(footprint --noCategories -f bytes "$p" 2>/dev/null | awk '/phys_footprint:/ { print $2; exit }' || true)
    [[ -n $fp ]] || die "idle run $i: footprint(1) could not read $name ($p)"
    rss_total=$((rss_total + rss))
    footprint_total=$((footprint_total + fp))
    ((i == 1)) && printf '    %-28s %15s %10s\n' "$name" "$(mb "$fp")" "$(mb "$rss")"
  done
  echo "$footprint_total" >>"$WORK/footprint.txt"
  echo "$rss_total" >>"$WORK/rss.txt"
  printf '  run %d: phys_footprint %7s MB   RSS %7s MB   (%d processes)   CPU %s\n' \
    "$i" "$(mb "$footprint_total")" "$(mb "$rss_total")" $((1 + $(wc -w <<<"$helper_pids"))) "${cpu:-n/a}${cpu:+% of a core}"
  quit_app
  [[ -z $(running_pid) ]] || die "idle run $i: the app did not quit"
  sleep 1
done
read -r _ fp_median _ <<<"$(min_median_max <"$WORK/footprint.txt")"
read -r _ rss_median _ <<<"$(min_median_max <"$WORK/rss.txt")"
ram_mb=$(mb "$fp_median")
ram_verdict=$(verdict "$ram_mb" "$BUDGET_RAM_MB")
note_verdict "$ram_verdict"
echo "  median phys_footprint $ram_mb MB (budget measure); median RSS $(mb "$rss_median") MB (secondary)"
if [[ -s $WORK/cpu.txt ]]; then
  read -r _ cpu_median _ <<<"$(min_median_max <"$WORK/cpu.txt")"
  cpu_median=$(printf '%.2f' "$cpu_median")
  cpu_verdict=$(verdict "$cpu_median" "$BUDGET_CPU_PCT")
  note_verdict "$cpu_verdict"
  echo "  median CPU $cpu_median% of a core (app + WebKit, from ${CPU_SETTLE} s after first paint to the sample)"
else
  cpu_median="n/a"
  cpu_verdict="not measured (--idle-seconds $idle_seconds <= $CPU_SETTLE)"
fi
calls=$(sort "$WORK/bin/rlx-calls" 2>/dev/null | uniq -c | sed -E 's/^ +//' | tr '\n' ';' || true)
echo "  rlx calls, each answered by the stand-in (never the real rlx): ${calls:-none}"
echo

# Summary --------------------------------------------------------------------------
echo "summary"
printf '  %-12s %12s   budget %-10s %s\n' "installer" "$installer_mb MB" "<= $BUDGET_DMG_MB MB" "$installer_verdict ($installer_label)"
printf '  %-12s %12s   budget %-10s %s\n' "cold start" "$cold_median ms" "<= $BUDGET_COLD_MS ms" "$cold_verdict"
printf '  %-12s %12s   budget %-10s %s\n' "idle RAM" "$ram_mb MB" "<= $BUDGET_RAM_MB MB" "$ram_verdict (phys_footprint)"
printf '  %-12s %12s   budget %-10s %s\n' "idle CPU" "$cpu_median%" "<= $BUDGET_CPU_PCT%" "$cpu_verdict"

if ((enforce && over)); then
  exit 1
fi
