import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../../core/widgetExamples.ts";
import { LAYOUT_KINDS, validateSpec, type WidgetSpec } from "../../core/widgetSpec.ts";
import { pinnedResult } from "../../engine/fake/widgetData.ts";
import { browserPlatform } from "../../platform/index.ts";
import { AppProvider } from "../../state/AppProvider.tsx";
import { DEFAULT_SETTINGS, type WidgetInstance } from "../../state/model.ts";
import { MemoryDashboards } from "../../core/fake/dashboards.ts";
import { fakeServices } from "../../test/fakeServices.ts";
import { DeclarativeBody } from "./DeclarativeWidget.tsx";
import { inferLayout, layoutsFor } from "./infer.ts";
import { parseMarkdown } from "./markdown.ts";
import { openDashboard } from "../../test/dashboard.ts";

const settings = { ...DEFAULT_SETTINGS };
const spec = (id: string) => EXAMPLE_SPECS.find((s) => s.id === id) as WidgetSpec;
const sampleFor = (s: WidgetSpec) => (s.source.kind === "connector" ? pinnedResult(s.source.tool, 0) : { notes: "## Notes\n- one" });
const declarative = (s: WidgetSpec, id = `w-${s.id}`): WidgetInstance => ({ id, type: "declarative", spec: s });

/** The store's id for the widget drawn from the spec with this id (the store makes widget ids). */
async function storeId(core: ReturnType<typeof fakeServices>["core"], specId: string): Promise<string> {
  await vi.waitFor(() => expect(core.snapshot().dashboards?.widgets.some((w) => w.kind === "declarative" && w.spec.id === specId)).toBe(true));
  return core.snapshot().dashboards!.widgets.find((w) => w.kind === "declarative" && w.spec.id === specId)!.id;
}

function wrap(children: ReactNode, services = fakeServices({ settings, stepMs: 20, seed: false })) {
  return render(
    <AppProvider {...services} platform={browserPlatform}>
      {children}
    </AppProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());

describe("the eight layouts", () => {
  it("draws each example from its data as escaped React", () => {
    const expected: Record<string, RegExp> = {
      "open-prs": /Pricing page: annual toggle/,
      "recent-deploys": /Rolling out/,
      "deals-this-week": /^12$/,
      "unread-by-sender": /Tom Okafor/,
      "signups-this-week": /^Fri $/,
      "todays-checklist": /1 of 4 done/,
      "launch-plan": /copy sign-off by Thursday/,
      "next-release": /2\.4\.0/,
      "sprint-progress": /60%/,
    };
    const seen = new Set<string>();
    for (const s of EXAMPLE_SPECS.filter((x) => x.source.kind === "connector")) {
      const { container, unmount } = wrap(<DeclarativeBody spec={s} data={sampleFor(s)} />);
      const body = container.querySelector("[data-testid='declarative-body']") as HTMLElement;
      expect(body.dataset.layout).toBe(s.layout.kind);
      const pattern = expected[s.id] as RegExp;
      const texts = [...body.querySelectorAll("*")].map((el) => el.textContent ?? "");
      expect({ id: s.id, found: texts.some((t) => pattern.test(t)) }).toEqual({ id: s.id, found: true });
      expect(body.querySelector("iframe, script, style, img, a[href]")).toBeNull();
      seen.add(s.layout.kind);
      unmount();
    }
    expect([...seen].sort()).toEqual([...LAYOUT_KINDS].sort());
  });

  it("shows the spec's quiet empty state when the data has nothing to show", () => {
    for (const s of EXAMPLE_SPECS) {
      const { unmount } = wrap(<DeclarativeBody spec={s} data={{}} />);
      expect(screen.getByText(s.empty)).toBeTruthy();
      unmount();
    }
  });

  it("keeps markup in the data as text: no element is ever parsed from it", () => {
    const data = { items: [{ title: '<img src=x onerror="alert(1)">', repo: "<script>alert(1)</script>", url: "javascript:alert(1)" }] };
    const { container } = wrap(<DeclarativeBody spec={OPEN_PRS_SPEC} data={data} onOpenLink={() => {}} />);
    expect(container.querySelector("img, script")).toBeNull();
    expect(screen.getByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    // A javascript: URL is never a link.
    expect(container.querySelector(".decl-link")).toBeNull();
  });

  it("renders sanitized markdown: headings, lists, emphasis, code, and https links that ask the core", () => {
    const opened: string[] = [];
    const text = spec("launch-plan");
    const data = { content: "## Plan\n- **Bold** and *soft* and `code`\n\n[docs](https://docs.example.com/x) [bad](javascript:alert(1)) <b>raw</b>" };
    const { container } = wrap(<DeclarativeBody spec={text} data={data} onOpenLink={(url) => opened.push(url)} />);
    expect(container.querySelector("h4")?.textContent).toBe("Plan");
    expect(container.querySelector("strong")?.textContent).toBe("Bold");
    expect(container.querySelector("em")?.textContent).toBe("soft");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b>raw</b>");
    const links = container.querySelectorAll(".decl-link");
    expect(links).toHaveLength(1);
    fireEvent.click(links[0] as HTMLElement);
    expect(opened).toEqual(["https://docs.example.com/x"]);
    expect(parseMarkdown("[x](javascript:alert(1))").flatMap((b) => (b.kind === "paragraph" ? b.inlines : [])).some((t) => t.kind === "link")).toBe(false);
  });

  it("never crashes on random data, for any layout (fuzz)", () => {
    let seed = 11;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const atoms = [null, undefined, true, false, 0, -3, 1e21, Number.NaN, Infinity, "", "x", "<b>x</b>", "javascript:alert(1)", "https://ok.example/a", "9", "x".repeat(5000)];
    const junk = (depth: number): unknown => {
      if (depth > 3 || rand() < 0.35) return pick(atoms);
      if (rand() < 0.4) return Array.from({ length: Math.floor(rand() * 6) }, () => junk(depth + 1));
      const out: Record<string, unknown> = {};
      const keys = ["items", "title", "repo", "url", "senders", "name", "unread", "count", "change", "issues", "completed", "cycle", "scope", "deployments", "service", "status", "when", "days", "day", "signups", "release", "version", "content", "notes"];
      for (let i = 0; i < Math.floor(rand() * 8); i += 1) out[pick(keys)] = junk(depth + 1);
      return out;
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 400; i += 1) {
        const s = pick(EXAMPLE_SPECS);
        const data = rand() < 0.5 ? junk(0) : { ...(sampleFor(s) as object), ...(junk(0) as object) };
        expect(() => wrap(<DeclarativeBody spec={s} data={data} onOpenLink={() => {}} />)).not.toThrow();
        expect(document.body.textContent).not.toContain("couldn't be drawn");
        cleanup();
      }
    } finally {
      errors.mockRestore();
    }
  });

  it("proposes mappings for a new layout from the preview's data", () => {
    const deploys = pinnedResult(spec("recent-deploys").source.kind === "connector" ? (spec("recent-deploys").source as { tool: string }).tool : "", 0);
    expect(inferLayout("list", deploys)).toMatchObject({ kind: "list", items: "deployments", title: "service", link: "url" });
    expect(inferLayout("chart", deploys)).toBeNull();
    expect(layoutsFor(deploys)).toEqual(["list", "table"]);
    const signups = pinnedResult((spec("signups-this-week").source as { tool: string }).tool, 0);
    const inferred = LAYOUT_KINDS.flatMap((kind) => {
      const layout = inferLayout(kind, signups);
      return layout ? [{ kind, ok: validateSpec({ ...OPEN_PRS_SPEC, layout }).ok }] : [];
    });
    expect(inferred.length).toBeGreaterThan(2);
    expect(inferred.filter((i) => !i.ok)).toEqual([]);
  });
});

describe("declarative widgets on the Dashboard", () => {
  it("creates no iframe, for any layout (acceptance 5)", async () => {
    // Every example that reads a connector: an agent's output isn't available any more.
    const widgets = EXAMPLE_SPECS.filter((s) => s.source.kind === "connector").map((s) => declarative(s));
    expect(new Set(widgets.map((w) => w.spec?.layout.kind)).size).toBeGreaterThanOrEqual(LAYOUT_KINDS.length - 1);
    const services = fakeServices({ settings: { ...settings, widgets }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    await vi.waitFor(() => expect(document.querySelectorAll("[data-testid='declarative-body']")).toHaveLength(widgets.length));
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("says when a refresh found nothing new, with no Claude usage, and when it found new data (acceptance 3)", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC)] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    await within(tile).findByText("Pricing page: annual toggle");
    const turn = () => within(tile).getByTestId("decl-turn").textContent;
    expect(turn()).toMatch(/^Updated/);
    const menu = (item: string) => {
      fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
      fireEvent.click(screen.getByRole("menuitem", { name: item }));
    };
    menu("Refresh now");
    await vi.waitFor(() => expect(turn()).toBe("Nothing new, no Claude usage"));
    // Each refresh is a pinned read: a widget_refresh run with its call, no prompt to follow.
    const refreshes = (await services.engine.runs()).filter((r) => r.kind === "widget_refresh");
    expect(refreshes.length).toBeGreaterThanOrEqual(2);
    menu("New data arrives (demo)");
    await within(tile).findByText(/Launch checklist fixes/);
    await vi.waitFor(() => expect(turn()).toMatch(/^Updated/));
    // A silent widget never notifies.
    expect(screen.queryByRole("alert", { name: /Notification/ })).toBeNull();
  });

  it("notifies when a loud widget's refresh finds new data, and not when it finds nothing new", async () => {
    const loud = { ...OPEN_PRS_SPEC, mode: "loud" as const };
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(loud)] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    await within(tile).findByText("Pricing page: annual toggle");
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    await vi.waitFor(() => expect(within(tile).getByTestId("decl-turn").textContent).toBe("Nothing new, no Claude usage"));
    expect(screen.queryByRole("alert", { name: /Notification/ })).toBeNull();
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New data arrives (demo)" }));
    const notice = await screen.findByRole("alert", { name: "Notification: Open pull requests" });
    expect(notice.textContent).toMatch(/New data on the Dashboard/);
    // Open goes to the dashboard the widget is on.
    fireEvent.click(within(notice).getByRole("button", { name: "Open" }));
    expect(screen.getByRole("heading", { level: 1, name: "Main" })).toBeTruthy();
  });

  it("opens a link only through the core and the engine, and only one that is in the widget's data", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC, "w-prs")] }, stepMs: 20, seed: false });
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      render(<App platform={browserPlatform} {...services} />);
      await openDashboard();
      const link = await screen.findByRole("button", { name: /Rate-limit the export endpoint/ });
      fireEvent.click(link);
      await vi.waitFor(() => expect(services.engine.openedLinks()).toEqual(["https://github.com/example/api/pull/198"]));
      const id = await storeId(services.core, "open-prs");
      await expect(services.core.openLink(id, "https://evil.example/steal")).resolves.toBe(false);
      await expect(services.core.openLink(id, "javascript:alert(1)")).resolves.toBe(false);
      expect(services.engine.openedLinks()).toHaveLength(1);
      // The main window never opens one itself.
      expect(windowOpen).not.toHaveBeenCalled();
    } finally {
      windowOpen.mockRestore();
    }
  });

  it("never runs a stored spec that reads with a write tool, and says why (R4: at load)", async () => {
    const source = OPEN_PRS_SPEC.source as Extract<WidgetSpec["source"], { kind: "connector" }>;
    const writing = { ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__merge_pull_request" } };
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(writing, "w-write")] }, stepMs: 20, seed: false });
    const run = vi.spyOn(services.engine, "run");
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    expect(await within(tile).findByTestId("declarative-invalid")).toBeTruthy();
    expect(within(tile).getByText(/read tools/)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run.mock.calls.filter(([req]) => req.call)).toEqual([]);
  });

  it("checks the read-only tool again on every refresh (R4: a tool reclassified after it was added)", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC, "w-prs")] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    await within(tile).findByText("Pricing page: annual toggle");
    const run = vi.spyOn(services.engine, "run");
    const real = await services.engine.connectors();
    vi.spyOn(services.engine, "connectors").mockResolvedValue(
      real.map((c) => ({ ...c, tools: c.tools.map((t) => (t.name === (OPEN_PRS_SPEC.source as { tool: string }).tool ? { ...t, access: "write" as const } : t)) })),
    );
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    expect(await within(tile).findByTestId("declarative-invalid")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
  });

  it("won't draw a stored spec that fails the validator, and runs no data job for it", async () => {
    // A file written by an older rlx, whose spec today's rules refuse: the store keeps it, nothing runs it.
    const bad = { ...OPEN_PRS_SPEC, html: "<p>x</p>" } as unknown as WidgetSpec;
    const at = "2026-12-01T09:00:00.000Z";
    const dashboards = new MemoryDashboards({
      seed: {
        migrated: true,
        widgets: [{ id: "w_bad", kind: "declarative", spec: bad, created_at: at, created_by: "user" }],
        dashboards: [{ id: "d_main", name: "Main", created_at: at, updated_at: at, placements: [{ widget_id: "w_bad", order: 0, size: "m" }] }],
      },
    });
    const services = fakeServices({ settings, stepMs: 20, seed: false, dashboards });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    expect(within(tile).getByTestId("declarative-invalid").textContent).toMatch(/doesn't pass rlx's checks/);
    expect(within(tile).getByText("html")).toBeTruthy();
    expect((await services.engine.runs()).filter((r) => r.kind === "widget_refresh")).toEqual([]);
  });

  it("replaces rc's built-in HTML example with the declarative Open pull requests", async () => {
    // rc's stored shape: a widget kind this app no longer has.
    const rc = [{ id: "w-prs", type: "agent", title: "Open pull requests" }] as unknown as WidgetInstance[];
    const services = fakeServices({ settings: { ...settings, widgets: rc }, stepMs: 20, seed: false });
    expect(services.core.snapshot().settings.widgets).toEqual([{ id: "w-prs", type: "declarative", spec: OPEN_PRS_SPEC }]);
  });
});

/** Add widget, then (in the preview) Ask an agent. */
async function openAsk() {
  fireEvent.click(await screen.findByRole("button", { name: "Add widget" }));
  fireEvent.click(await within(screen.getByRole("dialog", { name: "Add a widget" })).findByRole("button", { name: /Ask an agent to make a widget/ }));
  return screen.getByRole("dialog", { name: "Ask an agent to make a widget" });
}

describe("Ask an agent to make a widget", () => {
  it("asks, previews the spec calmly, and Add puts a declarative widget on the Dashboard (acceptance 1)", async () => {
    const services = fakeServices({ settings, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await openDashboard();
    const dialog = await openAsk();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "How many deals close this week?" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
    const preview = await within(dialog).findByTestId("widget-preview");
    expect(within(preview).getByRole("heading", { name: "Deals this week" })).toBeTruthy();
    expect(within(preview).getByTestId("metric-value").textContent).toBe("12");
    expect(within(preview).queryByText("Custom HTML")).toBeNull();
    expect(dialog.querySelector("iframe")).toBeNull();
    // The flow offers exactly Add, Edit and Discard; Custom HTML isn't offered while it's off.
    expect(within(dialog).queryByRole("radio", { name: "Custom HTML" })).toBeNull();
    for (const name of ["Discard", "Edit", "Add to Main"]) expect(within(dialog).getByRole("button", { name })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to Main" }));
    const tile = await screen.findByRole("region", { name: "Deals this week" });
    expect(within(tile).getByTestId("declarative-widget")).toBeTruthy();
    expect(await within(tile).findByTestId("metric-value")).toBeTruthy();
    const added = services.core.snapshot().dashboards?.widgets.at(-1);
    expect(added).toMatchObject({ kind: "declarative", created_by: "user", spec: { id: "deals-this-week", layout: { kind: "metric" } } });
    expect(services.core.snapshot().dashboards?.dashboards[0]?.placements.at(-1)?.widget_id).toBe(added?.id);
    // The WidgetAuthor run's schema had no place for HTML.
    const author = (await services.engine.runs()).find((r) => r.kind === "widget_author");
    expect(author).toBeTruthy();
  });
  it("edits the simple fields (title, layout, how often, source) and previews the change", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false })} />);
    await openDashboard();
    const dialog = await openAsk();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
    await within(dialog).findByTestId("widget-preview");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
    const form = within(dialog).getByTestId("widget-edit");
    fireEvent.change(within(form).getByRole("textbox", { name: "Title" }), { target: { value: "Reviews for me" } });
    fireEvent.change(within(form).getByRole("combobox", { name: "Layout" }), { target: { value: "table" } });
    fireEvent.change(within(form).getByRole("combobox", { name: "How often" }), { target: { value: "60" } });
    expect(within(form).getByRole("combobox", { name: "Source" })).toBeTruthy();
    expect(within(form).getByRole("combobox", { name: "Read tool" })).toBeTruthy();
    // A layout the data can't fill says so and keeps the current one.
    fireEvent.change(within(form).getByRole("combobox", { name: "Layout" }), { target: { value: "progress" } });
    expect(within(form).getByRole("status").textContent).toMatch(/can't be shown as progress/);
    // The spec's JSON waits behind a fold (Developer is always on now).
    expect((within(dialog).getByTestId("spec-json") as HTMLDetailsElement).open).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    const preview = await within(dialog).findByTestId("widget-preview");
    expect(within(preview).getByRole("heading", { name: "Reviews for me" })).toBeTruthy();
    expect(preview.querySelector("[data-layout='table']")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(within(dialog).getByRole("button", { name: "Make it" })).toBeTruthy();
  });
  it("shows the spec's JSON behind a fold and refuses invalid JSON with the validator's errors", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false })} />);
    await openDashboard();
    const dialog = await openAsk();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
    await within(dialog).findByTestId("widget-preview");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
    const json = within(dialog).getByRole("textbox", { name: "Widget spec JSON" }) as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toMatchObject({ id: "open-prs" });
    fireEvent.change(json, { target: { value: JSON.stringify({ ...OPEN_PRS_SPEC, script: "alert(1)" }) } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply JSON" }));
    expect(within(dialog).getByTestId("spec-errors").textContent).toMatch(/script.*no HTML, scripts or styles/);
  });
});

describe("timer and pomodoro state lives in the store", () => {
  it("keeps a running timer across leaving the dashboard, and the core notifies when it ends", async () => {
    vi.useFakeTimers();
    const services = fakeServices({ settings: { ...settings, widgets: [{ id: "w-timer", type: "timer" }] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    // It opens on the fleet: go to the dashboard first.
    fireEvent.click(screen.getByRole("button", { name: "Main" }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.queryByTestId("timer-display")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    fireEvent.click(screen.getByRole("button", { name: "Main" }));
    expect(screen.getByTestId("timer-display").textContent).toBe("03:00");
    await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
    expect(screen.getByRole("alert", { name: "Notification: Timer finished" })).toBeTruthy();
    expect(screen.getByTestId("timer-display").textContent).toBe("00:00");
  });
});

describe("the core's gate for specs", () => {
  it("refuses a spec that fails the validator, reads with a write tool, or shows an agent's output", async () => {
    const { core } = fakeServices({ settings, stepMs: 20, seed: false });
    const source = OPEN_PRS_SPEC.source as Extract<WidgetSpec["source"], { kind: "connector" }>;
    const add = (raw: unknown) => core.applyDashboards({ op: "add_widget", widget: { kind: "declarative", spec: raw } });
    await expect(add({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__merge_pull_request" } })).rejects.toThrow(/read tools/);
    await expect(add({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__unknown" } })).rejects.toThrow(/read tools/);
    await expect(add({ ...OPEN_PRS_SPEC, source: { kind: "agent", agentId: "nobody" } })).rejects.toThrow(/agent's output/);
    await expect(add({ ...OPEN_PRS_SPEC, style: "x" })).rejects.toThrow(/isn't valid/);
    await expect(core.previewWidget({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__merge_pull_request" } })).rejects.toThrow(/read tools/);
    await vi.waitFor(() => expect(core.snapshot().dashboards?.migrated).toBe(true));
    const before = core.snapshot().dashboards!.widgets.length;
    await add(OPEN_PRS_SPEC);
    expect(core.snapshot().dashboards!.widgets).toHaveLength(before + 1);
  });
});
