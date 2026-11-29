import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { openModal, openOverlay } from "./overlays.ts";

export interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  tone?: "default" | "warning" | "danger";
  /** A press on the scrim closes it (default). Off for a step in progress, so a stray click can't cancel it. */
  dismissOnBackdrop?: boolean;
}

/**
 * A dialog that traps focus, closes on Escape and restores focus to what opened it. It renders
 * into <body>, under the window's title bar: the bar stays above the scrim, so the window's own
 * buttons and drag region work while a dialog is open (its app controls go inert meanwhile).
 */
export function Modal({ title, onClose, children, footer, tone = "default", dismissOnBackdrop = true }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  // The latest onClose, without re-running the focus setup: a parent that re-renders (a
  // progress tick) must not move focus.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const offOverlay = openOverlay();
    const offModal = openModal();
    return () => {
      offModal();
      offOverlay();
    };
  }, []);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const node = ref.current;
    const focusable = () =>
      node ? [...node.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")] : [];
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
      }
      if (event.key === "Tab") {
        const items = focusable();
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, []);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => dismissOnBackdrop && e.target === e.currentTarget && close.current()}>
      <div className={`modal modal--${tone}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <header className="modal__header">
          <h2>{title}</h2>
          <button type="button" className="icon-button" onClick={() => close.current()} aria-label="Close">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal__body">{children}</div>
        {footer ? <footer className="modal__footer">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
