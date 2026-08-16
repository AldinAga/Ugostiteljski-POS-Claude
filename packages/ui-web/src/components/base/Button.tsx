import React from 'react';
import { classNames } from '../../utils/classNames';
import type { ButtonVariant, ButtonSize } from '../../types';

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  fullWidth?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  touchTarget?: boolean;
}

const variantStyles: Record<ButtonVariant, string> = {
  solid: 'bg-[var(--color-primary)] text-white hover:bg-[var(--color-primary-dark)]',
  outline:
    'border border-[var(--color-primary)] text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white',
  ghost:
    'text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white',
  link: 'text-[var(--color-primary)] underline hover:text-[var(--color-primary-dark)]',
};

const sizeStyles: Record<ButtonSize, string> = {
  sm: 'px-2.5 py-1.5 text-xs',
  md: 'px-4 py-2 text-sm',
  lg: 'px-5 py-2.5 text-base',
  xl: 'px-6 py-3 text-lg',
};

/**
 * Button component
 */
export function Button({
  variant = 'solid',
  size = 'md',
  loading = false,
  fullWidth = false,
  leftIcon,
  rightIcon,
  touchTarget = true,
  className,
  children,
  disabled,
  type = 'button',
  ...props
}: ButtonProps) {
  const isDisabled = disabled || loading;

  return (
    <button
      type={type}
      disabled={isDisabled}
      className={classNames(
        'inline-flex items-center justify-center font-medium transition-colors',
        'focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)] focus:ring-offset-2',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        variantStyles[variant],
        sizeStyles[size],
        touchTarget && 'min-h-[44px]',
        fullWidth && 'w-full',
        className
      )}
      {...props}
    >
      {loading && (
        <span className="mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
      )}
      {!loading && leftIcon && <span className="mr-2">{leftIcon}</span>}
      {children}
      {!loading && rightIcon && <span className="ml-2">{rightIcon}</span>}
    </button>
  );
}
