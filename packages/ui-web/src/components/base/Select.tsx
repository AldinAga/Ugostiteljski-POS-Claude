import React, { useRef, useState, useEffect } from 'react';
import { classNames } from '../../utils/classNames';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  options: SelectOption[];
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  label?: string;
  error?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
}

/**
 * Select/Dropdown component
 */
export function Select({
  options,
  value,
  onChange,
  placeholder = 'Select...',
  label,
  error,
  disabled = false,
  className,
  id,
}: SelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedOption = options.find((opt) => opt.value === value);

  // Close dropdown on outside click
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

  const handleSelect = (option: SelectOption) => {
    if (option.disabled) return;
    onChange?.(option.value);
    setIsOpen(false);
  };

  return (
    <div className={classNames('w-full', className)} ref={containerRef}>
      {label && (
        <label
          htmlFor={id}
          className="mb-1 block text-sm font-medium text-[var(--color-text)]"
        >
          {label}
        </label>
      )}
      <div className="relative">
        <button
          type="button"
          disabled={disabled}
          onClick={() => setIsOpen((prev) => !prev)}
          className={classNames(
            'flex w-full items-center justify-between rounded-md border px-3 py-2 text-sm',
            'focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]',
            'disabled:opacity-50 disabled:cursor-not-allowed',
            'min-h-[44px]',
            error
              ? 'border-[var(--color-danger)]'
              : 'border-[var(--color-border)]',
            isOpen && 'ring-2 ring-[var(--color-primary)]',
            selectedOption
              ? 'text-[var(--color-text)]'
              : 'text-[var(--color-text-secondary)]'
          )}
        >
          <span>
            {selectedOption ? selectedOption.label : placeholder}
          </span>
          <svg
            className={classNames(
              'h-4 w-4 transition-transform text-[var(--color-text-secondary)]',
              isOpen && 'rotate-180'
            )}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 9l-7 7-7-7"
            />
          </svg>
        </button>

        {isOpen && (
          <ul className="absolute z-50 mt-1 max-h-60 w-full overflow-auto rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] shadow-lg">
            {options.map((option) => (
              <li key={option.value}>
                <button
                  type="button"
                  disabled={option.disabled}
                  onClick={() => handleSelect(option)}
                  className={classNames(
                    'flex w-full items-center justify-between px-3 py-2 text-sm',
                    'disabled:opacity-50 disabled:cursor-not-allowed',
                    option.value === value
                      ? 'bg-[var(--color-primary)] text-white'
                      : 'text-[var(--color-text)] hover:bg-[var(--color-border-light)]'
                  )}
                >
                  <span>{option.label}</span>
                  {option.value === value && (
                    <svg
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M5 13l4 4L19 7"
                      />
                    </svg>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error && (
        <p className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>
      )}
    </div>
  );
}
