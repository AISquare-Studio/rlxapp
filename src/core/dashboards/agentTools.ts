/**
 * The agents' dashboard tools: `<the app's executable> mcp` serves them over stdio
 * (src-tauri/src/mcp/), and one command registers them with Claude Code.
 */

/** The name the tools are registered under (src-tauri/src/mcp/mod.rs SERVER_NAME). */
export const MCP_SERVER_NAME = "rlx-dashboards";

/**
 * The command that registers the tools with Claude Code, for this app's executable. The path is
 * quoted for the OS's shell: single quotes on macOS and Linux (nothing inside is expanded; a
 * quote is written '\''), double quotes on Windows (a path there can't hold one).
 */
export function registerCommand(exe: string, os: string): string {
  const quoted = os === "windows" ? `"${exe}"` : `'${exe.replaceAll("'", "'\\''")}'`;
  return `claude mcp add --scope user ${MCP_SERVER_NAME} -- ${quoted} mcp`;
}

/**
 * Whether the app runs from a place that goes away when it quits, so a command naming it would
 * register a server that's gone: a disk image (/Volumes/…), a copy macOS moved aside before
 * opening it (App Translocation), or an AppImage's mount.
 */
export function temporaryExe(exe: string): boolean {
  return exe.includes("/AppTranslocation/") || exe.startsWith("/Volumes/") || exe.startsWith("/tmp/.mount_");
}
