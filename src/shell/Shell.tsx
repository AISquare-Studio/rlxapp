import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { APP_HOMEPAGE_URL } from "../brand/homepage.ts";
import { protocolRangeLabel } from "../core/sessions.ts";
import { RlxMark } from "../brand/RlxMark.tsx";
import { useApp } from "../state/context.ts";
import { screenTitle, type Screen, type ScreenName } from "../state/model.ts";
import { Icon, type IconName } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";
import { useModalOpen } from "../ui/overlays.ts";
import { SessionControls } from "../sessions/NewSession.tsx";
import { useChrome } from "./useChrome.ts";
import { WindowButtons } from "./WindowChrome.tsx";

const DEV_SCREENS = new Set<ScreenName>(["runs", "fleet", "board", "panes", "terminals"]);

const MIN_SIDEBAR = 200;
const MAX_SIDEBAR = 380;

/**
 * The window is a 2-way split (owner amendment 4): the left pane (navigation) and the centre
 * (the selected item's screen, with its slim navigation line on top). Exactly one vertical
 * divider, between the two; no rail and no right-hand column. For now the left pane lists
 * Developer, the Dashboard and Settings; a TUI-style fleet sidebar replaces it later (the
 * developer pivot, 2026-12-05).
 */
export function Shell({ children }: { children: ReactNode }) {
  const { state, screen, dispatch } = useApp();
  const [sidebar, setSidebar] = useState(256);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey && event.key === "ArrowLeft") dispatch({ type: "back" });
      if (event.altKey && event.key === "ArrowRight") dispatch({ type: "forward" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dispatch]);

  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    const startX = event.clientX;
    const start = sidebar;
    const move = (e: PointerEvent) => setSidebar(Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, start + e.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onResizeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") setSidebar((w) => Math.max(MIN_SIDEBAR, w - 16));
    if (event.key === "ArrowRight") setSidebar((w) => Math.min(MAX_SIDEBAR, w + 16));
  };

  return (
    <div className="shell">
      <TitleBar />
      <div className="shell__body" data-testid="shell-body">
        <div className="sidebar-column" style={{ width: sidebar }} data-pane="left">
          <nav className="sidebar" aria-label="Navigation">
            <LeftPane />
          </nav>
        </div>
        <div
          className="resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the left pane"
          aria-valuemin={MIN_SIDEBAR}
          aria-valuemax={MAX_SIDEBAR}
          aria-valuenow={sidebar}
          tabIndex={0}
          onPointerDown={onResizeStart}
          onKeyDown={onResizeKey}
        />
        <main className="main" id="main" aria-label={screenTitle(screen)} data-pane="centre">
          {children}
        </main>
      </div>
      <Notices />
      <Toasts />
      {state.aboutOpen ? <AboutDialog /> : null}
    </div>
  );
}

/**
 * The window's top strip, and its title bar (owner brief §2): the mark, back/forward, which rlx
 * this window shows with "+ New session", and About; on Windows and Linux the window's own
 * minimize, maximize and close at the right end. Its empty parts drag the window.
 */
function TitleBar() {
  const { state, dispatch } = useApp();
  const chrome = useChrome();
  // The bar stays above a dialog's scrim; its app controls wait until the dialog closes.
  const modal = useModalOpen();
  return (
    <header className={`titlebar titlebar--${chrome.kind}`} data-tauri-drag-region>
      <div className="titlebar__brand" data-tauri-drag-region>
        <RlxMark className="titlebar__mark" />
      </div>
      <div className="titlebar__nav" inert={modal}>
        <button type="button" className="icon-button" aria-label="Back" disabled={state.index === 0} onClick={() => dispatch({ type: "back" })}>
          <Icon name="back" />
        </button>
        <button type="button" className="icon-button" aria-label="Forward" disabled={state.index >= state.history.length - 1} onClick={() => dispatch({ type: "forward" })}>
          <Icon name="forward" />
        </button>
      </div>
      <SessionControls inert={modal} />
      <div className="titlebar__spacer" data-tauri-drag-region />
      <div className="titlebar__tools" inert={modal}>
        <button type="button" className="icon-button" aria-label="About rlx" onClick={() => dispatch({ type: "about", open: true })}>
          <Icon name="info" />
        </button>
      </div>
      {chrome.kind === "custom" ? <WindowButtons /> : null}
    </header>
  );
}

function SideLink({ active, onClick, children, label }: { active: boolean; onClick: () => void; children: ReactNode; label?: string }) {
  return (
    <li>
      <button type="button" className={`side-link reveal-host${active ? " is-active" : ""}`} aria-current={active ? "page" : undefined} aria-label={label} onClick={onClick}>
        {children}
      </button>
    </li>
  );
}

/** The left pane, the same on every screen: where to go. */
function LeftPane() {
  const { screen, navigate } = useApp();
  const items: { name: ScreenName; label: string; icon: IconName; screen: Screen; active: boolean }[] = [
    { name: "runs", label: "Developer", icon: "terminal", screen: { name: "runs" }, active: DEV_SCREENS.has(screen.name) },
    { name: "home", label: "Dashboard", icon: "home", screen: { name: "home" }, active: screen.name === "home" },
    { name: "settings", label: "Settings", icon: "settings", screen: { name: "settings" }, active: screen.name === "settings" },
  ];
  return (
    <ul className="side-list">
      {items.map((item) => (
        <SideLink key={item.name} active={item.active} onClick={() => navigate(item.screen)} label={item.label}>
          <Icon name={item.icon} size={16} /> {item.label}
        </SideLink>
      ))}
    </ul>
  );
}

/** Mock system notifications, as a loud widget or a timer fires them. */
function Notices() {
  const { state, core, navigate } = useApp();
  if (!state.notices.length) return null;
  return (
    <div className="notices" aria-live="assertive">
      {state.notices.map((n) => (
        <div key={n.id} className="notice" role="alert" aria-label={`Notification: ${n.title}`}>
          <div className="notice__app">
            <RlxMark className="notice__mark" /> rlx <span className="muted">· now · mock notification</span>
          </div>
          <strong className="notice__title">{n.title}</strong>
          <p className="notice__body">{n.body}</p>
          <div className="button-row">
            <button
              type="button"
              className="button button--sm button--primary"
              onClick={() => {
                void core.dismissNotice(n.id);
                navigate({ name: "home" });
              }}
            >
              Open
            </button>
            <button type="button" className="button button--sm" onClick={() => void core.dismissNotice(n.id)}>
              Dismiss
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function Toasts() {
  const { state, dispatch } = useApp();
  return (
    <div className="toasts" aria-live="polite">
      {state.toasts.map((t) => (
        <div key={t.id} className={`toast toast--${t.tone}`} role="status">
          <span>{t.text}</span>
          <button type="button" className="icon-button icon-button--sm" aria-label="Dismiss" onClick={() => dispatch({ type: "toast-dismiss", id: t.id })}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

function AboutDialog() {
  const { dispatch, platform } = useApp();
  const [version, setVersion] = useState("");
  useEffect(() => {
    void platform.appInfo().then((info) => setVersion(`${info.version}${info.runtime === "browser" ? " · browser preview" : ` · ${info.os} (${info.arch})`}`));
  }, [platform]);
  return (
    <Modal title="About rlx" onClose={() => dispatch({ type: "about", open: false })}>
      <div className="about">
        <RlxMark className="about__mark" />
        <p className="about__name">rlx</p>
        <p className="muted" data-testid="about-version">
          Version {version}
        </p>
        <p className="muted" data-testid="about-protocols">
          Works with {protocolRangeLabel()}
        </p>
        <p>The rlx desktop app for developers: your rlx fleet, its board and runs, and dashboards your agents build.</p>
        <p>
          <a href={APP_HOMEPAGE_URL} target="_blank" rel="noreferrer">
            Homepage
          </a>
        </p>
      </div>
    </Modal>
  );
}
