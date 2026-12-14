import { useEffect, useState } from "react";
import { registerCommand, temporaryAdvice } from "../core/dashboards/agentTools.ts";
import { SANDBOX_HOME, engineHome, homeProblem } from "../engine/adapter/home.ts";
import { useFleet } from "../fleet/context.ts";
import { CopyCommand } from "../fleet/FleetScreen.tsx";
import { useFleetCrumb } from "../fleet/model.ts";
import { useApp } from "../state/context.ts";
import { TERMINAL_FONT_MAX, TERMINAL_FONT_SIZES, type Density, type ThemeMode } from "../state/model.ts";
import { ACCENT_PRESETS, FAMILIES, fitAccent, resolveTheme, type ThemeFamily } from "../theme/themes.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { useSessions } from "../sessions/useSessions.ts";

/**
 * Settings: Appearance (with the terminals' font), Developer (where new agents start, rlx's
 * fleet.host; the engine home), Agents (the command that lets fleet agents use dashboards) and
 * About. The general-user sections (Send safety, Your agent,
 * Pending on you, Widgets, rlx service, This space, Devices, This device) are in
 * deprecated/src/screens/Settings.tsx.
 */

const DENSITIES: { id: Density; label: string }[] = [
  { id: "spacious", label: "Spacious" },
  { id: "default", label: "Default" },
  { id: "compact", label: "Compact" },
];

const THEME_MODES: { id: ThemeMode; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
  { id: "system", label: "Match system" },
];

/** Where Appearance's settings live: the host this window shows (owner brief §4). Developer's stay on this device. */
function HostNote() {
  const current = useSessions()?.snapshot.current;
  return (
    <p className="muted settings__host" data-testid="settings-host">
      {current && current.target.kind === "ssh" ? (
        <>
          Saved with the rlx on <strong>{current.label}</strong>, so every device connected to it sees them.
        </>
      ) : (
        "Saved with your local rlx, so every device connected to it sees them."
      )}
    </p>
  );
}

export function Settings({ osDark }: { osDark: boolean }) {
  const { state, updateSettings, dispatch } = useApp();
  const s = state.settings;
  const [customHex, setCustomHex] = useState(s.accent.kind === "custom" ? s.accent.hex : "#E040FB");
  const theme = resolveTheme(s.family, s.mode, osDark);
  const crumbs = useFleetCrumb();

  return (
    <div className="settings">
      <CenterNav
        crumbs={crumbs}
        title="Settings"
        sections={[
          { id: "appearance", label: "Appearance" },
          { id: "developer", label: "Developer" },
          { id: "agents", label: "Agents" },
          { id: "about", label: "About" },
        ]}
      />

      <HostNote />

      <section className="settings__section" id="appearance" aria-labelledby="appearance-title">
        <h2 id="appearance-title">Appearance</h2>
        <fieldset className="field-group">
          <legend>Theme</legend>
          <div className="theme-grid">
            {FAMILIES.map((f) => (
              <label key={f.family} className={`theme-card${s.family === f.family ? " is-active" : ""}`}>
                <input type="radio" name="theme-family" value={f.family} checked={s.family === f.family} onChange={() => updateSettings({ family: f.family as ThemeFamily })} />
                <span className="theme-card__swatches" data-theme={resolveTheme(f.family, s.mode, osDark).name} aria-hidden="true">
                  <span className="swatch-background" />
                  <span className="swatch-panel" />
                  <span className="swatch-primary" />
                  <span className="swatch-accent" />
                </span>
                {f.label}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="field-group">
          <legend>Mode</legend>
          <div className="segmented">
            {THEME_MODES.map((m) => (
              <label key={m.id} className={`segmented__option${s.mode === m.id ? " is-active" : ""}`}>
                <input type="radio" name="theme-mode" value={m.id} checked={s.mode === m.id} onChange={() => updateSettings({ mode: m.id })} />
                {m.label}
              </label>
            ))}
          </div>
          <p className="muted">Showing {theme.label}.</p>
        </fieldset>
        <fieldset className="field-group">
          <legend>Accent</legend>
          <div className="segmented segmented--wrap">
            <label className={`segmented__option${s.accent.kind === "theme" ? " is-active" : ""}`}>
              <input type="radio" name="accent" checked={s.accent.kind === "theme"} onChange={() => updateSettings({ accent: { kind: "theme" } })} />
              Theme default
            </label>
            {ACCENT_PRESETS.map((p) => (
              <label key={p.id} className={`segmented__option${s.accent.kind === "preset" && s.accent.id === p.id ? " is-active" : ""}`}>
                <input type="radio" name="accent" checked={s.accent.kind === "preset" && s.accent.id === p.id} onChange={() => updateSettings({ accent: { kind: "preset", id: p.id } })} />
                <span className="swatch" style={{ ["--swatch" as string]: theme.dark ? p.dark : p.light }} aria-hidden="true" />
                {p.label}
              </label>
            ))}
            <label className={`segmented__option${s.accent.kind === "custom" ? " is-active" : ""}`}>
              <input type="radio" name="accent" checked={s.accent.kind === "custom"} onChange={() => updateSettings({ accent: { kind: "custom", hex: customHex.toUpperCase() } })} />
              Custom
            </label>
          </div>
          <label className="field field--inline">
            <span>Custom colour</span>
            <input
              type="color"
              value={customHex}
              aria-label="Custom accent colour"
              onChange={(e) => {
                setCustomHex(e.target.value);
                updateSettings({ accent: { kind: "custom", hex: e.target.value.toUpperCase() } });
              }}
            />
            {s.accent.kind === "custom" ? (
              <span className="muted" data-testid="fitted-accent">
                Shown as {fitAccent(theme, s.accent.hex)} so text stays readable
              </span>
            ) : null}
          </label>
        </fieldset>
        <fieldset className="field-group">
          <legend>Density</legend>
          <div className="segmented">
            {DENSITIES.map((d) => (
              <label key={d.id} className={`segmented__option${s.density === d.id ? " is-active" : ""}`}>
                <input type="radio" name="density" value={d.id} checked={s.density === d.id} onChange={() => updateSettings({ density: d.id })} />
                {d.label}
              </label>
            ))}
          </div>
        </fieldset>
        <TerminalFontFields />
      </section>

      <section className="settings__section" id="developer" aria-labelledby="developer-title">
        <h2 id="developer-title">Developer</h2>
        <FleetHostField />
        <EngineHomeField />
      </section>

      <AgentsSection />

      <section className="settings__section" id="about" aria-labelledby="about-title">
        <h2 id="about-title">About</h2>
        <div className="button-row">
          <button type="button" className="button" onClick={() => dispatch({ type: "about", open: true })}>
            About rlx
          </button>
        </div>
      </section>
    </div>
  );
}

/**
 * Agents: the one command that lets the fleet's agents (Claude Code) use the dashboards, with
 * this app's real executable. Copy only: the app never writes an agent's config.
 */
function AgentsSection() {
  const { platform } = useApp();
  const [where, setWhere] = useState<{ exe: string | null; os: string; temporary: boolean } | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    let live = true;
    // Never "asking" for good: an app that couldn't say where it is says so.
    void platform.appInfo().then(
      (info) => {
        if (live) setWhere({ exe: info.exe, os: info.os, temporary: info.exeTemporary });
      },
      () => {
        if (live) setLost(true);
      },
    );
    return () => {
      live = false;
    };
  }, [platform]);
  return (
    <section className="settings__section" id="agents" aria-labelledby="agents-title">
      <h2 id="agents-title">Agents</h2>
      <div className="field" data-testid="agents-dashboards">
        <span>Let your fleet agents use dashboards</span>
        {lost ? (
          <p className="muted" data-testid="agents-where-lost">
            The app couldn't say where it is, so there is no command to copy. Open Settings again to ask again.
          </p>
        ) : !where?.exe ? (
          <p className="muted">Asking the app where it is…</p>
        ) : where.temporary ? (
          <TemporaryAdvice os={where.os} />
        ) : (
          <>
            <p className="muted">Run this once in a terminal. Agents started after it can make and arrange dashboards; a delete always waits for you to confirm.</p>
            <CopyCommand command={registerCommand(where.exe, where.os)} testId="mcp-command" />
            <details className="fold">
              <summary>More than one Claude account</summary>
              <p className="muted">Run it again for each account with its own config, with that account's CLAUDE_CONFIG_DIR set.</p>
            </details>
          </>
        )}
      </div>
    </section>
  );
}

/** In place of the command while rlx runs from a place that goes when it quits: what to do, the why folded. */
function TemporaryAdvice({ os }: { os: string }) {
  const { todo, why } = temporaryAdvice(os);
  return (
    <>
      <p data-testid="mcp-temporary">{todo}</p>
      <details className="fold">
        <summary>Why</summary>
        <p className="muted">{why}</p>
      </details>
    </>
  );
}

/** The terminals' font family and size, kept on this device and applied to open views at once. */
function TerminalFontFields() {
  const { state, updateSettings } = useApp();
  const { terminalFont, terminalFontSize } = state.settings;
  return (
    <fieldset className="field-group">
      <legend>Terminal font</legend>
      <label className="field field--inline">
        <span>Family</span>
        <input
          value={terminalFont}
          maxLength={TERMINAL_FONT_MAX}
          placeholder="The theme's monospace"
          spellCheck={false}
          autoCapitalize="off"
          aria-label="Terminal font family"
          onChange={(e) => updateSettings({ terminalFont: e.target.value })}
        />
      </label>
      <label className="field field--inline">
        <span>Size</span>
        <input
          type="range"
          min={TERMINAL_FONT_SIZES.min}
          max={TERMINAL_FONT_SIZES.max}
          step={1}
          value={terminalFontSize}
          aria-label="Terminal font size"
          aria-valuetext={`${terminalFontSize} px`}
          onChange={(e) => updateSettings({ terminalFontSize: Number(e.target.value) })}
        />
        <span className="muted" data-testid="terminal-font-size">
          {terminalFontSize} px
        </span>
      </label>
      <p className="muted">A view shrinks the font when the agent's pane is bigger than the view; it never resizes the pane.</p>
    </fieldset>
  );
}

const HOSTS = [
  { id: "tmux", label: "tmux" },
  { id: "rlxd", label: "rlxd" },
] as const;

/** The OS when the app couldn't say which it is (its app info failed). */
const OS_UNKNOWN = "unknown";
/** Said with the host picker then: both hosts are offered. */
export const OS_UNKNOWN_NOTE = "The app couldn't tell which OS it runs on, so both hosts are offered: rlx refuses one this machine can't run.";

/**
 * Where new agents start: rlx's `fleet.host`, read with `rlx config get` (or a listing's
 * spawn_host) and written with `rlx config set`, never by editing config.toml. An rlx before
 * 0.11.0 has no such key: tmux then, unchangeable. Native Windows has no tmux, and rlx refuses
 * `config set fleet.host tmux` there (invalid_value, rlx caee40c4b), so tmux isn't offered; no
 * host is offered until the app knows its OS, so it never shows for a moment there either. A
 * fleet.host already tmux on native Windows (set before, or by hand) is said, and rlxd offered.
 * An app that couldn't learn its OS offers both, and says so.
 */
function FleetHostField() {
  const { hostSetting, readHost, readHostIfStale, setHost, host } = useFleet();
  const { toast, platform } = useApp();
  const [saving, setSaving] = useState(false);
  const [os, setOs] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Never an empty picker: an OS the app couldn't learn offers both hosts, with a note, and rlx
    // refuses one this machine can't run in its own words (invalid_value's detail, rlx 6a7c329e8).
    void platform.appInfo().then(
      (info) => {
        if (live) setOs(info.os);
      },
      () => {
        if (live) setOs(OS_UNKNOWN);
      },
    );
    return () => {
      live = false;
    };
  }, [platform]);
  const windows = os === "windows";
  const hosts = os === null ? [] : windows ? HOSTS.filter((h) => h.id !== "tmux") : HOSTS;
  useEffect(() => {
    if (hostSetting === null) void readHost();
  }, [hostSetting, readHost]);
  // Read again when the window comes back, so an answer rlx couldn't give (or a change made in a
  // terminal) doesn't stay for the session: once the last answer is 10 s old, as the fleet's own
  // focus read (each read is an rlx process).
  useEffect(() => {
    window.addEventListener("focus", readHostIfStale);
    return () => window.removeEventListener("focus", readHostIfStale);
  }, [readHostIfStale]);
  const unsupported = hostSetting?.state === "unsupported";
  const unknown = hostSetting?.state === "unknown" ? hostSetting.detail : null;
  const value = hostSetting?.state === "set" ? hostSetting.value : host.value;
  const disabled = saving || hostSetting?.state !== "set";
  return (
    <fieldset className="field-group" data-testid="fleet-host">
      <legend>New agents start in</legend>
      <div className="segmented">
        {hosts.map((h) => (
          <label key={h.id} className={`segmented__option${value === h.id ? " is-active" : ""}`}>
            <input
              type="radio"
              name="fleet-host"
              value={h.id}
              checked={value === h.id}
              disabled={disabled}
              onChange={() => {
                setSaving(true);
                void setHost(h.id).then((next) => {
                  setSaving(false);
                  if (next?.state === "set") toast(`New agents start in ${next.value}`, "success");
                  else if (next?.state === "unknown") toast(next.detail, "error");
                });
              }}
            />
            {h.label}
          </label>
        ))}
      </div>
      <p className="muted" data-testid="fleet-host-note">
        {hostSetting === null
          ? "Asking rlx…"
          : unsupported
            ? "tmux: choosing needs rlx 0.11.0."
            : unknown
              ? `rlx didn't say: ${unknown}`
              : windows && value === "tmux"
                ? "rlx's fleet.host is tmux, which native Windows doesn't have: choose rlxd."
                : `rlx's fleet.host. Agents already running stay where they are.${windows ? " Native Windows has no tmux." : os === OS_UNKNOWN ? ` ${OS_UNKNOWN_NOTE}` : ""}`}
      </p>
    </fieldset>
  );
}

function EngineHomeField() {
  const { state, updateSettings } = useApp();
  const [value, setValue] = useState(state.settings.engineHome);
  const problem = homeProblem(value);
  return (
    <form
      className="field"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) updateSettings({ engineHome: value.trim() });
      }}
    >
      <label htmlFor="engine-home">Engine home (rlx's AISQUARE_HOME)</label>
      <div className="composer">
        <input
          id="engine-home"
          value={value}
          placeholder={SANDBOX_HOME}
          aria-invalid={problem ? true : undefined}
          aria-describedby="engine-home-help"
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" className="button" disabled={Boolean(problem) || value.trim() === state.settings.engineHome}>
          Save
        </button>
      </div>
      <span id="engine-home-help" className={problem ? "error-text" : "muted"} data-testid="engine-home-help">
        {problem ?? `Using ${engineHome(state.settings.engineHome)}. The app never reads or writes your real rlx home.`}
      </span>
    </form>
  );
}
