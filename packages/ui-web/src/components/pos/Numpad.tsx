import React from 'react';
import { classNames } from '../../utils/classNames';

export interface NumpadProps {
  onDigit: (digit: string) => void;
  onClear?: () => void;
  onBackspace?: () => void;
  onEnter?: () => void;
  onDecimal?: () => void;
  showDecimal?: boolean;
  showEnter?: boolean;
  showClear?: boolean;
  layout?: 'calculator' | 'phone';
  className?: string;
}

const calculatorLayout = [
  ['7', '8', '9'],
  ['4', '5', '6'],
  ['1', '2', '3'],
  ['0', '.', 'Enter'],
];

/**
 * Numpad component for POS touchscreens
 */
export function Numpad({
  onDigit,
  onClear,
  onBackspace,
  onEnter,
  onDecimal,
  showDecimal = true,
  showEnter = true,
  showClear = true,
  layout = 'calculator',
  className,
}: NumpadProps) {
  const handleKey = (key: string) => {
    if (key === 'Enter') {
      onEnter?.();
    } else if (key === '.') {
      onDecimal?.();
    } else if (key === 'Clear') {
      onClear?.();
    } else if (key === 'Back') {
      onBackspace?.();
    } else {
      onDigit(key);
    }
  };

  const renderKey = (key: string, wide?: boolean) => {
    if (key === 'Enter' && !showEnter) return null;
    if (key === '.' && !showDecimal) return null;

    const isAction = ['Enter', 'Clear', 'Back'].includes(key);

    return (
      <button
        type="button"
        onClick={() => handleKey(key)}
        className={classNames(
          'flex h-full min-h-[60px] items-center justify-center rounded-lg text-2xl font-semibold',
          'transition-colors active:scale-95 touch-manipulation',
          'bg-[var(--color-surface)] border border-[var(--color-border)]',
          'hover:bg-[var(--color-border-light)]',
          wide && 'col-span-2',
          isAction
            ? 'bg-[var(--color-primary)] text-white hover:bg-[var(--color-primary-dark)] border-transparent'
            : 'text-[var(--color-text)]'
        )}
      >
        {key === 'Back' ? (
          <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 14l2-2m0 0l2-2m-2 2l-2-2M12 14l-2 2m0 0l-2 2m2-2l2 2" />
          </svg>
        ) : key === 'Enter' ? (
          <svg className="h-7 w-7" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        ) : key === 'Clear' ? (
          'C'
        ) : key === '.' ? (
          '.'
        ) : (
          key
        )}
      </button>
    );
  };

  let rows: string[][];

  if (layout === 'calculator') {
    rows = calculatorLayout.filter((row) =>
      row.every((key) =>
        (key === '.' && !showDecimal) || (key === 'Enter' && !showEnter)
          ? false
          : true
      )
    );
  } else {
    // phone layout
    rows = [
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
      [showClear ? 'Clear' : '', '0', showDecimal ? '.' : ''],
    ].filter((row) => row.some((k) => k !== ''));
  }

  // Add backspace row
  if (onBackspace) {
    rows = [...rows, ['Back']];
  }

  return (
    <div
      className={classNames(
        'grid grid-cols-3 gap-2 p-2',
        className
      )}
    >
      {rows.flat().map((key, idx) => {
        const isLast = idx === rows.flat().length - 1;
        return (
          <React.Fragment key={idx}>
            {key === '' ? (
              <div className="h-full min-h-[60px]" />
            ) : (
              renderKey(key, key === '0' && layout === 'phone' && !showClear ? true : false)
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}
