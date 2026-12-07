import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { OPEN_PRS_SPEC } from "../../core/widgetExamples.ts";
import { browserPlatform } from "../../platform/index.ts";
import { DEFAULT_SETTINGS } from "../../state/model.ts";
import { fakeServices } from "../../test/fakeServices.ts";
import { openDashboard } from "../../test/dashboard.ts";

// R2: the view step runs inside the tile's error boundary, so even a throw there costs only that tile.
vi.mock("./view.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./view.ts")>();
  return {
    ...real,
    viewOf: () => {
      throw new Error("view failed");
    },
  };
});

describe("a declarative widget's error boundary", () => {
  it("catches a throwing view step: the tile says so quietly and the Dashboard stays up", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const widgets = [{ id: "w-prs", type: "declarative" as const, spec: OPEN_PRS_SPEC }, { id: "w-clock", type: "clock" as const }];
      render(<App platform={browserPlatform} {...fakeServices({ settings: { ...DEFAULT_SETTINGS, widgets }, stepMs: 20, seed: false })} />);
      await openDashboard();
      const tile = await screen.findByRole("region", { name: "Open pull requests" });
      expect(await within(tile).findByText("This widget couldn't be drawn.")).toBeTruthy();
      expect(screen.getByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
      expect(within(screen.getByRole("region", { name: "Clock" })).getByTestId("clock-time")).toBeTruthy();
    } finally {
      errors.mockRestore();
    }
  });
});
