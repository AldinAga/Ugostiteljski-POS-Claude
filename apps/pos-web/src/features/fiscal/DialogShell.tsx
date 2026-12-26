import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled])';

interface DialogShellProps {
  label: string;
  /** Called on Escape; omit it while a request is in flight so Escape cannot hide a pending action. */
  onEscape?: () => void;
  children: ReactNode;
}

/**
 * Modal chrome shared by the fiscal dialogs: focus moves in on open, Tab stays inside, Escape
 * closes (unless busy) and focus returns to the control that opened it. The till is touch-first,
 * but a keyboard or a barcode-scanner wedge must not end up behind the overlay.
 */
export function DialogShell({ label, onEscape, children }: DialogShellProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? ref.current)?.focus();
    return () => {
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  // The control that was focused can vanish or turn disabled while a request runs (the submit
  // button does). Focus then falls to <body>, outside the dialog, and Escape and Tab never reach
  // the handler below -- so after every render, pull focus back to the dialog itself.
  useEffect(() => {
    const active = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
    if (!ref.current) return;
    if (!active || active === document.body || active.disabled === true) ref.current.focus();
  });

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && onEscape) {
      event.stopPropagation();
      onEscape();
      return;
    }
    if (event.key !== 'Tab' || !ref.current) return;
    const items = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !ref.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !ref.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      ref={ref}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
  );
}
