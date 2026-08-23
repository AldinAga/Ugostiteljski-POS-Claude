import React, { createContext, useContext, useState, useCallback } from 'react';
import { classNames } from '../../utils/classNames';
import type { ColorVariant } from '../../types';

export type ToastVariant = ColorVariant;

export interface ToastData {
  id: string;
  message: string;
  variant: ToastVariant;
  title?: string;
  duration?: number;
}

export interface ToastOptions {
  title?: string;
  variant?: ToastVariant;
  duration?: number;
}

interface ToastContextValue {
  toast: (message: string, options?: ToastOptions) => void;
  success: (message: string, options?: ToastOptions) => void;
  error: (message: string, options?: ToastOptions) => void;
  warning: (message: string, options?: ToastOptions) => void;
  info: (message: string, options?: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

const variantStyles: Record<ToastVariant, string> = {
  success: 'border-l-[var(--color-success)]',
  danger: 'border-l-[var(--color-danger)]',
  warning: 'border-l-[var(--color-warning)]',
  info: 'border-l-[var(--color-info)]',
  primary: 'border-l-[var(--color-primary)]',
  secondary: 'border-l-[var(--color-secondary)]',
  neutral: 'border-l-[var(--color-neutral)]',
};

const variantIcon: Record<ToastVariant, React.ReactNode> = {
  success: (
    <svg
      className="h-5 w-5 text-[var(--color-success)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
    </svg>
  ),
  danger: (
    <svg
      className="h-5 w-5 text-[var(--color-danger)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
    </svg>
  ),
  warning: (
    <svg
      className="h-5 w-5 text-[var(--color-warning)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
      />
    </svg>
  ),
  info: (
    <svg
      className="h-5 w-5 text-[var(--color-info)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
  primary: (
    <svg
      className="h-5 w-5 text-[var(--color-primary)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
  secondary: (
    <svg
      className="h-5 w-5 text-[var(--color-text-secondary)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
  neutral: (
    <svg
      className="h-5 w-5 text-[var(--color-text-secondary)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
};

export interface ToastProviderProps {
  children: React.ReactNode;
  position?:
    'top-right' | 'top-left' | 'bottom-right' | 'bottom-left' | 'top-center' | 'bottom-center';
  maxToasts?: number;
}

/**
 * Toast notification provider
 */
export function ToastProvider({
  children,
  position = 'top-right',
  maxToasts = 4,
}: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastData[]>([]);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (message: string, options: ToastOptions = {}) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      const { title, variant = 'info', duration = 4000 } = options;

      setToasts((prev) => {
        const next = [...prev, { id, message, title, variant, duration }];
        return next.slice(-maxToasts);
      });

      if (duration > 0) {
        setTimeout(() => removeToast(id), duration);
      }
    },
    [maxToasts, removeToast]
  );

  const value: ToastContextValue = {
    toast: (message, options) =>
      pushToast(message, { ...options, variant: options?.variant || 'info' }),
    success: (message, options) => pushToast(message, { ...options, variant: 'success' }),
    error: (message, options) => pushToast(message, { ...options, variant: 'danger' }),
    warning: (message, options) => pushToast(message, { ...options, variant: 'warning' }),
    info: (message, options) => pushToast(message, { ...options, variant: 'info' }),
  };

  const positionStyles: Record<string, string> = {
    'top-right': 'top-4 right-4 items-end',
    'top-left': 'top-4 left-4 items-start',
    'bottom-right': 'bottom-4 right-4 items-end',
    'bottom-left': 'bottom-4 left-4 items-start',
    'top-center': 'top-4 left-1/2 -translate-x-1/2 items-center',
    'bottom-center': 'bottom-4 left-1/2 -translate-x-1/2 items-center',
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        className={classNames(
          'pointer-events-none fixed z-[100] flex flex-col gap-2',
          positionStyles[position]
        )}
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={classNames(
              'pointer-events-auto flex w-80 items-start gap-3 rounded-md border border-[var(--color-border)]',
              'border-l-4 bg-[var(--color-surface)] p-4 shadow-lg',
              'animate-[slideIn_0.3s_ease-out]',
              variantStyles[toast.variant]
            )}
            role="alert"
          >
            <div className="flex-shrink-0">{variantIcon[toast.variant]}</div>
            <div className="flex-1">
              {toast.title && (
                <p className="text-sm font-semibold text-[var(--color-text)]">{toast.title}</p>
              )}
              <p className="text-sm text-[var(--color-text)]">{toast.message}</p>
            </div>
            <button
              type="button"
              onClick={() => removeToast(toast.id)}
              className="text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
              aria-label="Dismiss"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/**
 * Hook to use toast notifications
 */
export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}
