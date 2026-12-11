/**
 * Demo controls: switches a fake engine offers the browser preview and the tests, so a person can
 * see states a real engine only reaches on its own. They are preview-only: a build on a real
 * engine never passes `demo` to the window, and the UI hides every demo affordance when it is
 * absent. The general-user app's controls (pairing, Pending, routing, accounts, the Slack digest,
 * onboarding's Claude Code states) are in deprecated/src/engine/demo.ts.
 */

export interface DemoControls {
  /** Makes the next read of every declarative widget's source find new data. */
  simulateNewWidgetData(): void;
}
