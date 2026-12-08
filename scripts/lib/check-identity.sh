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

CHECK_CONFIG=src-tauri/tauri.check.conf.json
CHECK_ID=studio.aisquare.rlx.check
CHECK_NAME=rlx-check
STOCK_ID=studio.aisquare.rlx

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
# lsappinfo, or as any process inside a <product name>.app bundle (the build directory's,
# /Applications', or another copy). Prints what it found, or nothing.
app_running() {
  local asn procs
  asn=$(lsappinfo find "bundleID=$1" 2>/dev/null || true)
  procs=$(pgrep -fl "/$2\\.app/Contents/MacOS/" 2>/dev/null || true)
  echo "$asn $procs" | tr '\n' ' ' | sed -E 's/  +/ /g; s/^ //; s/ $//'
}

# bundle_id <app.app>: the bundle's CFBundleIdentifier, or nothing.
bundle_id() {
  plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist" 2>/dev/null || true
}

# require_check_app <who> <app.app | binary>: returns only when it is a check build. Otherwise it
# says why and exits 2, so the caller has launched nothing.
#   - A bundle, or a binary inside one: the bundle's identifier is CHECK_ID (macOS and WebKit key
#     their data by it), and so is its binary's, below.
#   - A binary: Tauri compiles the config's identifier in (Tauri's data dir comes from it), so a
#     check build's binary holds CHECK_ID. rlx's own never does: nothing else names it.
# Each script makes the variable it vetted readonly on the next line, and the executable it
# derives from it as soon as it is set: bash then refuses any later change to either, so what
# the script launches, finds and ends stays the app vetted here.
require_check_app() {
  local who=$1 target=${2%/} bundle="" bin="" id
  case "$target" in
    *.app) bundle=$target ;;
    *.app/Contents/MacOS/*) bundle=${target%%.app/Contents/MacOS/*}.app bin=$target ;;
    *) bin=$target ;;
  esac
  if [[ -n "$bundle" ]]; then
    id=$(bundle_id "$bundle")
    if [[ "$id" != "$CHECK_ID" ]]; then
      refuse_app "$who" "$bundle is ${id:-no app bundle}, not $CHECK_ID"
    fi
    [[ -n "$bin" ]] || bin="$bundle/Contents/MacOS/$(plutil -extract CFBundleExecutable raw -o - "$bundle/Contents/Info.plist" 2>/dev/null || true)"
  fi
  if [[ ! -f "$bin" ]] || ! LC_ALL=C grep -qaF "$CHECK_ID" "$bin"; then
    refuse_app "$who" "$bin wasn't built as $CHECK_ID"
  fi
}
refuse_app() {
  echo "$1: $2." >&2
  echo "A check runs only the check build ($CHECK_NAME, $CHECK_ID), never rlx itself ($STOCK_ID): macOS and WebKit keep the owner's app data under rlx's identifier." >&2
  echo "Build it with --config $CHECK_CONFIG (the script's --build does)." >&2
  exit 2
}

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
