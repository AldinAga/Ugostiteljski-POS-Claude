import { ButtonHTMLAttributes, ReactNode } from 'react';
import { clsx } from 'clsx';

interface TouchButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  variant?: 'primary' | 'secondary' | 'danger' | 'success';
  size?: 'sm' | 'md' | 'lg' | 'xl';
  fullWidth?: boolean;
}

export function TouchButton({
  children,
  variant = 'primary',
  size = 'lg',
  fullWidth = false,
  className,
  ...props
}: TouchButtonProps) {
  return (
    <button
      className={clsx(
        'touch-button',
        `touch-button--${variant}`,
        `touch-button--${size}`,
        fullWidth && 'touch-button--full-width',
        className
      )}
      {...props}
    >
      {children}
    </button>
  );
}
