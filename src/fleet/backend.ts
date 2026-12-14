/**
 * The fleet shell's backend inside the app: the Rust core, which asks rlx (src-tauri/src/rlx/).
 * Nothing here is made up; the browser preview's stand-in is ./preview.ts, and only the preview
 * and the tests use it.
 */
import { nativeFleetAct, nativeFleetBoard, nativeFleetChecked, nativeFleetCanPause, nativeFleetFollow, nativeFleetHost, nativeFleetRead, nativeFleetSetHost, nativeFleetUnfollow, nativeFleetUnwatch, nativeFleetWatch } from "../engine/adapter/native.ts";
import { nativeTerminalBackend } from "../terminal/backend.ts";
import type { FleetBackend } from "./types.ts";

export const nativeFleetBackend: FleetBackend = {
  read: nativeFleetRead,
  watch: nativeFleetWatch,
  unwatch: nativeFleetUnwatch,
  follow: nativeFleetFollow,
  unfollow: nativeFleetUnfollow,
  act: nativeFleetAct,
  checked: nativeFleetChecked,
  canPause: nativeFleetCanPause,
  board: nativeFleetBoard,
  host: nativeFleetHost,
  setHost: nativeFleetSetHost,
  terminals: nativeTerminalBackend,
};
