import { describe, expect, it } from "vitest";
import mcpRs from "../../../src-tauri/src/mcp/mod.rs?raw";
import { MCP_SERVER_NAME, registerCommand, temporaryAdvice } from "./agentTools.ts";

describe("agent tools", () => {
  it("registers under the name the server gives itself", () => {
    expect(mcpRs).toContain(`pub const SERVER_NAME: &str = "${MCP_SERVER_NAME}";`);
  });

  it("quotes the executable so the shell expands nothing in it: single quotes on macOS and Linux, double on Windows", () => {
    expect(registerCommand("/Applications/rlx.app/Contents/MacOS/rlxapp", "macos")).toBe("claude mcp add --scope user rlx-dashboards -- '/Applications/rlx.app/Contents/MacOS/rlxapp' mcp");
    expect(registerCommand("/home/me/$HOME `x` \\ \"q\"/it's/rlxapp", "linux")).toBe("claude mcp add --scope user rlx-dashboards -- '/home/me/$HOME `x` \\ \"q\"/it'\\''s/rlxapp' mcp");
    expect(registerCommand("C:\\Program Files\\rlx\\rlxapp.exe", "windows")).toBe('claude mcp add --scope user rlx-dashboards -- "C:\\Program Files\\rlx\\rlxapp.exe" mcp');
  });

  it("says what to do in the platform's own words when the app runs from a place that goes when it quits", () => {
    expect(temporaryAdvice("macos").todo).toBe("Move rlx to Applications and open it from there to get the command.");
    expect(temporaryAdvice("macos").why).toMatch(/disk image .* copy macOS set aside/);
    expect(temporaryAdvice("linux").todo).toBe("Open rlx from its AppImage file to get the command.");
    expect(temporaryAdvice("linux").why).toMatch(/AppImage's mount/);
    expect(temporaryAdvice("linux").todo).not.toMatch(/Applications|macOS/);
  });
});
