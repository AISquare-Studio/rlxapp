import { describe, expect, it } from "vitest";
import { chromeFor, previewWindow } from "./chrome.ts";

describe("window chrome per OS", () => {
  it("overlays the traffic lights on macOS, draws its own bar on Windows and Linux, and none in a browser", () => {
    expect(chromeFor("macos")).toEqual({ kind: "overlay", frame: false });
    expect(chromeFor("windows")).toEqual({ kind: "custom", frame: false });
    // A compositor may draw an undecorated window no shadow: Linux draws its own 1 px frame.
    expect(chromeFor("linux")).toEqual({ kind: "custom", frame: true });
    expect(chromeFor("browser").kind).toBe("none");
  });

  it("previews an OS's bar in the browser, with a maximize that only flips a flag", async () => {
    const window = previewWindow("linux");
    expect((await window.chrome()).kind).toBe("custom");
    const seen: boolean[] = [];
    const off = window.onMaximizedChange((m) => seen.push(m));
    await window.toggleMaximize();
    await window.toggleMaximize();
    off();
    expect(seen).toEqual([true, false]);
    expect(await previewWindow("").chrome()).toMatchObject({ kind: "none" });
  });
});
