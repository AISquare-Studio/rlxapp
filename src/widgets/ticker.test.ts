import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ticker } from "./ticker.ts";

/** The CPU rule's shared ticker, on a fake clock. */

let hidden = false;
const make = () => new Ticker(() => Date.now(), () => hidden);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 8, 9, 0, 0, 250));
  hidden = false;
});
afterEach(() => vi.useRealTimers());

describe("the shared ticker", () => {
  it("keeps one timeout however many tiles show, and none with no tile", () => {
    const ticker = make();
    expect(ticker.pending()).toBe(0);
    const offs = Array.from({ length: 12 }, () => ticker.subscribe("second", () => {}));
    expect(ticker.pending()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    for (const off of offs) off();
    expect(ticker.pending()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ticks at most once a second, on the whole second, while a tile needs seconds", () => {
    const ticker = make();
    const seconds = vi.fn<() => void>();
    ticker.subscribe("second", seconds);
    vi.advanceTimersByTime(749);
    expect(seconds).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(10);
    expect(seconds).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(seconds).toHaveBeenCalledTimes(11);
  });

  it("ticks once a minute while only clocks show, and a clock beside a running timer still repaints once a minute", () => {
    const ticker = make();
    const clock = vi.fn<() => void>();
    const off = ticker.subscribe("minute", clock);
    vi.advanceTimersByTime(59_000);
    expect(clock).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1_000);
    expect(clock).toHaveBeenCalledTimes(1);
    const timer = vi.fn<() => void>();
    ticker.subscribe("second", timer);
    vi.advanceTimersByTime(120_000);
    expect(timer.mock.calls.length).toBeGreaterThanOrEqual(119);
    expect(clock).toHaveBeenCalledTimes(3);
    off();
  });

  it("stops while the window is hidden, and repaints at once when it shows again", () => {
    const ticker = make();
    const tile = vi.fn<() => void>();
    ticker.subscribe("second", tile);
    hidden = true;
    ticker.wake();
    expect(ticker.pending()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(tile).toHaveBeenCalledTimes(0);
    // A tile that appears while hidden doesn't start it either.
    ticker.subscribe("minute", () => {});
    expect(ticker.pending()).toBe(0);
    hidden = false;
    ticker.wake();
    expect(tile).toHaveBeenCalledTimes(1);
    expect(ticker.pending()).toBe(1);
  });
});
