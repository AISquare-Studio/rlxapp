/**
 * Mock data for FakeEngine: the connectors' read tools, the Runs screen's task scripts, and the
 * Developer screen's fleet, board and panes. Every person here is a placeholder. The general-user
 * app's fixtures (the accounts, the Slack and Gmail feeds, the briefing, chat replies, the Custom
 * HTML example) are in deprecated/src/engine/fake/data.ts.
 */
import { GITHUB, GMAIL, GOOGLE_CALENDAR, GOOGLE_DRIVE, HUBSPOT, LINEAR, SLACK } from "../../core/connectors.ts";
import type { BoardTask, Connector, FleetAgent } from "../types.ts";
import { TOOLS } from "../../core/widgetExamples.ts";

/** The signed-in Claude account `status()` reports: a label, never an email. */
export const MOCK_ACCOUNT = "slot 1 (work)";

export const CONNECTORS: Connector[] = [
  {
    id: SLACK,
    status: "connected",
    tools: [
      { name: "mcp__claude_ai_Slack__slack_search_public", access: "read" },
      { name: "mcp__claude_ai_Slack__slack_read_thread", access: "read" },
      { name: "mcp__claude_ai_Slack__slack_send_message", access: "write" },
    ],
  },
  {
    id: GMAIL,
    status: "connected",
    tools: [
      { name: "mcp__claude_ai_Gmail__search_threads", access: "read" },
      { name: "mcp__claude_ai_Gmail__get_thread", access: "read" },
      { name: "mcp__claude_ai_Gmail__create_draft", access: "write" },
    ],
  },
  {
    id: LINEAR,
    status: "connected",
    tools: [
      { name: "mcp__claude_ai_Linear__list_issues", access: "read" },
      { name: TOOLS.cycle, access: "read" },
      { name: "mcp__claude_ai_Linear__update_issue", access: "unknown" },
    ],
  },
  {
    id: GOOGLE_CALENDAR,
    status: "needs-auth",
    tools: [{ name: "mcp__claude_ai_Google_Calendar__list_events", access: "read" }],
  },
  {
    id: GITHUB,
    status: "connected",
    tools: [
      { name: TOOLS.pulls, access: "read" },
      { name: TOOLS.deployments, access: "read" },
      { name: TOOLS.release, access: "read" },
      { name: "mcp__claude_ai_GitHub__merge_pull_request", access: "write" },
    ],
  },
  {
    id: HUBSPOT,
    status: "connected",
    tools: [
      { name: TOOLS.deals, access: "read" },
      { name: TOOLS.contacts, access: "read" },
      { name: "mcp__claude_ai_HubSpot__update_deal", access: "write" },
    ],
  },
  {
    id: GOOGLE_DRIVE,
    status: "connected",
    tools: [{ name: TOOLS.file, access: "read" }],
  },
];

export const TASK_SCRIPTS: Record<string, string[]> = {
  "Weekly status report": [
    "Reading last week's #launch and #product threads…",
    "Found 23 relevant messages and 4 closed Linear issues.",
    "Grouping updates by workstream: Launch, Pricing, Hiring.",
    "Drafting the summary in your usual format.",
    "Checking the numbers against the Q3 tracker.",
    "Done: a 1-page report with 3 risks and 2 asks.",
  ],
  default: [
    "Understanding the request…",
    "Gathering context from your connectors.",
    "Working through the steps.",
    "Checking the result.",
    "Done.",
  ],
};

export const FLEET: FleetAgent[] = [
  { id: "a1", label: "manager", role: "manager", project: "web", state: "waiting", account: "Account 1", task: "Plan the pricing page release" },
  { id: "a2", label: "coder-pricing", role: "coder", project: "web", state: "live", account: "Account 1", task: "Build the pricing table" },
  { id: "a3", label: "tester-pricing", role: "tester", project: "web", state: "live", account: "Account 2", task: "Verify the pricing table" },
  { id: "a4", label: "coder-api", role: "coder", project: "api", state: "paused", account: "Account 2", task: "Rate-limit the export endpoint" },
  { id: "a5", label: "reviewer", role: "reviewer", project: "api", state: "exited", account: "Account 1" },
];

export const BOARD: BoardTask[] = [
  { id: "t1", title: "Build the pricing table", status: "doing", owner: "coder-pricing" },
  { id: "t2", title: "Verify the pricing table", status: "doing", owner: "tester-pricing" },
  { id: "t3", title: "Rate-limit the export endpoint", status: "blocked", owner: "coder-api" },
  { id: "t4", title: "Review the auth refactor", status: "review", owner: "reviewer" },
  { id: "t5", title: "Write the launch checklist", status: "todo" },
  { id: "t6", title: "Fix the flaky signup test", status: "done", owner: "coder-api" },
];

export const PANE_LINES: Record<string, string[]> = {
  a2: [
    "> Build the pricing table",
    "● Reading src/pricing/Table.tsx",
    "● Editing src/pricing/Table.tsx (+42 −8)",
    "● Running npm test -- pricing",
    "  ✓ renders three plans (12 ms)",
    "  ✓ highlights the recommended plan (4 ms)",
    "● All 14 tests pass. Opening a PR.",
  ],
  a3: [
    "> Verify the pricing table",
    "● Waiting for coder-pricing's PR",
    "● Checking out pricing-table at 3f2a9c1",
    "● Running the visual checks at 1280×800 and 390×844",
  ],
  default: ["(no output yet)"],
};
