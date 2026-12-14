import { describe, expect, it } from "vitest";
import type { Toast } from "./model.ts";
import { initialUiState, reducer } from "./reducer.ts";

describe("toasts", () => {
  it("keeps the last 3: errors stay until dismissed, so this cap is what bounds them", () => {
    const error = (n: number): Toast => ({ id: `toast-${n}`, text: `error ${n}`, tone: "error" });
    let state = initialUiState();
    for (const n of [1, 2, 3, 4]) state = reducer(state, { type: "toast", toast: error(n) });
    expect(state.toasts.map((t) => t.id)).toEqual(["toast-2", "toast-3", "toast-4"]);
    state = reducer(state, { type: "toast-dismiss", id: "toast-3" });
    expect(state.toasts.map((t) => t.id)).toEqual(["toast-2", "toast-4"]);
  });
});
