import { describe, expect, it } from "vitest";
import mcpRs from "../../../src-tauri/src/mcp/mod.rs?raw";
import { MCP_SERVER_NAME, registerCommand } from "./agentTools.ts";

describe("agent tools", () => {
  it("registers under the name the server gives itself", () => {
    expect(mcpRs).toContain(`pub const SERVER_NAME: &str = "${MCP_SERVER_NAME}";`);
  });

  it("quotes the executable, so a path with spaces registers whole", () => {
    expect(registerCommand("C:\\Program Files\\rlx\\rlxapp.exe")).toBe('claude mcp add --scope user rlx-dashboards -- "C:\\Program Files\\rlx\\rlxapp.exe" mcp');
  });
});
