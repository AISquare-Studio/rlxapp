/**
 * The agents' dashboard tools: `<the app's executable> mcp` serves them over stdio
 * (src-tauri/src/mcp/), and one command registers them with Claude Code.
 */

/** The name the tools are registered under (src-tauri/src/mcp/mod.rs SERVER_NAME). */
export const MCP_SERVER_NAME = "rlx-dashboards";

/** The command that registers the tools with Claude Code, for this app's executable. */
export function registerCommand(exe: string): string {
  return `claude mcp add --scope user ${MCP_SERVER_NAME} -- "${exe}" mcp`;
}
