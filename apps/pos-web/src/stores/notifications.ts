import { create } from 'zustand';

export interface ToastAction {
  label: string;
  /** Resolving to 'failed' (or throwing) makes the toast show an inline retry hint. */
  run: () => Promise<unknown> | void;
}

export interface ToastOptions {
  key?: string;
  action?: ToastAction;
  /** Stays until removed (action taken, retracted by key, or tapped away); no auto-dismiss. */
  persistent?: boolean;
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
  addToast: (message: string, options?: ToastOptions) => void;
  removeToast: (id: string) => void;
  removeToastsByKey: (key: string) => void;
  /** Key prefixes whose toasts are kept but not shown (e.g. while a panel covers the same requests). */
  suppressedPrefixes: string[];
  /** Hides toasts whose key starts with `prefix`; returns the undo, for use as an effect cleanup. */
  suppressKeyPrefix: (prefix: string) => () => void;
}

export function visibleToasts(toasts: Toast[], suppressedPrefixes: string[]): Toast[] {
  if (suppressedPrefixes.length === 0) return toasts;
  return toasts.filter((t) => !t.key || !suppressedPrefixes.some((p) => t.key!.startsWith(p)));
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
    if (!options?.persistent) setTimeout(() => get().removeToast(id), AUTO_DISMISS_MS);
  },

  removeToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  removeToastsByKey: (key) => set({ toasts: get().toasts.filter((t) => t.key !== key) }),

  suppressedPrefixes: [],

  suppressKeyPrefix: (prefix) => {
    set({ suppressedPrefixes: [...get().suppressedPrefixes, prefix] });
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      // Remove one occurrence only, so two overlapping suppressors do not cancel each other.
      const list = [...get().suppressedPrefixes];
      const at = list.indexOf(prefix);
      if (at !== -1) list.splice(at, 1);
      set({ suppressedPrefixes: list });
    };
  },
}));
