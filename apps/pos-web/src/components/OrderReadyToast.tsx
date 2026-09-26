import { useState } from 'react';
import { useNotificationStore, type Toast } from '@/stores/notifications';

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div
      className={`order-ready-toast${toast.action ? ' order-ready-toast--action' : ''}`}
      onClick={onDismiss}
    >
      <span className="order-ready-toast-message">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          className="order-ready-toast-action"
          disabled={busy}
          onClick={async (event) => {
            // The toast body dismisses on tap; the action must not also dismiss before it runs.
            event.stopPropagation();
            setBusy(true);
            try {
              await toast.action!.run();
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
  const toasts = useNotificationStore((s) => s.toasts);
  const removeToast = useNotificationStore((s) => s.removeToast);

  if (toasts.length === 0) return null;

  return (
    <div className="order-ready-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={() => removeToast(toast.id)} />
      ))}
    </div>
  );
}
