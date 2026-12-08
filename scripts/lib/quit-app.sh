# Ending the app by its pid, and never another process: sourced by measure-budgets.sh and the
# mac-*.sh checks (macOS). Tested by quit-app.test.mjs.
#
# Once a process has exited, macOS may give its pid to a new one. So a pid is signalled only
# while it is alive and `ps` says it runs the app's binary, and that is checked again before
# the SIGKILL that follows an unanswered SIGTERM: by then the app may have exited, and its pid
# may be another process's.

# is_app <pid> <binary>: the pid is alive and runs <binary> (ps's executable path, compared as
# a plain string: the path the app was started by).
is_app() {
  [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null && [[ "$(ps -o comm= -p "$1" 2>/dev/null)" == "$2" ]]
}

# end_app_pid <pid> <binary> [tenths]: SIGTERM, only while is_app; then up to <tenths> tenths of
# a second (default 100, 10 s) for the app to exit. A quit check's step. Its status: 0 the app
# exited; 1 it still runs; 2 the pid didn't run the app, so nothing was sent.
end_app_pid() {
  local pid=$1 bin=$2 tenths=${3:-100}
  is_app "$pid" "$bin" || return 2
  kill -TERM "$pid" 2>/dev/null || return 2
  for _ in $(seq 1 "$tenths"); do
    is_app "$pid" "$bin" || return 0
    sleep 0.1
  done
  if is_app "$pid" "$bin"; then return 1; fi
  return 0
}

# quit_app_pid <pid> <binary> [tenths]: end_app_pid, then SIGKILL if the app still runs. Each
# signal goes only while is_app; nothing is sent once the pid runs anything else.
quit_app_pid() {
  local ended=0
  end_app_pid "$1" "$2" "${3:-100}" || ended=$?
  if ((ended == 1)) && is_app "$1" "$2"; then kill -9 "$1" 2>/dev/null || true; fi
  return 0
}
