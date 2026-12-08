import { describe, expect, it } from "vitest";
import mcpRs from "../../../src-tauri/src/mcp/mod.rs?raw";
import { MCP_SERVER_NAME, registerCommand, temporaryExe } from "./agentTools.ts";

describe("agent tools", () => {
  it("registers under the name the server gives itself", () => {
    expect(mcpRs).toContain(`pub const SERVER_NAME: &str = "${MCP_SERVER_NAME}";`);
  });

  it("quotes the executable so the shell expands nothing in it: single quotes on macOS and Linux, double on Windows", () => {
    expect(registerCommand("/Applications/rlx.app/Contents/MacOS/rlxapp", "macos")).toBe("claude mcp add --scope user rlx-dashboards -- '/Applications/rlx.app/Contents/MacOS/rlxapp' mcp");
    expect(registerCommand("/home/me/$HOME `x` \\ \"q\"/it's/rlxapp", "linux")).toBe("claude mcp add --scope user rlx-dashboards -- '/home/me/$HOME `x` \\ \"q\"/it'\\''s/rlxapp' mcp");
    expect(registerCommand("C:\\Program Files\\rlx\\rlxapp.exe", "windows")).toBe('claude mcp add --scope user rlx-dashboards -- "C:\\Program Files\\rlx\\rlxapp.exe" mcp');
  });

  it("knows a place that goes away when the app quits", () => {
    expect(temporaryExe("/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/rlx.app/Contents/MacOS/rlxapp")).toBe(true);
    expect(temporaryExe("/Volumes/rlx/rlx.app/Contents/MacOS/rlxapp")).toBe(true);
    expect(temporaryExe("/tmp/.mount_rlxAbC/usr/bin/rlxapp")).toBe(true);
    expect(temporaryExe("/Applications/rlx.app/Contents/MacOS/rlxapp")).toBe(false);
    expect(temporaryExe("/home/me/Apps/rlx.AppImage")).toBe(false);
    expect(temporaryExe("C:\\Users\\me\\AppData\\Local\\rlx\\rlxapp.exe")).toBe(false);
  });
});
