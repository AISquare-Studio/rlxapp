/**
 * Example widget specs: what an agent describes when asked for a widget, one per layout (and two
 * for text: a connector read and an agent's output). Home's default "Open pull requests" is the
 * first. The FakeEngine's WidgetAuthor answers with these; a real agent writes its own, which the
 * core validates the same way (./widgetSpec.ts).
 */
import { GITHUB, GMAIL, GOOGLE_DRIVE, HUBSPOT, LINEAR } from "./connectors.ts";
import type { WidgetSpec } from "./widgetSpec.ts";

export const TOOLS = {
  pulls: "mcp__claude_ai_GitHub__search_pull_requests",
  deployments: "mcp__claude_ai_GitHub__list_deployments",
  release: "mcp__claude_ai_GitHub__get_release",
  threads: "mcp__claude_ai_Gmail__search_threads",
  deals: "mcp__claude_ai_HubSpot__search_deals",
  contacts: "mcp__claude_ai_HubSpot__contacts_report",
  issues: "mcp__claude_ai_Linear__list_issues",
  cycle: "mcp__claude_ai_Linear__get_cycle",
  file: "mcp__claude_ai_Google_Drive__read_file_content",
} as const;

export const OPEN_PRS_SPEC: WidgetSpec = {
  specVersion: 1,
  id: "open-prs",
  title: "Open pull requests",
  icon: "board",
  source: { kind: "connector", connector: GITHUB, tool: TOOLS.pulls, input: { query: "is:open is:pr review-requested:@me" } },
  refresh: { everyMin: 15 },
  mode: "silent",
  link: "https://github.com/pulls/review-requested",
  layout: { kind: "list", items: "items", title: "title", subtitle: "repo", link: "url" },
  empty: "No pull requests are waiting on you.",
};

export const EXAMPLE_SPECS: WidgetSpec[] = [
  OPEN_PRS_SPEC,
  {
    specVersion: 1,
    id: "unread-by-sender",
    title: "Unread by sender",
    icon: "inbox",
    source: { kind: "connector", connector: GMAIL, tool: TOOLS.threads, input: { query: "is:unread in:inbox", groupBy: "sender", limit: 6 } },
    refresh: { everyMin: 15 },
    mode: "silent",
    layout: { kind: "chart", chart: "bar", points: "senders", x: "name", y: "unread" },
    empty: "Nothing unread. Inbox zero.",
  },
  {
    specVersion: 1,
    id: "deals-this-week",
    title: "Deals this week",
    icon: "sparkle",
    source: { kind: "connector", connector: HUBSPOT, tool: TOOLS.deals, input: { closeDate: "this_week", stage: "open" } },
    refresh: { everyMin: 60 },
    mode: "loud",
    layout: { kind: "metric", value: "count", delta: "change", label: "closing this week", better: "up" },
    empty: "No deals close this week.",
  },
  {
    specVersion: 1,
    id: "todays-checklist",
    title: "Today's checklist",
    icon: "tasks",
    source: { kind: "connector", connector: LINEAR, tool: TOOLS.issues, input: { assignee: "me", due: "today" } },
    refresh: { everyMin: 30 },
    mode: "silent",
    layout: { kind: "checklist", items: "issues", text: "title", done: "completed" },
    empty: "Nothing due today.",
  },
  {
    specVersion: 1,
    id: "sprint-progress",
    title: "Sprint progress",
    icon: "fleet",
    source: { kind: "connector", connector: LINEAR, tool: TOOLS.cycle, input: { team: "Launch", cycle: "current" } },
    refresh: { everyMin: 60 },
    mode: "silent",
    layout: { kind: "progress", value: "cycle.completed", max: "cycle.scope", label: "issues done" },
    empty: "No cycle is running.",
  },
  {
    specVersion: 1,
    id: "recent-deploys",
    title: "Recent deploys",
    icon: "send",
    source: { kind: "connector", connector: GITHUB, tool: TOOLS.deployments, input: { environment: "production", limit: 5 } },
    refresh: { everyMin: 15 },
    mode: "silent",
    layout: {
      kind: "table",
      rows: "deployments",
      columns: [
        { label: "Service", field: "service" },
        { label: "Status", field: "status" },
        { label: "When", field: "when" },
      ],
      link: "url",
    },
    empty: "No deploys yet.",
  },
  {
    specVersion: 1,
    id: "signups-this-week",
    title: "Signups this week",
    icon: "home",
    source: { kind: "connector", connector: HUBSPOT, tool: TOOLS.contacts, input: { metric: "signups", range: "7d" } },
    refresh: { everyMin: 240 },
    mode: "silent",
    layout: { kind: "chart", chart: "line", points: "days", x: "day", y: "signups" },
    empty: "No signups yet this week.",
  },
  {
    specVersion: 1,
    id: "next-release",
    title: "Next release",
    icon: "info",
    source: { kind: "connector", connector: GITHUB, tool: TOOLS.release, input: { tag: "next" } },
    refresh: { everyMin: 60 },
    mode: "silent",
    layout: {
      kind: "keyValue",
      fields: [
        { label: "Version", field: "release.version" },
        { label: "Status", field: "release.status" },
        { label: "Code freeze", field: "release.freeze" },
        { label: "Owner", field: "release.owner" },
      ],
    },
    empty: "No release is planned.",
  },
  {
    specVersion: 1,
    id: "launch-plan",
    title: "Launch plan",
    icon: "chat",
    source: { kind: "connector", connector: GOOGLE_DRIVE, tool: TOOLS.file, input: { fileId: "launch-plan", format: "markdown" } },
    refresh: { everyMin: 60 },
    mode: "silent",
    layout: { kind: "text", text: "content" },
    empty: "The launch plan is empty.",
  },
  {
    specVersion: 1,
    id: "pipeline-notes",
    title: "Pipeline notes",
    icon: "chat",
    source: { kind: "agent", agentId: "gtm-agent" },
    refresh: { everyMin: 60 },
    mode: "silent",
    layout: { kind: "text", text: "notes" },
    empty: "No notes yet. They appear after the GTM agent's next run.",
  },
];
