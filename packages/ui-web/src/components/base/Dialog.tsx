import React, { useEffect } from 'react';
import { classNames } from '../../utils/classNames';
import type { ColorVariant } from '../../types';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children?: React.ReactNode;
  actions?: React.ReactNode;
  closeOnOverlayClick?: boolean;
  showCloseButton?: boolean;
  tone?: ColorVariant;
  className?: string;
}

const toneStyles: Record<ColorVariant, string> = {
  primary: 'border-[var(--color-primary)]',
  secondary: 'border-[var(--color-secondary)]',
  success: 'border-[var(--color-success)]',
  danger: 'border-[var(--color-danger)]',
  warning: 'border-[var(--color-warning)]',
  info: 'border-[var(--color-info)]',
  neutral: 'border-[var(--color-border)]',
};

const toneIcon: Record<ColorVariant, React.ReactNode> = {
  primary: (
    <svg
      className="h-6 w-6 text-[var(--color-primary)]"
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
      className="h-6 w-6 text-[var(--color-secondary)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
  success: (
    <svg
      className="h-6 w-6 text-[var(--color-success)]"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
      />
    </svg>
  ),
  danger: (
    <svg
      className="h-6 w-6 text-[var(--color-danger)]"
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
  warning: (
    <svg
      className="h-6 w-6 text-[var(--color-warning)]"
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
      className="h-6 w-6 text-[var(--color-info)]"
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
      className="h-6 w-6 text-[var(--color-text-secondary)]"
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

/**
 * Dialog component - a blocking dialog with title, description and actions
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  actions,
  closeOnOverlayClick = true,
  showCloseButton = false,
  tone = 'neutral',
  className,
}: DialogProps) {
  // Close on ESC
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  // Lock body scroll
  useEffect(() => {
    if (open) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="absolute inset-0 bg-black/50"
        onClick={closeOnOverlayClick ? onClose : undefined}
      />

      <div
        className={classNames(
          'relative z-10 w-full max-w-md overflow-hidden rounded-lg border-t-4 bg-[var(--color-surface)] shadow-lg',
          toneStyles[tone],
          className
        )}
      >
        <div className="px-6 py-5">
          <div className="flex items-start gap-4">
            <div className="flex-shrink-0">{toneIcon[tone]}</div>
            <div className="flex-1">
              {title && <h3 className="text-lg font-semibold text-[var(--color-text)]">{title}</h3>}
              {description && (
                <p className="mt-1 text-sm text-[var(--color-text-secondary)]">{description}</p>
              )}
              {children && <div className="mt-4">{children}</div>}
            </div>
            {showCloseButton && (
              <button
                type="button"
                onClick={onClose}
                className="rounded-md p-1 text-[var(--color-text-secondary)] hover:bg-[var(--color-border-light)]"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
            )}
          </div>
        </div>

        {actions && (
          <div className="flex justify-end gap-3 border-t border-[var(--color-border)] bg-[var(--color-background)] px-6 py-4">
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
