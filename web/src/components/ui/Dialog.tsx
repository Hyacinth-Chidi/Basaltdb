import { X } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from './cx';

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  /** Buttons for the footer strip. */
  footer?: ReactNode;
  /** `false` keeps Esc and a backdrop click from closing it (e.g. while a request is running). */
  dismissable?: boolean;
  /** Tailwind width class; default `max-w-[460px]`. */
  widthClass?: string;
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** A modal. Focus moves inside on open, Tab stays inside, and focus returns to the opener on close. */
export function Dialog({ open, onClose, title, children, footer, dismissable = true, widthClass = 'max-w-[460px]' }: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    if (panel) (panel.querySelector<HTMLElement>('[data-autofocus]') ?? panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel).focus();
    return () => opener?.focus();
  }, [open]);

  if (!open) return null;

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape' && dismissable) {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !panelRef.current) return;
    const items = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-40 grid place-items-center bg-black/60 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && dismissable) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={cx(
          'w-full overflow-hidden rounded-modal border border-modal-border bg-modal shadow-2xl outline-hidden',
          widthClass,
        )}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-[18px]">
          <h2 id={titleId} className="text-xl font-semibold text-strong">
            {title}
          </h2>
          {dismissable && (
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="-mr-1 grid size-7 cursor-pointer place-items-center rounded-control text-muted hover:bg-white/[0.04] hover:text-strong focus-visible:outline-2 focus-visible:outline-accent"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="px-5 py-3 text-base text-text">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-modal-border bg-modal-foot px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
