/**
 * Mock data for FakeEngine: the connectors' read tools, the Runs screen's task scripts, and the
 * Developer screen's fleet, board and panes. Every person here is a placeholder. The general-user
 * app's fixtures (the accounts, the Slack and Gmail feeds, the briefing, chat replies, the Custom
 * HTML example) are in deprecated/src/engine/fake/data.ts.
 */
import { GITHUB, GMAIL, GOOGLE_CALENDAR, GOOGLE_DRIVE, HUBSPOT, LINEAR, SLACK } from "../../core/connectors.ts";
import type { Connector } from "../types.ts";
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
