import { useNotificationStore } from '@/stores/notifications'

/**
 * Small non-blocking banner for "order ready for pickup" notifications (FAZA
 * 3 §56). Deliberately minimal — a toast, not a UI redesign — driven by
 * useOrderReadyNotifications' WS subscription.
 */
export function OrderReadyToast() {
  const toasts = useNotificationStore((s) => s.toasts)
  const removeToast = useNotificationStore((s) => s.removeToast)

  if (toasts.length === 0) return null

  return (
    <div className="order-ready-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="order-ready-toast"
          onClick={() => removeToast(toast.id)}
        >
          {toast.message}
        </div>
      ))}
    </div>
  )
}
