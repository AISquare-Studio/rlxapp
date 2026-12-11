import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Icon, type IconName } from "./Icon.tsx";
import { openOverlay } from "./overlays.ts";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** One of a choice (a tile's size): shown with a check when chosen. */
  checked?: boolean;
}

/**
 * The ⋯ menu: a card's secondary actions, so each card shows one primary action (calm rule).
 * Opens on click, Enter or Space; arrow keys move, Home and End jump to the first and last item;
 * Escape or a click outside closes it. Choosing an item returns focus to the ⋯ button, so the
 * keyboard never falls back to the page. `open` and `onOpenChange` let a host open it too (a
 * right-click on the row it belongs to).
 */
export function MoreMenu({
  label,
  items,
  open: controlled,
  onOpenChange,
  className,
  icon = "more",
  text,
}: {
  label: string;
  items: MenuItem[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  /** The button's icon: ⋯ by default. */
  icon?: IconName;
  /** A text button instead of the icon ("Add to…"): the card's one action, as a menu. */
  text?: string;
}) {
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setOwn(next);
    onOpenChange?.(next);
  };
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The outside-click listener closes through the latest setter, whoever controls the menu.
  const setOpenRef = useRef(setOpen);
  useEffect(() => {
    setOpenRef.current = setOpen;
  });

  useEffect(() => {
    if (!open) return undefined;
    const close = openOverlay();
    const node = root.current;
    node?.querySelector<HTMLButtonElement>("[role^='menuitem']:not(:disabled)")?.focus();
    const onPointer = (event: PointerEvent) => {
      if (node && !node.contains(event.target as Node)) setOpenRef.current(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      close();
    };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    const entries = [...(root.current?.querySelectorAll<HTMLButtonElement>("[role^='menuitem']:not(:disabled)") ?? [])];
    const at = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = (at + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
      entries[next]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      entries[event.key === "Home" ? 0 : entries.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className={`more-menu${className ? ` ${className}` : ""}`} ref={root} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className={text ? "button button--sm more-menu__button" : "icon-button icon-button--sm more-menu__button"}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {text ?? <Icon name={icon} size={16} />}
      </button>
      {open ? (
        <div className="more-menu__list" role="menu" id={id} aria-label={label}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role={item.checked === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={item.checked}
              className="more-menu__item"
              disabled={item.disabled}
              onClick={() => {
                // Focus goes back to the ⋯ button before the list closes (a dialog the item
                // opens takes it from there, and gives it back when it closes).
                button.current?.focus();
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.checked === undefined ? null : (
                <span className="more-menu__check" aria-hidden="true">
                  {item.checked ? <Icon name="check" size={14} /> : null}
                </span>
              )}
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
