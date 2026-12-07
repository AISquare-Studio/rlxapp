import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { browserPlatform } from "../platform/index.ts";
import { AppProvider } from "../state/AppProvider.tsx";
import { DEFAULT_SETTINGS, DEFAULT_WIDGETS, type WidgetInstance } from "../state/model.ts";
import { fakeServices } from "../test/fakeServices.ts";
import { ClockWidget, PomodoroWidget, TimerWidget } from "./TimeWidgets.tsx";
import { openDashboard } from "../test/dashboard.ts";

const settings = { ...DEFAULT_SETTINGS };
const pomodoroWidget = DEFAULT_WIDGETS.find((w) => w.type === "pomodoro") as WidgetInstance;
const timerWidget = DEFAULT_WIDGETS.find((w) => w.type === "timer") as WidgetInstance;

function wrap(children: ReactNode, services = fakeServices({ settings, stepMs: 20, seed: false })) {
  return render(
    <AppProvider {...services} platform={browserPlatform}>
      {children}
    </AppProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());

describe("time widgets", () => {
  it("runs a pomodoro: start counts down, pause holds, reset returns to 25:00", () => {
    vi.useFakeTimers();
    wrap(<PomodoroWidget widget={pomodoroWidget} />);
    expect(screen.getByTestId("pomodoro-display").textContent).toBe("25:00");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByTestId("pomodoro-display").textContent).toBe("24:57");
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByTestId("pomodoro-display").textContent).toBe("24:57");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByTestId("pomodoro-display").textContent).toBe("25:00");
  });

  it("moves from focus to a break when a session ends, and counts it", () => {
    vi.useFakeTimers();
    wrap(<PomodoroWidget widget={pomodoroWidget} />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    act(() => vi.advanceTimersByTime(25 * 60 * 1000));
    expect(screen.getByText("Break")).toBeTruthy();
    expect(screen.getByText("Sessions done today: 1")).toBeTruthy();
  });

  it("shows the clock in hours and minutes, so an idle Dashboard repaints once a minute, not every second", () => {
    // A seconds display kept WebKit's GPU process at ~139 MB on an idle Home (now the Dashboard); minutes let it drop to ~16 MB.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 25, 9, 41, 7));
    wrap(<ClockWidget />);
    const text = () => screen.getByTestId("clock-time").textContent ?? "";
    expect(text()).not.toMatch(/:\d{2}:\d{2}/);
    expect(text()).toMatch(/41/);
    const before = text();
    act(() => vi.advanceTimersByTime(20_000));
    expect(text()).toBe(before);
    act(() => vi.advanceTimersByTime(40_000));
    expect(text()).toMatch(/42/);
  });

  it("runs a timer", () => {
    vi.useFakeTimers();
    wrap(<TimerWidget widget={timerWidget} />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByTestId("timer-display").textContent).toBe("04:58");
  });
});

describe("Dashboard", () => {
  it("adds, reorders and removes widgets", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false })} />);
    await openDashboard();
    const count = () => document.querySelectorAll(".widget").length;
    const before = count();
    fireEvent.click(screen.getByRole("button", { name: "Add widget" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Add a widget" })).getByRole("button", { name: /^Clock/ }));
    expect(count()).toBe(before + 1);

    const first = () => document.querySelector(".widget")?.getAttribute("aria-label");
    expect(first()).toBe("Clock");
    // Two clocks now: move the first one.
    fireEvent.click(screen.getAllByRole("button", { name: "Move Clock later" })[0]!);
    expect(first()).toBe("Pomodoro");

    fireEvent.click(screen.getByRole("button", { name: "Remove Pomodoro" }));
    expect(count()).toBe(before);
    expect(screen.queryByRole("region", { name: "Pomodoro" })).toBeNull();
  });

  it("offers only the kept widgets, and gives every control a name", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false })} />);
    await openDashboard();
    await screen.findByRole("region", { name: "Open pull requests" });
    expect([...document.querySelectorAll(".widget")].map((w) => w.getAttribute("aria-label"))).toEqual(["Clock", "Pomodoro", "Timer", "Open pull requests", "Ask an agent"]);
    fireEvent.click(screen.getByRole("button", { name: "Add widget" }));
    const catalog = within(screen.getByRole("dialog", { name: "Add a widget" }));
    expect(catalog.getAllByRole("button").map((b) => b.querySelector("strong")?.textContent).filter(Boolean)).toEqual(["Clock", "Timer", "Pomodoro", "Ask an agent"]);
    for (const button of screen.getAllByRole("button")) {
      expect(button.getAttribute("aria-label") ?? button.textContent?.trim()).toBeTruthy();
    }
  });
});
