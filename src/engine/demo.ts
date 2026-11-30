/**
 * Demo controls: switches a fake engine offers the browser preview and the tests, so a person can
 * see states a real engine only reaches on its own. A real engine has none, and the UI hides
 * every demo affordance when they are absent.
 */

import type { PendingCall } from "../core/pending.ts";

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
   */
  decideApprovalElsewhere(from: "device" | "terminal", decision: "approve" | "discard"): Promise<PendingCall | null>;
  /** The accounts' scenario now. */
  accountScenario(): AccountScenario;
  /** Switches the accounts to a scenario; their connectors' changes fire as a refresh would. */
  setAccountScenario(scenario: AccountScenario): void;
}
