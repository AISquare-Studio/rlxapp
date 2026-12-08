/**
 * The fleet shell's backend inside the app: the Rust core, which asks rlx (src-tauri/src/rlx/).
 * Nothing here is made up; the browser preview's stand-in is ./preview.ts, and only the preview
 * and the tests use it.
 */
import { nativeFleetAct, nativeFleetBoard, nativeFleetHost, nativeFleetRead, nativeFleetSetHost, nativeFleetUnwatch, nativeFleetWatch } from "../engine/adapter/native.ts";
import { nativeTerminalBackend } from "../terminal/backend.ts";
import type { FleetBackend } from "./types.ts";

export const nativeFleetBackend: FleetBackend = {
  read: nativeFleetRead,
  watch: nativeFleetWatch,
  unwatch: nativeFleetUnwatch,
  act: nativeFleetAct,
  board: nativeFleetBoard,
  host: nativeFleetHost,
  setHost: nativeFleetSetHost,
  terminals: nativeTerminalBackend,
};
