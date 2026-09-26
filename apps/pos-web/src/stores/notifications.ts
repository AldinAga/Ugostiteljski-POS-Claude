import { create } from 'zustand';

export interface ToastAction {
  label: string;
  run: () => Promise<unknown> | void;
}

export interface Toast {
  id: string;
  message: string;
  /** Lets a later event (e.g. a guest request taken on another till) retract this toast. */
  key?: string;
  action?: ToastAction;
}

interface NotificationState {
  toasts: Toast[];
  addToast: (message: string, options?: { key?: string; action?: ToastAction }) => void;
  removeToast: (id: string) => void;
  removeToastsByKey: (key: string) => void;
}

/** How long a toast stays visible before it auto-dismisses. */
const AUTO_DISMISS_MS = 8000;

/**
 * Minimal toast store for non-blocking notifications: the KDS "order ready for
 * pickup" ping (useOrderReadyNotifications.ts) and guest requests
 * (stores/guestRequests.ts), which also carry a „Preuzeto“ action.
 */
export const useNotificationStore = create<NotificationState>((set, get) => ({
  toasts: [],

  addToast: (message, options) => {
    const id =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    set({ toasts: [...get().toasts, { id, message, key: options?.key, action: options?.action }] });
    setTimeout(() => get().removeToast(id), AUTO_DISMISS_MS);
  },

  removeToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  removeToastsByKey: (key) => set({ toasts: get().toasts.filter((t) => t.key !== key) }),
}));
