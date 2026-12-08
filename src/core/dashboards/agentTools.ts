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
 * What to say instead of the command while the app runs from a place that goes when it quits
 * (the app decides: src-tauri/src/lib.rs temporary_exe): what to do, and, folded, why. On macOS
 * that's a disk image or a copy the system set aside; on Linux an AppImage's mount.
 */
export function temporaryAdvice(os: string): { todo: string; why: string } {
  return os === "macos"
    ? {
        todo: "Move rlx to Applications and open it from there to get the command.",
        why: "rlx is running from a disk image or from a copy macOS set aside, which goes when rlx quits, so a command made now would stop working.",
      }
    : {
        todo: "Open rlx from its AppImage file to get the command.",
        why: "rlx is running from its AppImage's mount, which goes when rlx quits, so a command made now would stop working.",
      };
}
