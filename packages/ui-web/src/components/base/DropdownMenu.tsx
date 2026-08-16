import React, { useRef, useState, useEffect } from 'react';
import { classNames } from '../../utils/classNames';
import type { ColorVariant } from '../../types';

export interface DropdownMenuItem {
  key: string;
  label: React.ReactNode;
  icon?: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
}

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  items: DropdownMenuItem[];
  align?: 'left' | 'right';
  width?: 'auto' | 'sm' | 'md' | 'lg';
  closeOnSelect?: boolean;
  className?: string;
}

const widthStyles: Record<NonNullable<DropdownMenuProps['width']>, string> = {
  auto: 'w-auto',
  sm: 'w-40',
  md: 'w-56',
  lg: 'w-72',
};

const dangerStyles: Record<ColorVariant, string> = {
  primary: 'text-[var(--color-primary)]',
  secondary: 'text-[var(--color-secondary)]',
  success: 'text-[var(--color-success)]',
  danger: 'text-[var(--color-danger)]',
  warning: 'text-[var(--color-warning)]',
  info: 'text-[var(--color-info)]',
  neutral: 'text-[var(--color-text)]',
};

/**
 * DropdownMenu component
 */
export function DropdownMenu({
  trigger,
  items,
  align = 'right',
  width = 'md',
  closeOnSelect = true,
  className,
}: DropdownMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleItemClick = (item: DropdownMenuItem) => {
    if (item.disabled) return;
    item.onClick?.();
    if (closeOnSelect) setIsOpen(false);
  };

  return (
    <div
      ref={containerRef}
      className={classNames('relative inline-block', className)}
    >
      <div onClick={() => setIsOpen((prev) => !prev)}>{trigger}</div>

      {isOpen && (
        <div
          className={classNames(
            'absolute z-50 mt-1 overflow-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] py-1 shadow-lg',
            align === 'right' ? 'right-0' : 'left-0',
            widthStyles[width]
          )}
          role="menu"
        >
          {items.map((item, index) => (
            <div key={item.key}>
              {item.separator && index > 0 && (
                <div className="my-1 border-t border-[var(--color-border-light)]" />
              )}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => handleItemClick(item)}
                className={classNames(
                  'flex w-full items-center gap-2 px-3 py-2 text-sm',
                  'disabled:opacity-50 disabled:cursor-not-allowed',
                  item.danger
                    ? 'text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10'
                    : dangerStyles.neutral + ' hover:bg-[var(--color-border-light)]'
                )}
              >
                {item.icon && <span className="flex-shrink-0">{item.icon}</span>}
                <span className="flex-1 text-left">{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
