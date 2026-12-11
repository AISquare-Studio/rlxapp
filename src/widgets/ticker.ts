/**
 * The time tiles' one shared ticker (the CPU rule): at most one pending timeout for every tile on
 * screen, firing on the next whole second while any tile needs seconds (a running timer,
 * stopwatch or pomodoro) and on the next whole minute otherwise (a clock). Only tiles that show
 * subscribe, so a dashboard that isn't shown costs nothing, and while the window is hidden it
 * stops altogether: on showing again it repaints at once and carries on. What a tile shows is
 * computed from timestamps, so a skipped tick only skips a repaint.
 */
import { useEffect, useState } from "react";
import { useApp } from "../state/context.ts";

export type Grain = "second" | "minute";

interface Subscriber {
  grain: Grain;
  notify: () => void;
}

export class Ticker {
  private readonly subscribers = new Set<Subscriber>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastMinute = -1;
  private readonly clock: () => number;
  private readonly hidden: () => boolean;

  constructor(clock: () => number = () => Date.now(), hidden: () => boolean = () => typeof document !== "undefined" && document.hidden) {
    this.clock = clock;
    this.hidden = hidden;
  }

  subscribe(grain: Grain, notify: () => void): () => void {
    const subscriber = { grain, notify };
    this.subscribers.add(subscriber);
    this.schedule();
    return () => {
      this.subscribers.delete(subscriber);
      this.schedule();
    };
  }

  /** Timeouts pending: 0 or 1, however many tiles show. */
  pending(): number {
    return this.timer === null ? 0 : 1;
  }

  /** The window showed again: everyone repaints now, then the ticks carry on. */
  wake(): void {
    if (this.hidden()) {
      this.stop();
      return;
    }
    for (const s of [...this.subscribers]) s.notify();
    this.schedule();
  }

  private stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.stop();
    if (this.subscribers.size === 0 || this.hidden()) return;
    const now = this.clock();
    const seconds = [...this.subscribers].some((s) => s.grain === "second");
    const wait = seconds ? 1000 - (now % 1000) : 60_000 - (now % 60_000);
    this.timer = setTimeout(() => this.tick(), wait + 5);
  }

  private tick(): void {
    this.timer = null;
    const minute = Math.floor(this.clock() / 60_000);
    const newMinute = minute !== this.lastMinute;
    this.lastMinute = minute;
    for (const s of [...this.subscribers]) if (s.grain === "second" || newMinute) s.notify();
    this.schedule();
  }
}

/** The app's ticker; the window's visibility wakes and stops it. */
export const ticker = new Ticker();

if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => ticker.wake());

/**
 * The time now, repainting on the shared ticker: every second or every minute while the tile
 * shows, never while `grain` is null (a paused timer).
 */
export function useTick(grain: Grain | null): number {
  const { now } = useApp();
  const [, setCount] = useState(0);
  useEffect(() => {
    if (!grain) return undefined;
    return ticker.subscribe(grain, () => setCount((n) => n + 1));
  }, [grain]);
  return now();
}
