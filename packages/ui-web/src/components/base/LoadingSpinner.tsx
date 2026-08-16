import React from 'react';
import { classNames } from '../../utils/classNames';
import type { Size } from '../../types';

export interface LoadingSpinnerProps {
  size?: Size;
  color?: string;
  label?: string;
  className?: string;
}

const sizeStyles: Record<Size, string> = {
  xs: 'h-4 w-4 border-2',
  sm: 'h-6 w-6 border-2',
  md: 'h-8 w-8 border-[3px]',
  lg: 'h-12 w-12 border-4',
  xl: 'h-16 w-16 border-4',
};

/**
 * LoadingSpinner component
 */
export function LoadingSpinner({
  size = 'md',
  color,
  label,
  className,
}: LoadingSpinnerProps) {
  return (
    <div
      className={classNames('inline-flex flex-col items-center justify-center gap-2', className)}
      role="status"
      aria-live="polite"
    >
      <div
        className={classNames(
          'animate-spin rounded-full border-solid border-[var(--color-border)] border-t-[var(--color-primary)]',
          sizeStyles[size]
        )}
        style={color ? { borderTopColor: color } : undefined}
      />
      {label && (
        <span className="text-sm text-[var(--color-text-secondary)]">
          {label}
        </span>
      )}
    </div>
  );
}

/**
 * Full page loading overlay
 */
export function PageLoader({
  label = 'Loading...',
}: {
  label?: string;
}) {
  return (
    <div className="flex h-full min-h-screen w-full items-center justify-center">
      <LoadingSpinner size="lg" label={label} />
    </div>
  );
}
