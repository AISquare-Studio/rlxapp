/**
 * One spelling for connectors everywhere: the claude.ai MCP server name Claude Code reports in
 * `system/init` (architecture §4), e.g. "claude.ai Slack". Agents, widgets, mounts, drafts,
 * approvals, send modes and sources all store this id; people see `connectorLabel(id)`.
 */

export type ConnectorId = string;

export const CLAUDE_AI_PREFIX = "claude.ai ";

export const SLACK: ConnectorId = "claude.ai Slack";
export const GMAIL: ConnectorId = "claude.ai Gmail";
export const LINEAR: ConnectorId = "claude.ai Linear";
export const GOOGLE_CALENDAR: ConnectorId = "claude.ai Google Calendar";
export const GOOGLE_DRIVE: ConnectorId = "claude.ai Google Drive";
// Connectors the accounts list (connector-aware accounts, task #23) that no agent uses yet.
export const MEETINGS: ConnectorId = "claude.ai Meetings";
/** The server name Claude Code reports: its tools are `mcp__claude_ai_monday_com__*`. */
export const MONDAY: ConnectorId = "claude.ai monday.com";
export const NOTION: ConnectorId = "claude.ai Notion";
export const CLAUDE_DOCS: ConnectorId = "claude.ai Claude Docs";
export const TICKTICK: ConnectorId = "claude.ai TickTick";
/** A local MCP server keeps its own name: there is no claude.ai prefix. */
export const CHROME_DEVTOOLS: ConnectorId = "chrome-devtools";
/** Read by the example declarative widgets (src/core/widgetExamples.ts). */
export const GITHUB: ConnectorId = "claude.ai GitHub";
export const HUBSPOT: ConnectorId = "claude.ai HubSpot";

/** Labels that aren't just the name: Google Drive is offered for its meeting transcripts. */
const LABELS: Record<ConnectorId, string> = {
  [GOOGLE_DRIVE]: "Meet transcripts (Google Drive)",
};

/** The connectors rlx knows by name. */
export const KNOWN_CONNECTORS: readonly ConnectorId[] = [SLACK, GMAIL, LINEAR, GOOGLE_CALENDAR, GOOGLE_DRIVE];

export function isConnectorId(value: string): boolean {
  return value.startsWith(CLAUDE_AI_PREFIX) && value.length > CLAUDE_AI_PREFIX.length;
}

/** What people see: "Slack" for "claude.ai Slack". */
export function connectorLabel(id: ConnectorId): string {
  return LABELS[id] ?? (isConnectorId(id) ? id.slice(CLAUDE_AI_PREFIX.length) : id);
}

/**
 * The id for a connector however it's written: its id, its name ("Slack") or its label ("Meet
 * transcripts (Google Drive)"), in any case, with stray spaces. A connector rlx doesn't know
 * keeps its name, under the claude.ai prefix.
 */
export function connectorId(name: string): ConnectorId {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const lower = trimmed.toLowerCase();
  const bare = lower.startsWith(CLAUDE_AI_PREFIX.toLowerCase()) ? trimmed.slice(CLAUDE_AI_PREFIX.length) : trimmed;
  const known = KNOWN_CONNECTORS.find((id) =>
    [id, id.slice(CLAUDE_AI_PREFIX.length), connectorLabel(id)].some((spelling) => spelling.toLowerCase() === lower || spelling.toLowerCase() === bare.toLowerCase()),
  );
  return known ?? `${CLAUDE_AI_PREFIX}${bare}`;
}
