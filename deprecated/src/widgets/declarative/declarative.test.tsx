import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { LINEAR } from "../../core/connectors.ts";
import { EXAMPLE_SPECS, OPEN_PRS_SPEC } from "../../core/widgetExamples.ts";
import { LAYOUT_KINDS, validateSpec, type WidgetSpec } from "../../core/widgetSpec.ts";
import { pinnedResult } from "../../engine/fake/widgetData.ts";
import { browserPlatform, type Platform } from "../../platform/index.ts";
import { PREVIEW_POLICIES } from "../../platform/previewPolicy.ts";
import { WidgetHost } from "../../platform/widgetHost.ts";
import { AppProvider } from "../../state/AppProvider.tsx";
import { DEFAULT_SETTINGS, type WidgetInstance } from "../../state/model.ts";
import { AUTO_ACCOUNT } from "../../engine/types.ts";
import { fakeServices } from "../../test/fakeServices.ts";
import { DeclarativeBody } from "./DeclarativeWidget.tsx";
import { inferLayout, layoutsFor } from "./infer.ts";
import { parseMarkdown } from "./markdown.ts";

const settings = { ...DEFAULT_SETTINGS, onboarded: true };
const spec = (id: string) => EXAMPLE_SPECS.find((s) => s.id === id) as WidgetSpec;
const sampleFor = (s: WidgetSpec) => (s.source.kind === "connector" ? pinnedResult(s.source.tool, 0) : { notes: "## Notes\n- one" });
const declarative = (s: WidgetSpec, id = `w-${s.id}`): WidgetInstance => ({ id, type: "declarative", spec: s });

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

/** A native-like platform that records every widget-host call. */
function recordingPlatform(calls: string[]): Platform {
  const host = new WidgetHost({
    show: () => (calls.push("show"), Promise.resolve()),
    hide: () => (calls.push("hide"), Promise.resolve()),
    mount: (ws) => (calls.push("mount"), Promise.resolve(ws.map((w) => w.id))),
    push: () => (calls.push("push"), Promise.resolve()),
    register: () => (calls.push("register"), Promise.resolve("")),
    onAction: () => () => {},
  });
  return {
    ...browserPlatform,
    runtime: "native",
    widgetSource: (id) => (calls.push(`widgetSource ${id}`), Promise.resolve({ host: { id, version: 1 } })),
    widgetHost: host,
    setWidgetsCovered: (covered) => void host.setCovered(covered),
  };
}

describe("declarative widgets on Home", () => {
  it("creates no iframe and never touches the widgets webview, for any layout (acceptance 5)", async () => {
    const calls: string[] = [];
    const widgets = EXAMPLE_SPECS.map((s) => declarative(s));
    const services = fakeServices({ settings: { ...settings, widgets }, stepMs: 20, seed: false, widgetPolicy: PREVIEW_POLICIES.windows });
    // Linear needs sign-in on every mock account (task #23), so its two examples would be held:
    // sign it in, so every layout draws.
    await services.core.connectConnector("slot-2", LINEAR);
    render(<App platform={recordingPlatform(calls)} {...services} />);
    await vi.waitFor(() => expect(document.querySelectorAll("[data-testid='declarative-body']")).toHaveLength(widgets.length));
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(document.querySelector("[data-testid='agent-widget-host-slot']")).toBeNull();
    expect(calls.filter((c) => c !== "hide")).toEqual([]);
  });

  it("says when a refresh found nothing new, with no Claude usage, and when it found new data (acceptance 3)", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC)] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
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
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    await within(tile).findByText("Pricing page: annual toggle");
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    await vi.waitFor(() => expect(within(tile).getByTestId("decl-turn").textContent).toBe("Nothing new, no Claude usage"));
    expect(screen.queryByRole("alert", { name: /Notification/ })).toBeNull();
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Open pull requests" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New data arrives (demo)" }));
    const notice = await screen.findByRole("alert", { name: "Notification: Open pull requests" });
    // Open goes to Home, where the widget is.
    fireEvent.click(within(notice).getByRole("button", { name: "Open" }));
    expect(screen.getByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
  });

  it("opens a link only through the core and the engine, and only one that is in the widget's data", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC, "w-prs")] }, stepMs: 20, seed: false });
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      render(<App platform={browserPlatform} {...services} />);
      const link = await screen.findByRole("button", { name: /Rate-limit the export endpoint/ });
      fireEvent.click(link);
      await vi.waitFor(() => expect(services.engine.openedLinks()).toEqual(["https://github.com/example/api/pull/198"]));
      await expect(services.core.openLink("w-prs", "https://evil.example/steal")).resolves.toBe(false);
      await expect(services.core.openLink("w-prs", "javascript:alert(1)")).resolves.toBe(false);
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
    const html: WidgetInstance = { id: "w-html", type: "agent", title: "Merge bot", html: "<p>x</p>", spec: writing };
    const services = fakeServices({
      settings: { ...settings, devMode: true, widgets: [declarative(writing, "w-write"), html] },
      stepMs: 20,
      seed: false,
      widgetPolicy: PREVIEW_POLICIES.windows,
      hostSettings: { customHtml: { on: true, acceptedResiduals: [] } },
    });
    const run = vi.spyOn(services.engine, "run");
    render(<App platform={browserPlatform} {...services} />);
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    expect(await within(tile).findByTestId("declarative-invalid")).toBeTruthy();
    expect(within(tile).getByText(/read tools/)).toBeTruthy();
    await vi.waitFor(() => expect(services.core.snapshot().widgetProblems).toHaveProperty("w-html"));
    expect(await within(screen.getByRole("region", { name: "Merge bot" })).findByText(/doesn't pass rlx's checks/)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run.mock.calls.filter(([req]) => req.call)).toEqual([]);
  });

  it("checks the read-only tool again on every refresh (R4: a tool reclassified after it was added)", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(OPEN_PRS_SPEC, "w-prs")] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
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
    const bad = { ...OPEN_PRS_SPEC, html: "<p>x</p>" } as unknown as WidgetSpec;
    const services = fakeServices({ settings: { ...settings, devMode: true, widgets: [{ id: "w-bad", type: "declarative", spec: bad }] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    const tile = await screen.findByRole("region", { name: "Open pull requests" });
    expect(within(tile).getByTestId("declarative-invalid").textContent).toMatch(/doesn't pass rlx's checks/);
    expect(within(tile).getByText("html")).toBeTruthy();
    expect((await services.engine.runs()).filter((r) => r.kind === "widget_refresh")).toEqual([]);
  });

  it("replaces rc's built-in HTML example with the declarative Open pull requests", async () => {
    const services = fakeServices({ settings: { ...settings, widgets: [{ id: "w-prs", type: "agent", title: "Open pull requests" }] }, stepMs: 20, seed: false });
    expect(services.core.snapshot().settings.widgets).toEqual([{ id: "w-prs", type: "declarative", spec: OPEN_PRS_SPEC }]);
  });
});

async function openAsk() {
  fireEvent.click(await screen.findByRole("button", { name: /Ask Nova to make a widget/ }));
  return screen.getByRole("dialog", { name: "Ask Nova to make a widget" });
}

describe("Ask Nova to make a widget", () => {
  it("asks, previews the spec calmly, and Add puts a declarative widget on Home (acceptance 1)", async () => {
    const services = fakeServices({ settings, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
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
    for (const name of ["Discard", "Edit", "Add to Home"]) expect(within(dialog).getByRole("button", { name })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to Home" }));
    const tile = await screen.findByRole("region", { name: "Deals this week" });
    expect(within(tile).getByTestId("declarative-widget")).toBeTruthy();
    expect(await within(tile).findByTestId("metric-value")).toBeTruthy();
    const added = services.core.snapshot().settings.widgets.at(-1);
    expect(added).toMatchObject({ type: "declarative", spec: { id: "deals-this-week", layout: { kind: "metric" } } });
    // The WidgetAuthor run's schema had no place for HTML.
    const author = (await services.engine.runs()).find((r) => r.kind === "widget_author");
    expect(author).toBeTruthy();
  });

  it("asks on the Ask widget's Using account: a held one says why, and Make it waits (task #23)", async () => {
    const widgets = settings.widgets.map((w) => (w.type === "ask" ? { ...w, account: { kind: "pinned" as const, account: "slot-1" } } : w));
    const services = fakeServices({ settings: { ...settings, widgets }, stepMs: 20, seed: false });
    services.engine.setAccountScenario("limited");
    render(<App platform={browserPlatform} {...services} />);
    await vi.waitFor(() => expect(services.core.snapshot().accounts.list?.[0]?.limitedUntil).toBeDefined());
    const dialog = await openAsk();
    expect((await within(dialog).findByTestId("account-notice")).textContent).toMatch(/slot 1 is limited until/);
    expect(within(dialog).getByRole("button", { name: "Make it" }).hasAttribute("disabled")).toBe(true);
    expect((await services.engine.runs()).filter((r) => r.kind === "widget_author")).toHaveLength(0);
  });

  it("previews a widget whose connector needs sign-in with the notice, then draws it once connected", async () => {
    const services = fakeServices({ settings, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await vi.waitFor(() => expect(services.core.snapshot().accounts.list).not.toBeNull());
    const dialog = await openAsk();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Today's checklist" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
    const preview = await within(dialog).findByTestId("widget-preview");
    const notice = within(preview).getByTestId("account-notice");
    expect(notice.textContent).toMatch(/Linear/);
    const checklistRuns = async () => (await services.engine.runs()).filter((r) => r.kind === "widget_refresh" && r.title.startsWith("Today's checklist"));
    expect(await checklistRuns()).toHaveLength(0);
    // One primary action while it's held: the notice's Connect. Add to Home stays, quiet.
    const primaries = () => [...dialog.querySelectorAll(".button--primary")].map((b) => b.textContent);
    expect(primaries()).toEqual([expect.stringMatching(/^Connect Linear on slot/)]);
    expect(within(dialog).getByRole("button", { name: "Add to Home" }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(within(notice).getAllByRole("button", { name: /^Connect Linear on slot/ })[0]!);
    // Signed in: the preview runs its one dry-run refresh and draws.
    expect(await within(preview).findByText("Sign off the pricing copy")).toBeTruthy();
    expect(within(preview).queryByTestId("account-notice")).toBeNull();
    expect(await checklistRuns()).toHaveLength(1);
    expect(primaries()).toEqual(["Add to Home"]);
  });

  it("edits the simple fields (title, layout, how often, source) and previews the change", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings, stepMs: 20, seed: false })} />);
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
    // No JSON outside Developer mode.
    expect(within(dialog).queryByTestId("spec-json")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    const preview = await within(dialog).findByTestId("widget-preview");
    expect(within(preview).getByRole("heading", { name: "Reviews for me" })).toBeTruthy();
    expect(preview.querySelector("[data-layout='table']")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(within(dialog).getByRole("button", { name: "Make it" })).toBeTruthy();
  });

  it("shows the spec's JSON in Developer mode and refuses invalid JSON with the validator's errors", async () => {
    render(<App platform={browserPlatform} {...fakeServices({ settings: { ...settings, devMode: true }, stepMs: 20, seed: false })} />);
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

  it("offers a Custom HTML alternative only while Custom HTML widgets are on and available here", async () => {
    const services = fakeServices({ settings, stepMs: 20, seed: false, widgetPolicy: PREVIEW_POLICIES.windows, hostSettings: { customHtml: { on: true, acceptedResiduals: [] } } });
    const seed = globalThis as { rlxPreviewOs?: string };
    seed.rlxPreviewOs = "windows";
    try {
      render(<App platform={browserPlatform} {...services} />);
      const dialog = await openAsk();
      fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
      await within(dialog).findByTestId("widget-preview");
      fireEvent.click(within(dialog).getByRole("radio", { name: "Custom HTML" }));
      expect(within(within(dialog).getByTestId("widget-preview")).getByText("Custom HTML")).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Edit" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Add to Home" }));
      await vi.waitFor(() => expect(services.core.snapshot().settings.widgets.at(-1)).toMatchObject({ type: "agent", title: "Open pull requests" }));
    } finally {
      delete seed.rlxPreviewOs;
    }
  });
});

describe("the mock agent's Custom HTML offer", () => {
  it("draws the spec's own data: the repo chart for pull requests, a bar chart for a chart spec, and nothing for others", async () => {
    const services = fakeServices({ settings, stepMs: 20, seed: false, widgetPolicy: PREVIEW_POLICIES.windows, hostSettings: { customHtml: { on: true, acceptedResiduals: [] } } });
    await vi.waitFor(() => expect(services.core.snapshot().service).not.toBeNull());
    await vi.waitFor(() => expect(services.core.snapshot().widgetPolicy).not.toBeNull());
    expect((await services.core.proposeWidget("open pull requests", AUTO_ACCOUNT)).html).toMatch(/rowsOf/);
    const unread = await services.core.proposeWidget("unread by sender", AUTO_ACCOUNT);
    expect(unread.html).toContain('"points":"senders","x":"name","y":"unread"');
    expect((await services.core.proposeWidget("today's checklist", AUTO_ACCOUNT)).html).toBeUndefined();
  });
});

describe("Custom HTML widgets keep their spec (R3)", () => {
  const on = { widgetPolicy: PREVIEW_POLICIES.windows, hostSettings: { customHtml: { on: true, acceptedResiduals: [] } } };

  it("gets its data from its spec's pinned read, on the spec's interval: no fixed model run", async () => {
    const deals = spec("deals-this-week");
    const services = fakeServices({ settings, stepMs: 20, seed: false, ...on });
    await vi.waitFor(() => expect(services.core.snapshot().widgetPolicy).not.toBeNull());
    await vi.waitFor(() => expect(services.core.snapshot().service).not.toBeNull());
    await services.core.addWidget({ id: "w-html", type: "agent", title: "x", html: "<p>deals</p>", spec: deals });
    expect(services.core.snapshot().settings.widgets.at(-1)).toMatchObject({ type: "agent", title: "Deals this week", spec: deals });
    // Without a spec there is no Custom HTML widget.
    await expect(services.core.addWidget({ id: "w-bare", type: "agent", title: "x", html: "<p>x</p>" })).rejects.toThrow(/isn't valid/);
    const run = vi.spyOn(services.engine, "run");
    const off = services.core.watchWidget(services.core.snapshot().settings.widgets.at(-1) as WidgetInstance);
    await vi.waitFor(() => expect(services.core.snapshot().widgetData["w-html"]?.data).toEqual(pinnedResult((deals.source as { tool: string }).tool, 0)));
    off();
    expect(run.mock.calls.map(([req]) => ({ kind: req.kind, mount: req.mount, call: req.call }))).toEqual([
      { kind: "widget_refresh", mount: { kind: "connectors", connectors: [(deals.source as { connector: string }).connector] }, call: { tool: (deals.source as { tool: string }).tool, input: (deals.source as { input: unknown }).input } },
    ]);
  });

  it("previews each proposal under its own id, from its sample, with no data job", async () => {
    const calls: string[] = [];
    const services = fakeServices({ settings, stepMs: 20, seed: false, ...on });
    render(<App platform={recordingPlatform(calls)} {...services} />);
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const dialog = i === 0 ? await openAsk() : screen.getByRole("dialog", { name: "Ask Nova to make a widget" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
      await within(dialog).findByTestId("widget-preview");
      fireEvent.click(within(dialog).getByRole("radio", { name: "Custom HTML" }));
      await vi.waitFor(() => expect(calls.filter((c) => c.startsWith("widgetSource preview-"))).toHaveLength(i + 1));
      ids.push(calls.filter((c) => c.startsWith("widgetSource preview-")).at(-1) ?? "");
      fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    }
    expect(new Set(ids).size).toBe(2);
    expect(Object.keys(services.core.snapshot().widgetData).filter((id) => id.startsWith("preview"))).toEqual([]);
  });
});

describe("Settings › Widgets: Custom HTML widgets (advanced)", () => {
  function openSettings(policy: (typeof PREVIEW_POLICIES)[keyof typeof PREVIEW_POLICIES], extra: Parameters<typeof fakeServices>[0] = {}) {
    const services = fakeServices({ settings, stepMs: 20, seed: false, widgetPolicy: policy, ...extra });
    render(<App platform={browserPlatform} {...services} />);
    return services;
  }
  async function goToSettings() {
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
  }
  const toggle = () => screen.getByRole("switch", { name: "Custom HTML widgets (advanced)" }) as HTMLInputElement;
  const eligibility = () => screen.getByTestId("custom-html-eligibility").textContent;

  it("is off by default, and the HTML path is closed while it's off (acceptance 4)", async () => {
    const services = openSettings(PREVIEW_POLICIES.windows);
    await goToSettings();
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    expect(toggle().checked).toBe(false);
    expect((await services.engine.hostSettings()).customHtml).toEqual({ on: false, acceptedResiduals: [] });
    await expect(services.core.addWidget({ id: "w-x", type: "agent", title: "x", html: "<p>x</p>" })).rejects.toThrow(/Custom HTML widgets are off/);
    const proposal = await services.core.proposeWidget("open pull requests", AUTO_ACCOUNT);
    expect(proposal.html).toBeUndefined();
  });

  it("on Windows: available; turning it on explains what it means and opens the HTML path", async () => {
    const services = openSettings(PREVIEW_POLICIES.windows);
    await goToSettings();
    await vi.waitFor(() => expect(eligibility()).toBe("Available on this device."));
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    fireEvent.click(toggle());
    expect(await screen.findByTestId("custom-html-explainer")).toBeTruthy();
    expect(toggle().checked).toBe(true);
    expect((await services.engine.hostSettings()).customHtml.on).toBe(true);
    expect((await services.core.proposeWidget("open pull requests", AUTO_ACCOUNT)).html).toBeTruthy();
  });

  it("on macOS today: not eligible (the DNS-prefetch leak), so it can't turn on, with the reason behind a fold", async () => {
    const services = openSettings(PREVIEW_POLICIES.macos);
    await goToSettings();
    await vi.waitFor(() => expect(eligibility()).toBe("Not available on this device."));
    expect(toggle().disabled).toBe(true);
    expect(screen.getByTestId("custom-html-why").textContent).toMatch(/internet name lookups/);
    await expect(services.core.setCustomHtml(true)).resolves.toBe(false);
    expect((await services.engine.hostSettings()).customHtml.on).toBe(false);
  });

  it("on Linux: not eligible in v0", async () => {
    const services = openSettings(PREVIEW_POLICIES.linux);
    await goToSettings();
    await vi.waitFor(() => expect(eligibility()).toBe("Not available on this device."));
    expect(toggle().disabled).toBe(true);
    await expect(services.core.setCustomHtml(true)).resolves.toBe(false);
  });

  it("on macOS once #36 lands: shows the local-network warning, and turns on only after it is confirmed", async () => {
    const services = openSettings(PREVIEW_POLICIES["macos-local"]);
    await goToSettings();
    await vi.waitFor(() => expect(eligibility()).toMatch(/after you read and confirm a warning/));
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    fireEvent.click(toggle());
    const dialog = screen.getByRole("dialog", { name: "Turn on Custom HTML widgets?" });
    expect(within(dialog).getByTestId("custom-html-warning").textContent).toBe(
      "Custom HTML widgets can reach devices on your local network (link-local addresses) and services on this Mac, but can't reach the internet.",
    );
    const turnOn = within(dialog).getByRole("button", { name: "Turn on" }) as HTMLButtonElement;
    expect(turnOn.disabled).toBe(true);
    expect((await services.engine.hostSettings()).customHtml.on).toBe(false);
    // The core refuses it unconfirmed, too.
    await expect(services.core.setCustomHtml(true)).resolves.toBe(false);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "I understand" }));
    fireEvent.click(turnOn);
    await vi.waitFor(async () => expect((await services.engine.hostSettings()).customHtml).toEqual({ on: true, acceptedResiduals: ["local-network"] }));
    expect(await screen.findByTestId("custom-html-explainer")).toBeTruthy();
  });

  it("changes only through its gated setter: the service-settings path can't write it, and Off forgets the confirmation", async () => {
    const services = openSettings(PREVIEW_POLICIES["macos-local"]);
    await vi.waitFor(() => expect(services.core.snapshot().service).not.toBeNull());
    await vi.waitFor(() => expect(services.core.snapshot().widgetPolicy).not.toBeNull());
    // A caller can't skip the confirm step by writing the setting directly.
    await services.core.updateServiceSettings({ customHtml: { on: true, acceptedResiduals: ["local-network"] } } as never);
    expect((await services.engine.hostSettings()).customHtml).toEqual({ on: false, acceptedResiduals: [] });
    expect(services.core.snapshot().service?.customHtml).toEqual({ on: false, acceptedResiduals: [] });
    // Other service settings still go through.
    await services.core.updateServiceSettings({ startAtLogin: false });
    expect((await services.engine.hostSettings()).startAtLogin).toBe(false);
    // Confirmed, then off: the next On asks again.
    await expect(services.core.setCustomHtml(true, "local-network")).resolves.toBe(true);
    await services.core.setCustomHtml(false);
    expect((await services.engine.hostSettings()).customHtml).toEqual({ on: false, acceptedResiduals: [] });
    await expect(services.core.setCustomHtml(true)).resolves.toBe(false);
  });

  it("shares the host settings with Pending on you: each switch's write keeps the other's", async () => {
    const services = openSettings(PREVIEW_POLICIES.windows);
    await vi.waitFor(() => expect(services.core.snapshot().service).not.toBeNull());
    await vi.waitFor(() => expect(services.core.snapshot().widgetPolicy).not.toBeNull());
    await services.core.setPendingMuted(true);
    await services.core.setPendingEnabled(false);
    // Custom HTML's own writer goes through the same path as every host setting: Pending's
    // switches stay as the owner left them, in the host and in the core's marker.
    await expect(services.core.setCustomHtml(true)).resolves.toBe(true);
    expect(await services.engine.hostSettings()).toMatchObject({ pendingMuted: true, pendingOn: false, customHtml: { on: true } });
    expect(services.core.snapshot().pendingMarker).toMatchObject({ muted: true, enabled: false });
    // And a Pending write leaves Custom HTML on.
    await services.core.setPendingEnabled(true);
    expect(services.core.snapshot().service?.customHtml.on).toBe(true);
    expect(services.core.snapshot().pendingMarker.enabled).toBe(true);
  });

  it("says what the sandbox can reach from the policy's residual: 'no network' only where there is none", async () => {
    const windows = openSettings(PREVIEW_POLICIES.windows);
    await goToSettings();
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    fireEvent.click(toggle());
    const explainer = await screen.findByTestId("custom-html-explainer");
    expect(explainer.textContent).toMatch(/It has no network access\./);
    await windows.core.setCustomHtml(false);
    cleanup();

    const mac = openSettings(PREVIEW_POLICIES["macos-local"]);
    await goToSettings();
    await vi.waitFor(() => expect(mac.core.snapshot().widgetPolicy).not.toBeNull());
    await act(() => mac.core.setCustomHtml(true, "local-network"));
    const macExplainer = await screen.findByTestId("custom-html-explainer");
    expect(macExplainer.textContent).toMatch(/can reach devices on your local network.*but can't reach the internet/);
    expect(macExplainer.textContent).not.toMatch(/no network/);
    // The Ask flow's Custom HTML caption says the same.
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    const dialog = await openAsk();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it" }));
    await within(dialog).findByTestId("widget-preview");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Custom HTML" }));
    const caption = within(dialog).getByText(/Agent-written HTML/);
    expect(caption.textContent).toMatch(/no internet access; can reach devices on your local network and this Mac/);
    expect(caption.textContent).not.toMatch(/no network/);
  });

  it("fails closed on a residual rlx can't describe", async () => {
    const services = openSettings({ ...PREVIEW_POLICIES.windows, residual: "something-new" });
    await goToSettings();
    await vi.waitFor(() => expect(eligibility()).toBe("Not available on this device."));
    await expect(services.core.setCustomHtml(true, "something-new")).resolves.toBe(false);
  });
});

describe("timer and pomodoro state lives in the core", () => {
  it("keeps a running timer across leaving Home, and the core notifies when it ends", async () => {
    vi.useFakeTimers();
    const services = fakeServices({ settings: { ...settings, widgets: [{ id: "w-timer", type: "timer" }] }, stepMs: 20, seed: false });
    render(<App platform={browserPlatform} {...services} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    act(() => vi.advanceTimersByTime(60_000));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.queryByTestId("timer-display")).toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    expect(screen.getByTestId("timer-display").textContent).toBe("03:00");
    act(() => vi.advanceTimersByTime(3 * 60_000));
    expect(screen.getByRole("alert", { name: "Notification: Timer finished" })).toBeTruthy();
    expect(screen.getByTestId("timer-display").textContent).toBe("00:00");
  });
});

describe("the core's gate for specs", () => {
  it("refuses a spec that fails the validator, reads with a write tool, or names an agent that isn't yours", async () => {
    const { core } = fakeServices({ settings, stepMs: 20, seed: false });
    const source = OPEN_PRS_SPEC.source as Extract<WidgetSpec["source"], { kind: "connector" }>;
    await expect(core.addWidget(declarative({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__merge_pull_request" } }))).rejects.toThrow(/read tools/);
    await expect(core.addWidget(declarative({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__unknown" } }))).rejects.toThrow(/read tools/);
    await expect(core.addWidget(declarative({ ...OPEN_PRS_SPEC, source: { kind: "agent", agentId: "nobody" } }))).rejects.toThrow(/your agents/);
    await expect(core.addWidget({ id: "w-x", type: "declarative", spec: { ...OPEN_PRS_SPEC, style: "x" } as unknown as WidgetSpec })).rejects.toThrow(/isn't valid/);
    await expect(core.previewWidget({ ...OPEN_PRS_SPEC, source: { ...source, tool: "mcp__claude_ai_GitHub__merge_pull_request" } })).rejects.toThrow(/read tools/);
    const before = core.snapshot().settings.widgets.length;
    await core.addWidget(declarative(OPEN_PRS_SPEC, "w-ok"));
    expect(core.snapshot().settings.widgets).toHaveLength(before + 1);
  });

  it("shows an agent's latest output: empty until its run finishes, then its notes", async () => {
    const notes = spec("pipeline-notes");
    const services = fakeServices({ settings: { ...settings, widgets: [declarative(notes)] }, stepMs: 5 });
    render(<App platform={browserPlatform} {...services} />);
    const tile = await screen.findByRole("region", { name: "Pipeline notes" });
    expect(await within(tile).findByText(notes.empty)).toBeTruthy();
    // The GTM agent's seeded run finishes, then a refresh reads its output: no run of its own.
    await vi.waitFor(async () => expect((await services.engine.runs({ jobId: "job-gtm-agent" }))[0]?.state).toBe("done"), { timeout: 5000 });
    fireEvent.click(within(tile).getByRole("button", { name: "More actions for Pipeline notes" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh now" }));
    expect(await within(tile).findByText(/no reply in 5 days/)).toBeTruthy();
    expect((await services.engine.runs()).filter((r) => r.kind === "widget_refresh")).toEqual([]);
  });
});
