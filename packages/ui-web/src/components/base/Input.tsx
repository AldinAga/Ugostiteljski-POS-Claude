import React from 'react';
import { classNames } from '../../utils/classNames';
import type { InputVariant } from '../../types';

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  variant?: InputVariant;
  label?: string;
  error?: string;
  helperText?: string;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

const variantStyles: Record<InputVariant, string> = {
  default:
    'border-[var(--color-border)] focus:border-[var(--color-primary)] focus:ring-[var(--color-primary)]',
  error:
    'border-[var(--color-danger)] focus:border-[var(--color-danger)] focus:ring-[var(--color-danger)]',
  success:
    'border-[var(--color-success)] focus:border-[var(--color-success)] focus:ring-[var(--color-success)]',
};

/**
 * Input component
 */
export function Input({
  variant = 'default',
  label,
  error,
  helperText,
  leftIcon,
  rightIcon,
  className,
  id,
  ...props
}: InputProps) {
  const inputId = id || label?.toLowerCase().replace(/\s+/g, '-');

  return (
    <div className={classNames('w-full', className)}>
      {label && (
        <label
          htmlFor={inputId}
          className="mb-1 block text-sm font-medium text-[var(--color-text)]"
        >
          {label}
        </label>
      )}
      <div className="relative">
        {leftIcon && (
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-secondary)]">
            {leftIcon}
          </span>
        )}
        <input
          id={inputId}
          className={classNames(
            'w-full rounded-md border px-3 py-2 text-sm text-[var(--color-text)]',
            'placeholder:text-[var(--color-text-secondary)]',
            'focus:outline-none focus:ring-2',
            'transition-colors',
            leftIcon && 'pl-10',
            rightIcon && 'pr-10',
            error ? variantStyles.error : variantStyles[variant],
            'min-h-[44px]'
          )}
          {...props}
        />
        {rightIcon && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--color-text-secondary)]">
            {rightIcon}
          </span>
        )}
      </div>
      {error ? (
        <p className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>
      ) : helperText ? (
        <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
          {helperText}
        </p>
      ) : null}
    </div>
  );
}
