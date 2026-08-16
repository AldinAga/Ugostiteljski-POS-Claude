import React, { useState, useRef, useEffect } from 'react';
import { classNames } from '../../utils/classNames';

export type TooltipPlacement =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right';

export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  placement?: TooltipPlacement;
  delay?: number;
  disabled?: boolean;
  className?: string;
}

const placementStyles: Record<TooltipPlacement, string> = {
  top: 'bottom-full left-1/2 -translate-x-1/2 mb-2',
  bottom: 'top-full left-1/2 -translate-x-1/2 mt-2',
  left: 'right-full top-1/2 -translate-y-1/2 mr-2',
  right: 'left-full top-1/2 -translate-y-1/2 ml-2',
};

const arrowStyles: Record<TooltipPlacement, string> = {
  top: 'left-1/2 -bottom-1 -translate-x-1/2 rotate-45',
  bottom: 'left-1/2 -top-1 -translate-x-1/2 rotate-45',
  left: 'top-1/2 -right-1 -translate-y-1/2 rotate-45',
  right: 'top-1/2 -left-1 -translate-y-1/2 rotate-45',
};

/**
 * Tooltip component
 */
export function Tooltip({
  content,
  children,
  placement = 'top',
  delay = 200,
  disabled = false,
  className,
}: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const timeoutRef = useRef<number>();

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        window.clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  const show = () => {
    if (disabled) return;
    timeoutRef.current = window.setTimeout(() => setVisible(true), delay);
  };

  const hide = () => {
    if (timeoutRef.current) {
      window.clearTimeout(timeoutRef.current);
    }
    setVisible(false);
  };

  return (
    <div
      className={classNames('relative inline-flex', className)}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {visible && (
        <div
          role="tooltip"
          className={classNames(
            'pointer-events-none absolute z-50',
            placementStyles[placement]
          )}
        >
          <div className="relative whitespace-nowrap rounded-md bg-[var(--color-text)] px-2 py-1 text-xs text-[var(--color-background)] shadow-lg">
            {content}
            <span
              className={classNames(
                'absolute h-2 w-2 bg-[var(--color-text)]',
                arrowStyles[placement]
              )}
            />
          </div>
        </div>
      )}
    </div>
  );
}
