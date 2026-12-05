import { useState } from "react";
import { SANDBOX_HOME, engineHome, homeProblem } from "../engine/adapter/home.ts";
import { useApp } from "../state/context.ts";
import type { Density, ThemeMode } from "../state/model.ts";
import { ACCENT_PRESETS, FAMILIES, fitAccent, resolveTheme, type ThemeFamily } from "../theme/themes.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { useSessions } from "../sessions/useSessions.ts";

/**
 * Settings: Appearance, Developer and About. The general-user sections (Send safety, Your agent,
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

  return (
    <div className="settings">
      <CenterNav
        title="Settings"
        sections={[
          { id: "appearance", label: "Appearance" },
          { id: "developer", label: "Developer" },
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
      </section>

      <section className="settings__section" id="developer" aria-labelledby="developer-title">
        <h2 id="developer-title">Developer</h2>
        <EngineHomeField />
      </section>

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
