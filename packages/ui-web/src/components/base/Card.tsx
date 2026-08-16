import React from 'react';
import { classNames } from '../../utils/classNames';

export interface CardProps {
  title?: string;
  subtitle?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  headerAction?: React.ReactNode;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  hoverable?: boolean;
  interactive?: boolean;
  onClick?: () => void;
  className?: string;
}

const paddingStyles: Record<NonNullable<CardProps['padding']>, string> = {
  none: '',
  sm: 'p-3',
  md: 'p-5',
  lg: 'p-7',
};

/**
 * Card component
 */
export function Card({
  title,
  subtitle,
  children,
  footer,
  headerAction,
  padding = 'md',
  hoverable = false,
  interactive = false,
  onClick,
  className,
}: CardProps) {
  const Component = interactive ? 'button' : 'div';

  return (
    <Component
      {...(interactive ? { type: 'button', onClick } : {})}
      className={classNames(
        'rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]',
        hoverable &&
          'transition-shadow hover:shadow-lg hover:shadow-[var(--shadow-md)]',
        interactive && 'w-full text-left focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]',
        className
      )}
    >
      {(title || headerAction) && (
        <div className="flex items-center justify-between border-b border-[var(--color-border)] px-5 py-4">
          <div>
            {title && (
              <h3 className="text-base font-semibold text-[var(--color-text)]">
                {title}
              </h3>
            )}
            {subtitle && (
              <p className="mt-0.5 text-sm text-[var(--color-text-secondary)]">
                {subtitle}
              </p>
            )}
          </div>
          {headerAction && <div>{headerAction}</div>}
        </div>
      )}
      <div className={paddingStyles[padding]}>{children}</div>
      {footer && (
        <div className="border-t border-[var(--color-border)] px-5 py-4">
          {footer}
        </div>
      )}
    </Component>
  );
}
