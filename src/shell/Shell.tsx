import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { APP_HOMEPAGE_URL } from "../brand/homepage.ts";
import { protocolRangeLabel } from "../core/sessions.ts";
import { RlxMark } from "../brand/RlxMark.tsx";
import { useNarrow } from "../fleet/model.ts";
import { FleetSidebar } from "../fleet/Sidebar.tsx";
import { useApp } from "../state/context.ts";
import { screenTitle } from "../state/model.ts";
import { Icon } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";
import { useModalOpen } from "../ui/overlays.ts";
import { SessionControls } from "../sessions/NewSession.tsx";
import { useChrome } from "./useChrome.ts";
import { WindowButtons } from "./WindowChrome.tsx";

const MIN_SIDEBAR = 200;
const MAX_SIDEBAR = 420;

/**
 * The window is a 2-way split (owner amendment 4): the left pane, the fleet sidebar (projects
 * and their agents, as rlx's TUI lists them, with the Dashboard and Settings at its foot), and
 * the centre (the selected item's screen, with its slim navigation line on top). Exactly one
 * vertical divider, between the two. Below 720 px the window shows one side at a time, as the
 * TUI does below 70 columns: the sidebar folds away and the Fleet screen is the tree.
 * `fill`: the centre is a column whose last child (a terminal) takes the height left.
 */
export function Shell({ children, fill = false }: { children: ReactNode; fill?: boolean }) {
  const { state, screen, dispatch } = useApp();
  const [sidebar, setSidebar] = useState(272);
  const narrow = useNarrow();
  const main = useRef<HTMLElement>(null);
  // Each screen opens at its top: the centre is one scroller for every screen, so a screen opened
  // from far down the narrow tree would otherwise keep the tree's scroll, its heading off-screen.
  const shown = JSON.stringify(screen);
  const scrolledFor = useRef(shown);
  useLayoutEffect(() => {
    if (scrolledFor.current === shown) return;
    scrolledFor.current = shown;
    if (main.current) main.current.scrollTop = 0;
  }, [shown]);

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
        {narrow ? null : (
          <>
            <div className="sidebar-column" style={{ width: sidebar }} data-pane="left">
              <nav className="sidebar" aria-label="Navigation">
                <FleetSidebar />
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
          </>
        )}
        <main ref={main} className={`main${fill ? " main--fill" : ""}`} id="main" aria-label={screenTitle(screen)} data-pane="centre">
          {fill ? null : <Notices inline />}
          {children}
        </main>
      </div>
      {fill ? <Notices /> : null}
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

/**
 * Mock system notifications, as a loud widget or a timer fires them. On a page that scrolls they
 * take room at its top (and stay in view as it scrolls), so one that stays until dismissed (an
 * alarm) never covers the page's own buttons; over a terminal, which fills its pane, they float.
 * Newest first: past half the page's height they scroll, and the latest is the one in view.
 */
function Notices({ inline = false }: { inline?: boolean }) {
  const { state, core, navigate } = useApp();
  // Open goes to the dashboard that shows the widget (the first one, if none does any more).
  const open = (widgetId?: string) => {
    const shown = widgetId && state.dashboards ? state.dashboards.dashboards.find((d) => d.placements.some((p) => p.widget_id === widgetId)) : undefined;
    navigate(shown ? { name: "home", dashboardId: shown.id } : { name: "home" });
  };
  if (!state.notices.length) return null;
  return (
    <div className={inline ? "notices notices--inline" : "notices"} aria-live="assertive">
      {[...state.notices].reverse().map((n) => (
        <div key={n.id} className="notice" role="alert" aria-label={`Notification: ${n.title}`}>
          <div className="notice__app">
            <RlxMark className="notice__mark" /> rlx <span className="muted">· now</span>
          </div>
          <strong className="notice__title">{n.title}</strong>
          <p className="notice__body">{n.body}</p>
          <div className="button-row">
            <button
              type="button"
              className="button button--sm button--primary"
              onClick={() => {
                void core.dismissNotice(n.id);
                open(n.widgetId);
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

/** The About box's version when the app couldn't say it. */
export const VERSION_UNKNOWN = "unknown (the app couldn't say)";

function AboutDialog() {
  const { dispatch, platform } = useApp();
  const [version, setVersion] = useState("");
  useEffect(() => {
    // An app info that fails says so, never an unhandled rejection.
    void platform.appInfo().then(
      (info) => setVersion(`${info.version}${info.runtime === "browser" ? " · browser preview" : ` · ${info.os} (${info.arch})`}`),
      () => setVersion(VERSION_UNKNOWN),
    );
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
