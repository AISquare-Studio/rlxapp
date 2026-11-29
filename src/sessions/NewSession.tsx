/**
 * The title bar's session controls (owner brief §2-3): where this window is (Local, or an SSH
 * host), and "+ New session" as a split button. Its main part opens Local, the default; its
 * menu offers Local, and SSH… under Advanced.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useApp } from "../state/context.ts";
import { Icon } from "../ui/Icon.tsx";
import { openOverlay } from "../ui/overlays.ts";
import { SshDialog } from "./SshDialog.tsx";
import { useSessions } from "./useSessions.ts";

export function SessionControls({ inert = false }: { inert?: boolean }) {
  const found = useSessions();
  const { toast } = useApp();
  const [sshOpen, setSshOpen] = useState(false);
  if (!found) return null;
  const { sessions, snapshot } = found;
  const { current, connect } = snapshot;
  const openLocal = () => {
    if (current.target.kind === "local") toast("This window already shows your local rlx.");
    else void sessions.openLocal();
  };
  return (
    <div className="session-controls">
      <span className="titlebar__session" data-testid="session-label" data-tauri-drag-region>
        <Icon name={current.target.kind === "local" ? "laptop" : "server"} size={14} />
        <span data-tauri-drag-region>{current.label}</span>
      </span>
      <div className="session-controls__actions" inert={inert}>
        <SplitButton onLocal={openLocal} onSsh={() => setSshOpen(true)} />
      </div>
      {sshOpen || connect.step !== "idle" ? <SshDialog onClose={() => setSshOpen(false)} /> : null}
    </div>
  );
}

function SplitButton({ onLocal, onSsh }: { onLocal: () => void; onSsh: () => void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = openOverlay();
    const node = root.current;
    node?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
    const onPointer = (event: PointerEvent) => {
      if (node && !node.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      close();
    };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    const items = [...(root.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      toggle.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items[event.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  const choose = (action: () => void) => {
    toggle.current?.focus();
    setOpen(false);
    action();
  };

  return (
    <div className="split-button" role="group" aria-label="New session" ref={root} onKeyDown={onKeyDown}>
      {/* Named for assistive tech even when a narrow window shows only the + (App.css). */}
      <button type="button" className="split-button__main" aria-label="New session" onClick={onLocal}>
        <Icon name="plus" size={14} /> <span className="split-button__label">New session</span>
      </button>
      <button
        ref={toggle}
        type="button"
        className="split-button__toggle"
        aria-label="More kinds of session"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="chevron-down" size={14} />
      </button>
      {open ? (
        <div className="more-menu__list split-button__menu" role="menu" id={id} aria-label="New session">
          <button type="button" role="menuitem" className="more-menu__item" onClick={() => choose(onLocal)}>
            Local <span className="muted">default</span>
          </button>
          <div role="group" aria-label="Advanced" className="menu-group">
            <div className="menu-group__label" aria-hidden="true">
              Advanced
            </div>
            <button type="button" role="menuitem" className="more-menu__item" onClick={() => choose(onSsh)}>
              SSH…
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
