/**
 * Demo controls: switches a fake engine offers the browser preview and the tests, so a person can
 * see states a real engine only reaches on its own. They are preview-only: a build on a real
 * engine never passes `demo` to the window, and the UI hides every demo affordance when it is
 * absent (src/screens/Pairing.test.tsx sweeps a window without it). Even in the preview, none of
 * them confirms this device's own pairing: the outside world's part in that is PreviewOutside,
 * which the window never gets.
 */

import type { ConnectorId } from "../core/connectors.ts";
import type { PendingCall } from "../core/pending.ts";
import type { PolicySet, RoutingSet } from "./types.ts";

/**
 * Who changes a routing preference from outside this app: the manager agent (`rlx accounts
 * prefer`, a CLI client), the user's terminal (rlx's TUI), the command line, or another paired app
 * device. Remote may not (`role_not_allowed`).
 */
export type RoutingWriter = "manager" | "terminal" | "cli" | "device";

/**
 * This device's pairing scenarios (unsigned builds, rlx #57's pin): paired; new (rlxd has never
 * seen it, so it asks to pair); updated (its binary changed since it was pinned); or a signed
 * build of rlx, which refuses the hash pin.
 */
export type PairingScenario = "paired" | "new" | "updated" | "signed";

/**
 * Who decides a pairing request from outside the app being paired: another paired app device
 * ("Desk PC", `gate.pair_answer` through Pending), the user at the host's CLI (`rlxd gate approve`
 * with the code, or `rlxd gate deny`), or rlx's TUI through Pending, whose Approve gets not_gate.
 */
export type PairingDecider = "device" | "host" | "tui";

/** What the outsider was told: done, or refused (`not_gate`, `wrong_code` with `triesLeft`, …). */
export type PairingOutcome = { ok: true } | { ok: false; error: string; triesLeft?: number };

/**
 * How this app was installed: `user`, a user-writable install (the macOS drag-install, the
 * per-user NSIS, the AppImage), hash-pinned the weaker way; or `protected`, a root- or
 * admin-owned one (.deb/.rpm, the MSI), which pairs on path, owner and mode with no pin.
 */
export type InstallKind = "user" | "protected";

/** The Claude Code states onboarding can show. */
export type ClaudeMock = "not-installed" | "signed-out" | "signed-in";

/**
 * The accounts the "Using account" picker can show: the brief's measured map; slot 1 (the only
 * account with Slack) usage-limited until 17:00; or Slack connected on two workspaces.
 */
export type AccountScenario = "measured" | "limited" | "two-workspaces";

export interface DemoControls {
  /** The mock Claude Code state onboarding shows. */
  claudeState(): ClaudeMock;
  setClaudeState(state: ClaudeMock): void;
  /** Makes the next Slack fetch find `count` new messages, so it takes a model turn. */
  simulateNewSlack(count?: number): void;
  /** Makes the next read of every declarative widget's source find new data. */
  simulateNewWidgetData(): void;

  // ---- "Pending on you" ----------------------------------------------------------------------
  /** A new item arrives from one of rlx's sources (a board question, a release, a pane dialog, a blocked task). */
  addPendingItem(): void;
  /** Time passes for the list (a day by default): every item ages by `ms`, then the manager makes its pass. */
  advancePendingClock(ms?: number): void;
  /** The manager's pass: it assumes the first suggested answer of every due item that isn't owner-only; returns how many. */
  assumeDue(): number;
  /** Another device opens the Pending section: the shared last-seen marker moves to the newest item. */
  openPendingElsewhere(): void;
  /**
   * Another surface decides the oldest open approval: `device`, another paired app device
   * ("Desk PC"), or `terminal`, rlx's TUI. Only a paired app device's Approve sends; the
   * terminal's gets `not_gate` and changes nothing. A Discard from either never sends.
   * Resolves with rlxd's answer to that surface, or null when no approval is open.
   *
   * With `agoMs`, the Approve was made that long ago while this app wasn't looking, so its claim
   * comes only now: past 24 h, the host refuses it (`stale_approval`) and the person confirms it
   * again here.
   */
  decideApprovalElsewhere(from: "device" | "terminal", decision: "approve" | "discard", agoMs?: number): Promise<PendingCall | null>;

  // ---- pairing this device (unsigned builds) ---------------------------------------------------
  /** This device's pairing scenario now. */
  pairingScenario(): PairingScenario;
  /** Puts this device in a pairing scenario; a request about it that was waiting is withdrawn. */
  setPairingScenario(scenario: PairingScenario): void;
  /** How this app is installed now. */
  installKind(): InstallKind;
  /** Reinstalls this app as `kind`: a fresh install, so it starts as a new device and asks to pair. */
  reinstall(kind: InstallKind): void;
  /**
   * Another app device asks to pair with this host: its request shows in Pending on the paired
   * devices. `sameCode`: a second copy of this device's own build on this host ("Second copy"),
   * pinned to the same code, so rlxd refuses this device's answer to it (`self_confirm`, rlx #713)
   * and the way is the host's CLI.
   */
  requestPairingElsewhere(options?: { sameCode?: boolean }): void;
  /**
   * Decides the oldest open pairing request of ANOTHER device ("New laptop"), from outside it.
   * Never this device's own request: no control in the window confirms this device, even in the
   * preview. Resolves with rlxd's answer to that surface, or null when no such request is open.
   */
  decidePairing(from: PairingDecider, decision: "approve" | "deny"): Promise<PairingOutcome | null>;
  /** The user enters `code` at `rlxd gate approve` for another device's oldest open request: a wrong one costs a try. Null when none is open. */
  enterPairingCode(code: string): PairingOutcome | null;
  /** Another device's oldest open pairing request expires; false when none is open. */
  expirePairing(): boolean;

  /** The accounts' scenario now. */
  /**
   * Another surface changes Auto's saved account for `connector` (null: forgets it), as
   * `settings.set` of `routing.connectors` from that client. Routing never sends anything.
   */
  changeRoutingElsewhere(who: RoutingWriter, connector: ConnectorId, account: string | null): RoutingSet;
  /** Another surface sets (or, with null, clears) a space's account in `routing.spaces`. */
  changeSpaceElsewhere(who: RoutingWriter, space: string, account: string | null): RoutingSet;
  /**
   * Another surface turns the current space's "Let Claude Code keep its own memory" on or off
   * (`policy.claude_memory`). Only `device` (another paired app device) may; the others get
   * `not_gate`. Returns rlxd's answer to that surface.
   */
  changeMemoryElsewhere(who: RoutingWriter, on: boolean): PolicySet;
  accountScenario(): AccountScenario;
  /** Switches the accounts to a scenario; their connectors' changes fire as a refresh would. */
  setAccountScenario(scenario: AccountScenario): void;
}

/**
 * The outside world, acting on THIS device's own pairing request: another paired device, the user
 * at `rlxd gate approve`, or rlx's TUI. The fake engine implements it for the tests and the
 * browser checks. It is never part of the window's services (not on DemoControls), so nothing in
 * the window can confirm this device; the browser checks reach it only through an opt-in hook
 * (`rlxPreviewOutside`, src/main.tsx).
 */
export interface PreviewOutside {
  /** Decides this device's own oldest open request from outside it; null when none is open. */
  decideOwnPairing(from: PairingDecider, decision: "approve" | "deny"): Promise<PairingOutcome | null>;
  /** The user enters `code` at `rlxd gate approve` for this device's own request; null when none is open. */
  enterOwnPairingCode(code: string): PairingOutcome | null;
  /** This device's own request expires; false when none is open. */
  expireOwnPairing(): boolean;
}
