import { useState } from "react";
import { SignOff } from "../brand/SignOff.tsx";
import {
  CLAUDE_MEMORY_LABEL,
  CLAUDE_MEMORY_LOCKED,
  CLAUDE_MEMORY_ON_NOTE,
  CLAUDE_MEMORY_UNKNOWN_SPACE,
  CLAUDE_MEMORY_WHY,
  externalMemoryChange,
  memoryChangedBy,
  memoryOn,
} from "../core/claudeMemory.ts";
import { connectorLabel } from "../core/connectors.ts";
import { CUSTOM_HTML_DEFAULT, customHtmlStatus, sandboxReach } from "../core/customHtml.ts";
import { isConfirmed } from "../core/pairing.ts";
import { SANDBOX_HOME, engineHome, homeProblem } from "../engine/adapter/home.ts";
import { useHostSettings, useNow } from "../engine/hooks.ts";
import { useApp } from "../state/context.ts";
import { CONNECTOR_NAMES, type Density, type SendMode, type ThemeMode } from "../state/model.ts";
import { ACCENT_PRESETS, FAMILIES, fitAccent, resolveTheme, type ThemeFamily } from "../theme/themes.ts";
import { CenterNav } from "../ui/CenterNav.tsx";
import { Modal } from "../ui/Modal.tsx";
import { MoreMenu, type MenuItem } from "../ui/MoreMenu.tsx";
import { ago } from "../widgets/time.ts";
import { useSessions } from "../sessions/useSessions.ts";
import { DevicesSection } from "./Devices.tsx";

const MODES: { id: SendMode; label: string; help: string }[] = [
  { id: "draft", label: "Draft", help: "You approve every send (default)" },
  { id: "preapproved", label: "Pre-approved", help: "Standing approvals you confirmed send on their own; anything else is a draft" },
  { id: "auto", label: "Auto", help: "Sends after a 10-second hold with Undo. Risky" },
];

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

/** Where the settings above "This device" live: the host this window shows (owner brief §4). */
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
  const { state, updateSettings, dispatch, navigate, core } = useApp();
  const s = state.settings;
  const [autoFor, setAutoFor] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [customHex, setCustomHex] = useState(s.accent.kind === "custom" ? s.accent.hex : "#E040FB");
  const theme = resolveTheme(s.family, s.mode, osDark);

  const setMode = (connector: string, mode: SendMode) => {
    if (mode === "auto") {
      setAutoFor(connector);
      setTyped("");
      return;
    }
    void core.setSendMode(connector, mode);
  };

  return (
    <div className="settings">
      <CenterNav
        title="Settings"
        sections={[
          { id: "send-safety", label: "Send safety" },
          { id: "appearance", label: "Appearance" },
          { id: "agent", label: "Your agent" },
          { id: "pending", label: "Pending on you" },
          { id: "widgets", label: "Widgets" },
          { id: "service", label: "rlx service" },
          { id: "space", label: "This space" },
          { id: "devices", label: "Devices" },
          { id: "device", label: "This device" },
          { id: "developer", label: "Developer" },
          { id: "about", label: "About" },
        ]}
      />

      <HostNote />

      <section className="settings__section" id="send-safety" aria-labelledby="send-safety-title">
        <h2 id="send-safety-title">Send safety</h2>
        <p className="muted">How {s.agentName} may send on your behalf, per connector.</p>
        {CONNECTOR_NAMES.map((connector) => {
          const current = s.sendModes[connector] ?? "draft";
          const name = connectorLabel(connector);
          return (
            <fieldset key={connector} className="send-mode">
              <legend>{name}</legend>
              <div className="segmented">
                {MODES.map((mode) => (
                  <label key={mode.id} className={`segmented__option${current === mode.id ? " is-active" : ""}${mode.id === "auto" ? " segmented__option--risk" : ""}`}>
                    <input
                      type="radio"
                      name={`send-${connector}`}
                      value={mode.id}
                      checked={current === mode.id}
                      onChange={() => setMode(connector, mode.id)}
                      aria-describedby={`help-${connector}-${mode.id}`}
                    />
                    {mode.label}
                  </label>
                ))}
              </div>
              <p className="muted" id={`help-${connector}-${current}`}>
                {MODES.find((m) => m.id === current)?.help}
              </p>
              {current === "auto" ? <p className="warning-text">Auto is on: messages to {name} send after a 10-second hold.</p> : null}
            </fieldset>
          );
        })}
      </section>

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

      <section className="settings__section" id="agent" aria-labelledby="agent-title">
        <h2 id="agent-title">Your agent</h2>
        <label className="field">
          <span>Agent name</span>
          <input value={s.agentName} maxLength={32} onChange={(e) => updateSettings({ agentName: e.target.value })} />
        </label>
        <label className="field">
          <span>Your name</span>
          <input value={s.ownerName} maxLength={64} onChange={(e) => updateSettings({ ownerName: e.target.value })} />
        </label>
        <p>
          <span className="muted">Sign-off: </span>
          <SignOff agentName={s.agentName} ownerName={s.ownerName} />
        </p>
      </section>

      <PendingSection />
      <WidgetsSection />

      <ServiceSection />
      <SpaceSection />
      <DevicesSection />

      <section className="settings__section" id="device" aria-labelledby="device-title">
        <h2 id="device-title">This device</h2>
        <p className="muted">Only here, whichever rlx this window shows: notifications and saved SSH sessions.</p>
        <label className="switch">
          <input type="checkbox" role="switch" checked={s.notifications} onChange={(e) => updateSettings({ notifications: e.target.checked })} />
          <span className="switch__track" aria-hidden="true" />
          Show notifications on this device
        </label>
      </section>

      <section className="settings__section" id="developer" aria-labelledby="developer-title">
        <h2 id="developer-title">Developer</h2>
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={s.devMode}
            onChange={(e) => {
              updateSettings({ devMode: e.target.checked });
            }}
          />
          <span className="switch__track" aria-hidden="true" />
          Developer mode: show raw runs and logs, and Fleet, Board and Panes for your rlx projects
        </label>
        {/* Technical detail: only in Developer mode. */}
        {s.devMode ? <EngineHomeField /> : null}
      </section>

      <section className="settings__section" id="about" aria-labelledby="about-title">
        <h2 id="about-title">About</h2>
        <div className="button-row">
          <button type="button" className="button" onClick={() => dispatch({ type: "about", open: true })}>
            About rlx
          </button>
          <button
            type="button"
            className="button"
            onClick={() => {
              updateSettings({ onboarded: false });
              navigate({ name: "home" });
            }}
          >
            Run setup again
          </button>
        </div>
      </section>

      {autoFor ? (
        <Modal
          title={`Turn on Auto for ${connectorLabel(autoFor)}?`}
          tone="warning"
          onClose={() => setAutoFor(null)}
          footer={
            <>
              <button type="button" className="button" onClick={() => setAutoFor(null)}>
                Keep drafts
              </button>
              <button
                type="button"
                className="button button--warning"
                disabled={typed.trim().toUpperCase() !== "AUTO"}
                onClick={() => {
                  // The core has the last word on Auto (its own dialog, once it has one).
                  void core.setSendMode(autoFor, "auto");
                  setAutoFor(null);
                }}
              >
                Turn on Auto
              </button>
            </>
          }
        >
          <div className="risk" role="alert">
            <strong>This is risky.</strong>
            <ul>
              <li>{s.agentName} will send messages without asking you first, after a 10-second hold you can undo.</li>
              <li>Text in messages {s.agentName} reads could trick it into sending to anyone this connector can reach.</li>
              <li>Sends are limited to 10 an hour and every one is logged in Activity.</li>
            </ul>
          </div>
          <label className="field">
            <span>Type AUTO to confirm</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type AUTO to confirm" />
          </label>
        </Modal>
      ) : null}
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

/**
 * "Pending on you"'s off switch: a host setting, so the app, the TUI and the Claude Code panel
 * all honour it. Off hides the badge, the section and the cards; the list itself is kept.
 */
function PendingSection() {
  const { state, core } = useApp();
  const ready = state.service !== null;
  return (
    <section className="settings__section" id="pending" aria-labelledby="pending-settings-title">
      <h2 id="pending-settings-title">Pending on you</h2>
      <label className="switch">
        <input type="checkbox" role="switch" checked={state.pendingMarker.enabled} disabled={!ready} onChange={(e) => void core.setPendingEnabled(e.target.checked)} />
        <span className="switch__track" aria-hidden="true" />
        Pending on you: one list of what waits on you, on every device
      </label>
    </section>
  );
}

/**
 * Settings › Widgets. Agent-made widgets are declarative: rlx draws them, no code runs. "Custom
 * HTML widgets (advanced)" lets agents offer agent-written HTML instead. It is the host's
 * setting, off by default, and whether this device can run them is the core's widget policy:
 * the switch can't turn on where the policy says no, and where the policy reports a residual
 * the owner must confirm its warning first (src/core/customHtml.ts).
 */
function WidgetsSection() {
  const { state, core } = useApp();
  const setting = state.service?.customHtml ?? CUSTOM_HTML_DEFAULT;
  const status = customHtmlStatus(state.widgetPolicy, setting);
  const [confirming, setConfirming] = useState<{ residual: string; warning: string } | null>(null);
  const [understood, setUnderstood] = useState(false);
  const canRunHere = status.kind === "available" || status.kind === "needs-confirm";
  const on = setting.on;
  const askToConfirm = (residual: string, warning: string) => {
    setUnderstood(false);
    setConfirming({ residual, warning });
  };
  const toggle = (next: boolean) => {
    if (!next) void core.setCustomHtml(false);
    else if (status.kind === "needs-confirm") askToConfirm(status.residual, status.warning);
    else void core.setCustomHtml(true);
  };
  const eligibility =
    status.kind === "loading"
      ? "Checking this device…"
      : status.kind === "unavailable"
        ? "Not available on this device."
        : status.kind === "needs-confirm"
          ? "Available on this device, after you read and confirm a warning."
          : "Available on this device.";
  return (
    <section className="settings__section" id="widgets" aria-labelledby="widgets-title">
      <h2 id="widgets-title">Widgets</h2>
      <p className="muted">{state.settings.agentName} describes the widgets you ask for, and rlx draws them with its own components. No code runs.</p>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={!state.service || status.kind === "loading" || (!on && !canRunHere)}
          aria-describedby="custom-html-eligibility"
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="switch__track" aria-hidden="true" />
        Custom HTML widgets (advanced)
      </label>
      <p className="muted" id="custom-html-eligibility" data-testid="custom-html-eligibility">
        {eligibility}
      </p>
      {status.kind === "unavailable" ? (
        <details className="fold" data-testid="custom-html-why">
          <summary>Why</summary>
          <p className="muted">{status.reason}</p>
          {state.settings.devMode ? (
            <p className="muted">
              <code>{status.detail}</code>
            </p>
          ) : null}
        </details>
      ) : null}
      {on && status.kind === "available" ? (
        <p className="settings__note" data-testid="custom-html-explainer">
          Agents may now offer a widget they wrote themselves, labelled “Custom HTML”. It runs in a sandbox with no access to your data or to rlx, and sees only what rlx gives it.{" "}
          {sandboxReach(state.widgetPolicy?.residual).sentence}
        </p>
      ) : null}
      {on && status.kind === "needs-confirm" ? (
        <div className="button-row">
          <button type="button" className="button button--sm" onClick={() => askToConfirm(status.residual, status.warning)}>
            Review the warning for this device
          </button>
        </div>
      ) : null}
      {confirming ? (
        <Modal
          title="Turn on Custom HTML widgets?"
          tone="warning"
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button type="button" className="button" onClick={() => setConfirming(null)}>
                Keep them off
              </button>
              <button
                type="button"
                className="button button--warning"
                disabled={!understood}
                onClick={() => {
                  void core.setCustomHtml(true, confirming.residual);
                  setConfirming(null);
                }}
              >
                Turn on
              </button>
            </>
          }
        >
          <div className="risk" role="alert" data-testid="custom-html-warning">
            {confirming.warning}
          </div>
          <label className="check confirm-check">
            <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand
          </label>
        </Modal>
      ) : null}
    </section>
  );
}

/**
 * The rlx service's settings, read and written through the engine (rlxd's settings API). The
 * service owns the login item and the one tray icon; the app registers neither.
 */
function ServiceSection() {
  const { settings, update } = useHostSettings();
  return (
    <section className="settings__section" id="service" aria-labelledby="service-title">
      <h2 id="service-title">rlx service</h2>
      <p className="muted">Runs your agents in the background and keeps rlx's icon in the menu bar.</p>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={settings?.startAtLogin ?? false}
          disabled={!settings}
          onChange={(e) => void update({ startAtLogin: e.target.checked })}
        />
        <span className="switch__track" aria-hidden="true" />
        Start rlx at login
      </label>
      <fieldset className="field-group">
        <legend>Menu-bar icon</legend>
        <div className="segmented">
          {(
            [
              ["color", "Colour \\"],
              ["template", "Template"],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className={`segmented__option${settings?.serviceTrayIcon === value ? " is-active" : ""}`}>
              <input
                type="radio"
                name="service-tray-icon"
                checked={settings?.serviceTrayIcon === value}
                disabled={!settings}
                onChange={() => void update({ serviceTrayIcon: value })}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </section>
  );
}

/**
 * Settings › This space: the current space's own settings (the rlx this window shows), shared by
 * every device on it. "Let Claude Code keep its own memory" is the protected `policy.claude_memory`
 * (hub ruling + rlxd #68), OFF by default: when off, rlxd turns Claude Code's auto-memory off for
 * runs here, so erase can remove everything — rlx keeps its own memory of what matters. Only a
 * paired app device (the gate) may change it; an unpaired or app_changed device sees it disabled,
 * with how to change it. A change made on another paired device shows one quiet vouched-first line.
 * The space id comes from the engine (core state), never a constant: until the engine names it the
 * switch is disabled and nothing is written, so no write lands under a phantom space.
 */
function SpaceSection() {
  const { state, core, demo } = useApp();
  const now = useNow(30_000);
  const paired = isConfirmed(state.pairing);
  const space = state.claudeMemory.space;
  const known = space !== null;
  const on = known && memoryOn({ spaces: state.claudeMemory.spaces }, space);
  const external = known ? externalMemoryChange(state.claudeMemory.changes, space, state.claudeMemory.self) : undefined;
  const firstName = state.settings.ownerName.split(" ")[0] ?? "Your";
  const demoItems: MenuItem[] = demo
    ? [
        { label: "Desk PC turns on Claude Code memory (demo)", onSelect: () => void demo.changeMemoryElsewhere("device", true) },
        { label: "Desk PC turns off Claude Code memory (demo)", onSelect: () => void demo.changeMemoryElsewhere("device", false) },
      ]
    : [];
  return (
    <section className="settings__section" id="space" aria-labelledby="space-title">
      <div className="settings__section-head">
        <h2 id="space-title">This space</h2>
        {demo ? <MoreMenu label="This space demo controls" items={demoItems} className="settings__demo-menu" /> : null}
      </div>
      <p className="muted">{firstName}'s space — the rlx this window shows. Everyone on it sees these.</p>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={!paired || !known}
          onChange={(e) => {
            if (known) void core.setClaudeMemory(space, e.target.checked);
          }}
        />
        <span className="switch__track" aria-hidden="true" />
        {CLAUDE_MEMORY_LABEL}
      </label>
      {!known ? (
        <p className="muted" data-testid="claude-memory-unknown">
          {CLAUDE_MEMORY_UNKNOWN_SPACE}
        </p>
      ) : !paired ? (
        <p className="muted" data-testid="claude-memory-locked">
          {CLAUDE_MEMORY_LOCKED}
        </p>
      ) : null}
      {paired && on ? (
        <p className="settings__note" data-testid="claude-memory-note">
          {CLAUDE_MEMORY_ON_NOTE}
        </p>
      ) : null}
      {external ? (
        <p className="muted account-picker__changed" data-testid="claude-memory-changed">
          {memoryChangedBy(external.by)} · {ago(now, external.at)}
        </p>
      ) : null}
      <details className="fold" data-testid="claude-memory-why">
        <summary>Why</summary>
        <p className="muted">{CLAUDE_MEMORY_WHY}</p>
      </details>
    </section>
  );
}
