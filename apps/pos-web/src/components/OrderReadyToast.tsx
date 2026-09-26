import { useState } from 'react';
import { useNotificationStore, type Toast } from '@/stores/notifications';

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
