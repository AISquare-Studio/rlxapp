# An idle check's measures on macOS, shared by scripts/mac-dashboard-idle.sh and
# scripts/mac-fleet-idle.sh: CPU time and memory of the check app, its WebKit processes and its
# tmux clients, WindowServer's CPU, a trace of WebKit's GPU process (--gpu-trace) and paired
# rounds of two states (--ab). check-identity.sh sources it, so a script reaches it through that
# lib, and check-identity.test.mjs holds it to the same allow-list as the scripts.
#
# It finds only the check app's own processes, from the pid the script started it as (app_pid,
# from start_check_app), the script's own tmux server (server_pid) and the screen's compositor,
# all read-only; it launches, drives and signals nothing. Its files go in the script's temp dir
# (work). A script sets, before it samples: app_pid, server_pid, work, idle (the seconds a sample
# lasts) and gpu_trace (1 to trace the GPU process).
#
# CPU is ps cputime over a sample, in % of one core; memory is phys_footprint (footprint(1)),
# MB = 10^6 bytes. WindowServer's CPU is the whole screen's, every app's: Core Animation runs a
# page's accelerated animations there, so work moved off the page shows up in it. Read it as one
# state against another on the same machine.

# idle_begin: a run's measures start empty: its samples, the GPU process's trace and the seconds
# above its level ($work/samples.txt, gpu.tsv, gpu-above.tsv).
idle_begin() { : >"$work/samples.txt"; : >"$work/gpu.tsv"; : >"$work/gpu-above.tsv"; }

# idle_seconds: ps cputime ([[h:]m:]s.cc) on stdin, as seconds.
idle_seconds() { awk -F: '{ s = 0; for (i = 1; i <= NF; i++) s = s * 60 + $i; printf "%.2f", s }'; }

# idle_cpu <pid…>: their CPU seconds, summed; a pid that is gone counts 0.
idle_cpu() {
  local total=0 p t
  for p in "$@"; do
    t=$(ps -o cputime= -p "$p" 2>/dev/null | tr -d ' ' | idle_seconds || echo 0)
    total=$(awk -v a="$total" -v b="${t:-0}" 'BEGIN { printf "%.2f", a + b }')
  done
  echo "$total"
}

# idle_webkit [WebContent | GPU | other]: the app's WebKit processes, or those of one kind.
idle_webkit() {
  launchctl print "pid/$app_pid" | awk -v kind="${1-}" '
    /^\tservices = \{/ { inside = 1; next }
    inside && /^\t\}/ { inside = 0 }
    inside && $1 > 0 && $3 ~ /^com\.apple\.WebKit\./ {
      is = $3 ~ /^com\.apple\.WebKit\.WebContent/ ? "WebContent" : $3 ~ /^com\.apple\.WebKit\.GPU/ ? "GPU" : "other"
      if (kind == "" || kind == is) print $1
    }'
}

# idle_window_server: the screen's compositor, the whole session's.
idle_window_server() { pgrep -x WindowServer || true; }

# idle_clients: the app's tmux control clients (the fleet watcher, and a client per open view).
idle_clients() { pgrep -P "$app_pid" -x tmux || true; }

# idle_footprint <pid…>: their phys_footprint in bytes, summed.
idle_footprint() {
  local total=0 p fp
  for p in "$@"; do
    fp=$(footprint --noCategories -f bytes "$p" 2>/dev/null | awk '/phys_footprint:/ { print $2; exit }' || true)
    total=$((total + ${fp:-0}))
  done
  echo "$total"
}

# idle_pct <cpu before> <cpu after>: % of one core over a sample of $idle seconds.
idle_pct() { awk -v a="$1" -v b="$2" -v s="$idle" 'BEGIN { printf "%.2f", (b - a) / s * 100 }'; }
idle_mb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1e6 }'; }
idle_now_ms() { node -e 'console.log(Date.now())'; }

# idle_sample <state>: one state's sample. 10 s for the change of state to settle, then $idle s
# of CPU for the app, its WebKit processes (WebContent, GPU and the rest apart), its tmux
# clients, the tmux server and WindowServer; memory at the end; and with gpu_trace, the GPU
# process's trace through it. Appends a row to $work/samples.txt (tab-separated: state, start
# and end in epoch ms, app %, WebContent %, GPU %, other WebKit %, clients %, server %, total %,
# WindowServer %, memory MB, the GPU process's floor / median / peak, clients) and sets
# IDLE_LINE to a summary for the script to say.
idle_sample() {
  local state=$1 h hc hg ho c ws a0 wc0 wg0 wo0 c0 s0 x0 a1 wc1 wg1 wo1 c1 s1 x1 t0 t1 total mem gpu=""
  pause 10 # the change of state settles
  h=$(idle_webkit | xargs)
  hc=$(idle_webkit WebContent | xargs)
  hg=$(idle_webkit GPU | xargs)
  ho=$(idle_webkit other | xargs)
  c=$(idle_clients | xargs)
  ws=$(idle_window_server | head -1)
  t0=$(idle_now_ms)
  # shellcheck disable=SC2086
  { a0=$(idle_cpu "$app_pid"); wc0=$(idle_cpu $hc); wg0=$(idle_cpu $hg); wo0=$(idle_cpu $ho); c0=$(idle_cpu $c); s0=$(idle_cpu "$server_pid"); x0=$(idle_cpu $ws); }
  ((gpu_trace)) && idle_gpu_start "$state" "$idle" "$hg"
  pause "$idle"
  # shellcheck disable=SC2086
  { a1=$(idle_cpu "$app_pid"); wc1=$(idle_cpu $hc); wg1=$(idle_cpu $hg); wo1=$(idle_cpu $ho); c1=$(idle_cpu $c); s1=$(idle_cpu "$server_pid"); x1=$(idle_cpu $ws); }
  t1=$(idle_now_ms)
  if ((gpu_trace)); then
    idle_gpu_end "$state"
    gpu=$IDLE_GPU_SUMMARY
  fi
  total=$(awk -v a="$a0" -v b="$a1" -v c="$wc0" -v d="$wc1" -v e="$wg0" -v f="$wg1" -v g="$wo0" -v k="$wo1" -v m="$c0" -v n="$c1" -v o="$s0" -v q="$s1" -v s="$idle" \
    'BEGIN { printf "%.2f", ((b - a) + (d - c) + (f - e) + (k - g) + (n - m) + (q - o)) / s * 100 }')
  # shellcheck disable=SC2086
  mem=$(idle_footprint "$app_pid" $h $(idle_clients | xargs))
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$state" "$t0" "$t1" "$(idle_pct "$a0" "$a1")" "$(idle_pct "$wc0" "$wc1")" \
    "$(idle_pct "$wg0" "$wg1")" "$(idle_pct "$wo0" "$wo1")" "$(idle_pct "$c0" "$c1")" "$(idle_pct "$s0" "$s1")" "$total" "$(idle_pct "$x0" "$x1")" \
    "$(idle_mb "$mem")" "${gpu:-not traced}" "$(idle_clients | wc -l | tr -d ' ')" >>"$work/samples.txt"
  IDLE_LINE="$state: total ${total}% of a core, WindowServer $(idle_pct "$x0" "$x1")%, $(idle_mb "$mem") MB$(idle_gpu_note "$gpu")"
}

# idle_gpu_note <what the trace gave>: the GPU process's part of a state's line, or nothing
# untraced.
idle_gpu_note() {
  if [[ $1 == "no GPU process" ]]; then printf ', no GPU process'; elif [[ -n $1 ]]; then printf ', GPU process: %s' "$1"; fi
}

# The GPU process's trace (--gpu-trace): its phys_footprint about every 0.5 s through each
# sample (footprint --sample, which is best effort: the times come from its own Time: stamps),
# gathered in $work/gpu.tsv as state, s into the sample, MB. A rendering update, however small,
# wakes the GPU process and lifts its footprint for about a second, so the trace shows whether
# the page still repaints while it idles.

# idle_gpu_start <state> <seconds> <GPU pids>: traces the first GPU process for <seconds>, in the
# background, into $work/gpu-<state>.txt; IDLE_GPU_TRACE is that trace's pid, or empty when there
# is no GPU process. On a HUP, INT or TERM the run ends at once and the trace may go on for up
# to <seconds>: it only reads the GPU process, its output is a file in $work (gone with it), and
# it ends on its own.
idle_gpu_start() {
  local state=$1 seconds=$2 gpu=${3-}
  IDLE_GPU_TRACE=""
  [[ -n "$gpu" ]] || return 0
  footprint --noCategories -f bytes --sample 0.5 --sample-duration "$seconds" "${gpu%% *}" >"$work/gpu-$state.txt" 2>/dev/null &
  IDLE_GPU_TRACE=$!
}

# idle_gpu_end <state>: waits for the state's trace (call it in the script's own shell, not in
# $( ): the trace is its child), adds its samples to $work/gpu.tsv, and sets IDLE_GPU_SUMMARY to
# the state's floor / median / peak, "no samples", or "no GPU process".
idle_gpu_end() {
  local state=$1
  if [[ -z "${IDLE_GPU_TRACE-}" ]]; then
    IDLE_GPU_SUMMARY="no GPU process"
    return 0
  fi
  wait "$IDLE_GPU_TRACE" || true
  # A sample past midnight reads a day on.
  awk -v state="$state" '
    /^Time: / { split($3, hms, ":"); t = hms[1] * 3600 + hms[2] * 60 + hms[3]; if (t0 != "" && t < t0) t += 86400; if (t0 == "") t0 = t }
    /phys_footprint:/ && t0 != "" { printf "%s\t%.1f\t%.1f\n", state, t - t0, $2 / 1e6 }' "$work/gpu-$state.txt" >>"$work/gpu.tsv"
  # Its seconds above the run's level come once every state is in (idle_gpu_level).
  IDLE_GPU_SUMMARY=$(idle_gpu_durations "$state" | sort -n | awk -F '\t' '
    { v[NR] = $1 }
    END {
      if (NR == 0) { print "no samples"; exit }
      printf "%.1f / %.1f / %.1f MB", v[1], v[int((NR + 1) / 2)], v[NR]
    }')
}

# idle_gpu_durations <state>: each of its GPU samples as MB, then the seconds it counts for.
# footprint samples when it can, not every 0.5 s on the dot: each counts for the time until the
# next one by their stamps (the last, for their mean gap), so the seconds are real.
idle_gpu_durations() {
  [[ -f "$work/gpu.tsv" ]] || return 0
  awk -v state="$1" -F '\t' '
    $1 == state { if (n++) print v "\t" ($2 - t); else first = $2; t = $2; v = $3 }
    END { if (n) print v "\t" (n > 1 ? (t - first) / (n - 1) : 0) }' "$work/gpu.tsv"
}

# idle_gpu_level <state…>: the GPU process's seconds above one level for the whole run, set once
# every state is in: twice the run's lowest sample, which a hidden state's floor gives, where
# nothing draws. Against each state's own floor, a state held high all through would read 0 s,
# as a quiet one does. Writes $work/gpu-above.tsv (each state, "S s of T") and sets
# IDLE_GPU_LEVEL, IDLE_GPU_LOW, IDLE_GPU_LOW_STATE and IDLE_GPU_HIDDEN (samples from a state
# named hidden); IDLE_GPU_LEVEL stays empty when there are no samples.
idle_gpu_level() {
  local state
  : >"$work/gpu-above.tsv"
  IDLE_GPU_LEVEL=""
  [[ -s "$work/gpu.tsv" ]] || return 0
  read -r IDLE_GPU_LEVEL IDLE_GPU_LOW IDLE_GPU_LOW_STATE IDLE_GPU_HIDDEN <<<"$(awk -F '\t' '
    NR == 1 || $3 < low { low = $3; at = $1 }
    $1 == "hidden" { hidden++ }
    END { printf "%.1f %.1f %s %d", 2 * low, low, at, hidden }' "$work/gpu.tsv")"
  for state in "$@"; do
    idle_gpu_durations "$state" | awk -F '\t' -v state="$state" -v level="$IDLE_GPU_LEVEL" '
      { span += $2; if ($1 > level + 0) above += $2 }
      END { if (NR) printf "%s\t%.1f s of %.1f\n", state, above, span }' >>"$work/gpu-above.tsv"
  done
}

# idle_gpu_said: the level and each state's seconds above it, in a line for the script to say.
idle_gpu_said() {
  local without=""
  ((IDLE_GPU_HIDDEN)) || without="; no hidden sample set it, so it may be too high"
  echo "GPU process above $IDLE_GPU_LEVEL MB (twice the run's lowest sample, $IDLE_GPU_LOW MB, $IDLE_GPU_LOW_STATE$without): $(awk -F '\t' '{ printf "%s%s %s", (NR > 1 ? ", " : ""), $1, $2 }' "$work/gpu-above.tsv")"
}

# idle_gpu_report: the report's part on the trace: the level, and each state's series, one mark
# a second.
idle_gpu_report() {
  if [[ ! -s "$work/gpu.tsv" ]]; then
    echo
    echo "GPU process: no samples (no GPU process found in any state, or footprint read none)."
    return 0
  fi
  echo
  echo "GPU process level: $IDLE_GPU_LEVEL MB, twice the run's lowest sample ($IDLE_GPU_LOW MB, in the $IDLE_GPU_LOW_STATE state). The table counts each state's seconds above this one level, so a state held high all through counts them all."
  if ((IDLE_GPU_HIDDEN == 0)); then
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
    }' "$work/gpu.tsv"
  echo '```'
}

# Paired rounds (--ab): two states, A then B, 10 s each, N times; the script puts the app in each
# state and calls idle_ab_half for it, and keeps each round as a line of $work/ab.txt (round, A's
# two values, B's two). The screen's other load swings from minute to minute; within a round it
# mostly cancels, so the mean A-minus-B difference, with its standard error, is what A costs
# over B.

# idle_ab_half: one half of a round: 3 s to settle, then 10 s; prints WindowServer's CPU and the
# app's (app + WebKit) over those 10 s, % of one core, tab-separated.
idle_ab_half() {
  local h ws a0 w0 a1 w1
  pause 3
  # shellcheck disable=SC2086
  { h=$(idle_webkit | xargs); ws=$(idle_window_server | head -1); a0=$(idle_cpu "$app_pid" $h); w0=$(idle_cpu $ws); }
  pause 10
  # shellcheck disable=SC2086
  { a1=$(idle_cpu "$app_pid" $h); w1=$(idle_cpu $ws); }
  printf '%s\t%s' "$(awk -v a="$w0" -v b="$w1" 'BEGIN { printf "%.2f", (b - a) / 10 * 100 }')" "$(awk -v a="$a0" -v b="$a1" 'BEGIN { printf "%.2f", (b - a) / 10 * 100 }')"
}

# idle_ab_report <rounds file> <A> <B> <what A over B costs>: the report's part on the rounds:
# the mean A-minus-B difference with its standard error, then each round.
idle_ab_report() {
  local file=$1 a=$2 b=$3 what=$4 n stats mw ew wa wb ma ea
  n=$(wc -l <"$file" | tr -d ' ')
  echo
  echo "$a minus $b, $n rounds of 10 s each way (mean ± standard error, % of one core): $what."
  echo
  stats=$(awk -F '\t' '
    { n++; dw = $2 - $4; da = $3 - $5; sw += dw; sw2 += dw * dw; sa += da; sa2 += da * da; wa += $2; wb += $4 }
    # The standard error of a mean; rounding can take the variance of equal rounds just below 0.
    function se(sum2, mean) { var = (sum2 - n * mean * mean) / (n - 1) / n; return var > 0 ? sqrt(var) : 0 }
    END {
      if (n < 2) exit
      mw = sw / n; ma = sa / n
      printf "%+.2f %.2f %.2f %.2f %+.2f %.2f", mw, se(sw2, mw), wa / n, wb / n, ma, se(sa2, ma)
    }' "$file")
  if [[ -z "$stats" ]]; then
    echo "(too few rounds)"
  else
    read -r mw ew wa wb ma ea <<<"$stats"
    # ps reads CPU time to 10 ms, so a 10 s half steps by 0.1 %: rounds that agree to within
    # that give an error of 0.00, which is below what ps can tell, not none.
    if [[ $ew == 0.00 ]]; then ew="<0.1 (below ps resolution)"; fi
    if [[ $ea == 0.00 ]]; then ea="<0.1 (below ps resolution)"; fi
    echo "| | $a − $b | $a / $b (mean) |"
    echo "|---|---|---|"
    echo "| WindowServer | $mw ± $ew | $wa / $wb |"
    echo "| App + WebKit | $ma ± $ea | |"
    echo
    echo "ps reads CPU time to 10 ms, so each half's value steps by 0.1 % of a core."
  fi
  echo
  echo "Each round (% of one core). WindowServer is the whole screen's: a round far from the others is other windows drawing, not this one."
  echo
  local la lb
  la=$(printf '%s' "$a" | tr '[:upper:]' '[:lower:]')
  lb=$(printf '%s' "$b" | tr '[:upper:]' '[:lower:]')
  echo "| Round | WindowServer $la | App + WebKit $la | WindowServer $lb | App + WebKit $lb |"
  echo "|---|---|---|---|---|"
  local round ws_a app_a ws_b app_b
  while read -r round ws_a app_a ws_b app_b; do
    echo "| $round | $ws_a | $app_a | $ws_b | $app_b |"
  done <"$file"
}
