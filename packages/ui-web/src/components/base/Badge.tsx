import React from 'react';
import { classNames } from '../../utils/classNames';
import type { ColorVariant, Size } from '../../types';

export interface BadgeProps {
  children: React.ReactNode;
  variant?: 'solid' | 'outline' | 'soft';
  color?: ColorVariant;
  size?: 'sm' | 'md';
  dot?: boolean;
  className?: string;
}

const colorStyles: Record<ColorVariant, string> = {
  primary: 'bg-[var(--color-primary)] text-white',
  secondary: 'bg-[var(--color-secondary)] text-white',
  success: 'bg-[var(--color-success)] text-white',
  danger: 'bg-[var(--color-danger)] text-white',
  warning: 'bg-[var(--color-warning)] text-white',
  info: 'bg-[var(--color-info)] text-white',
  neutral: 'bg-[var(--color-neutral)] text-white',
};

const outlineStyles: Record<ColorVariant, string> = {
  primary: 'border-[var(--color-primary)] text-[var(--color-primary)]',
  secondary: 'border-[var(--color-secondary)] text-[var(--color-secondary)]',
  success: 'border-[var(--color-success)] text-[var(--color-success)]',
  danger: 'border-[var(--color-danger)] text-[var(--color-danger)]',
  warning: 'border-[var(--color-warning)] text-[var(--color-warning)]',
  info: 'border-[var(--color-info)] text-[var(--color-info)]',
  neutral: 'border-[var(--color-neutral)] text-[var(--color-neutral)]',
};

const softStyles: Record<ColorVariant, string> = {
  primary: 'bg-[var(--color-primary)]/10 text-[var(--color-primary)]',
  secondary: 'bg-[var(--color-secondary)]/10 text-[var(--color-secondary)]',
  success: 'bg-[var(--color-success)]/10 text-[var(--color-success)]',
  danger: 'bg-[var(--color-danger)]/10 text-[var(--color-danger)]',
  warning: 'bg-[var(--color-warning)]/10 text-[var(--color-warning)]',
  info: 'bg-[var(--color-info)]/10 text-[var(--color-info)]',
  neutral: 'bg-[var(--color-neutral)]/10 text-[var(--color-neutral)]',
};

const dotColor: Record<ColorVariant, string> = {
  primary: 'bg-[var(--color-primary)]',
  secondary: 'bg-[var(--color-secondary)]',
  success: 'bg-[var(--color-success)]',
  danger: 'bg-[var(--color-danger)]',
  warning: 'bg-[var(--color-warning)]',
  info: 'bg-[var(--color-info)]',
  neutral: 'bg-[var(--color-neutral)]',
};

const sizeStyles: Record<NonNullable<BadgeProps['size']>, string> = {
  sm: 'px-2 py-0.5 text-xs',
  md: 'px-2.5 py-1 text-sm',
};

/**
 * Badge component
 */
export function Badge({
  children,
  variant = 'solid',
  color = 'neutral',
  size = 'sm',
  dot = false,
  className,
}: BadgeProps) {
  return (
    <span
      className={classNames(
        'inline-flex items-center gap-1 rounded-full font-medium',
        sizeStyles[size],
        variant === 'solid' && colorStyles[color],
        variant === 'outline' && ['border', outlineStyles[color]],
        variant === 'soft' && softStyles[color],
        className
      )}
    >
      {dot && (
        <span className={classNames('h-1.5 w-1.5 rounded-full', dotColor[color])} />
      )}
      {children}
    </span>
  );
}
