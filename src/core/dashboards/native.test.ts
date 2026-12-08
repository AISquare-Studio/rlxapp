import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeDashboards } from "./native.ts";

/** The app's dashboards backend over IPC, with the adapter stood in for. */

const adapter = vi.hoisted(() => ({
  listen: vi.fn<(listener: (view: unknown) => void) => Promise<() => void>>(),
  apply: vi.fn<(op: unknown) => Promise<unknown>>(),
  watch: vi.fn<(visible: boolean) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("../../engine/adapter/native.ts", () => ({
  nativeDashboardsRead: () => Promise.resolve(null),
  nativeDashboardsApply: (op: unknown) => adapter.apply(op),
  nativeDashboardsWatch: (visible: boolean) => adapter.watch(visible),
  nativeOnDashboardsChanged: (listener: (view: unknown) => void) => adapter.listen(listener),
}));

afterEach(() => vi.restoreAllMocks());

describe("the app's dashboards backend", () => {
  it("listens once for every subscriber, and stops when the last one goes", async () => {
    const off = vi.fn<() => void>();
    let emit: (view: unknown) => void = () => {};
    adapter.listen.mockImplementation((listener) => {
      emit = listener;
      return Promise.resolve(off);
    });
    const backend = nativeDashboards();
    const [a, b] = [vi.fn<(view: unknown) => void>(), vi.fn<(view: unknown) => void>()];
    const offA = backend.subscribe(a);
    const offB = backend.subscribe(b);
    await Promise.resolve();
    await Promise.resolve();
    expect(adapter.listen).toHaveBeenCalledTimes(1);
    emit({ rev: 2 });
    expect(a).toHaveBeenCalledWith({ rev: 2 });
    expect(b).toHaveBeenCalledWith({ rev: 2 });
    offA();
    offB();
    await vi.waitFor(() => expect(off).toHaveBeenCalledTimes(1));
  });

  it("logs a subscription that fails rather than throwing it (no Tauri, as in a test)", async () => {
    adapter.listen.mockReset();
    adapter.listen.mockRejectedValue(new TypeError("no Tauri here"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const off = nativeDashboards().subscribe(() => {});
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("dashboards: no change events", expect.any(TypeError)));
    off();
  });

  it("tells the core whether the page shows while anyone listens, so it looks for agents' writes only then", () => {
    adapter.listen.mockResolvedValue(() => {});
    adapter.watch.mockClear();
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const backend = nativeDashboards();
    const offA = backend.subscribe(() => {});
    const offB = backend.subscribe(() => {});
    expect(adapter.watch.mock.calls).toEqual([[true]]);
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(adapter.watch.mock.calls).toEqual([[true], [false], [true]]);
    offA();
    expect(adapter.watch).toHaveBeenCalledTimes(3);
    offB();
    expect(adapter.watch.mock.calls.at(-1)).toEqual([false]);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(adapter.watch).toHaveBeenCalledTimes(4);
  });

  it("turns the core's refusal, a string, into an Error with its sentence", async () => {
    adapter.apply.mockRejectedValue("There's already a dashboard called “Main”.");
    await expect(nativeDashboards().apply({ op: "create_dashboard", name: "main" })).rejects.toThrow("There's already a dashboard called “Main”.");
  });
});
