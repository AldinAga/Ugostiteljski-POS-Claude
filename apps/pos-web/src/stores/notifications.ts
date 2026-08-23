import { create } from 'zustand';

export interface Toast {
  id: string;
  message: string;
}

interface NotificationState {
  toasts: Toast[];
  addToast: (message: string) => void;
  removeToast: (id: string) => void;
}

/** How long a toast stays visible before it auto-dismisses. */
const AUTO_DISMISS_MS = 8000;

/**
 * Minimal toast store for non-blocking notifications (currently just the KDS
 * "order ready for pickup" ping — see useOrderReadyNotifications.ts). Not a
 * general-purpose notification center; scoped to this one use case.
 */
export const useNotificationStore = create<NotificationState>((set, get) => ({
  toasts: [],

  addToast: (message: string) => {
    const id =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    set({ toasts: [...get().toasts, { id, message }] });
    setTimeout(() => get().removeToast(id), AUTO_DISMISS_MS);
  },

  removeToast: (id: string) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
}));
