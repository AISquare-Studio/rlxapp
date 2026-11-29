import { describe, expect, it } from "vitest";
import { chromeFor, previewWindow } from "./chrome.ts";

describe("window chrome per OS", () => {
  it("overlays the traffic lights on macOS, draws its own bar on Windows and Linux, and none in a browser", () => {
    expect(chromeFor("macos")).toEqual({ kind: "overlay", resizeEdges: false, frame: false });
    expect(chromeFor("windows")).toEqual({ kind: "custom", resizeEdges: false, frame: false });
    // Wayland gives an undecorated window no resize edges and maybe no shadow: the app draws both.
    expect(chromeFor("linux")).toEqual({ kind: "custom", resizeEdges: true, frame: true });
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
