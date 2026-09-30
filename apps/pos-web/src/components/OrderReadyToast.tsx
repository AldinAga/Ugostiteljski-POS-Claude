import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNotificationStore, visibleToasts, type Toast } from '@/stores/notifications';

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div
      className={`order-ready-toast${toast.action ? ' order-ready-toast--action' : ''}`}
      onClick={onDismiss}
    >
      <span className="order-ready-toast-message">
        {toast.message}
        {failed && (
          <span className="order-ready-toast-error" role="alert">
            Nije uspelo — pokušajte ponovo
          </span>
        )}
      </span>
      {toast.action && (
        <button
          type="button"
          className="order-ready-toast-action"
          disabled={busy}
          onClick={async (event) => {
            // The toast body dismisses on tap; the action must not also dismiss before it runs.
            event.stopPropagation();
            setBusy(true);
            setFailed(false);
            try {
              // An offline or 5xx acknowledge must be visible, not a silent no-op.
              const result = await toast.action!.run();
              if (result === 'failed') setFailed(true);
            } catch {
              setFailed(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          {toast.action.label}
        </button>
      )}
    </div>
  );
}

/**
 * Non-blocking banners: "order ready for pickup" (FAZA 3 §56) and guest requests,
 * which carry a „Preuzeto“ action that acknowledges straight from the toast.
 */
export function OrderReadyToast() {
  const allToasts = useNotificationStore((s) => s.toasts);
  const suppressed = useNotificationStore((s) => s.suppressedPrefixes);
  const removeToast = useNotificationStore((s) => s.removeToast);
  const toasts = visibleToasts(allToasts, suppressed);
  const [top, setTop] = useState<number | null>(null);
  const [lane, setLane] = useState<Element | null>(null);

  // Toasts sit just below the page header, never over its controls (counter, theme,
  // logout, „Nazad“). The header wraps to two rows on narrow screens, so its real bottom
  // edge is measured whenever toasts are shown and whenever the header resizes.
  //
  // This component lives outside the router, so a toast outlives navigation: every page
  // renders its OWN `.pos-header`. Holding on to the first one measured a detached node
  // after e.g. order screen → Naplata, which put the stack at the top of the viewport over
  // the new header. A MutationObserver re-finds the header whenever the page swaps it.
  //
  // A page whose controls fill the area under the header (Naplata: the tender switch and
  // the fiscal banner sit exactly where the overlay would land) renders a `.toast-lane`;
  // the stack is then portalled into it and takes part in layout, pushing content down
  // instead of covering it.
  useLayoutEffect(() => {
    if (toasts.length === 0) return;
    let header: Element | null = null;
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure());

    function measure() {
      setTop(header ? Math.max(0, header.getBoundingClientRect().bottom) : null);
    }

    function track() {
      // Same element → React bails out, so the portal's own DOM writes cannot loop.
      setLane(document.querySelector('.toast-lane'));
      const current = document.querySelector('.pos-header');
      if (current === header && current?.isConnected) return;
      if (header) resize?.unobserve(header);
      header = current;
      if (header) resize?.observe(header);
      measure();
    }

    track();
    const swaps = typeof MutationObserver === 'undefined' ? null : new MutationObserver(track);
    swaps?.observe(document.body, { childList: true, subtree: true });
    return () => {
      swaps?.disconnect();
      resize?.disconnect();
    };
  }, [toasts.length]);

  if (toasts.length === 0) return null;

  const inline = lane !== null && lane.isConnected;
  const stack = (
    <div
      className={`order-ready-toasts${inline ? ' order-ready-toasts--inline' : ''}`}
      role="status"
      aria-live="polite"
      style={inline || top === null ? undefined : { top: `calc(${top}px + var(--spacing-sm))` }}
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={() => removeToast(toast.id)} />
      ))}
    </div>
  );
  return inline ? createPortal(stack, lane) : stack;
}
