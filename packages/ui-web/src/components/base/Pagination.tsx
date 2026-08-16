import React from 'react';
import { classNames } from '../../utils/classNames';

export interface PaginationProps {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  totalItems?: number;
  pageSize?: number;
  siblingCount?: number;
  showPageNumbers?: boolean;
  className?: string;
}

/**
 * Calculate the page numbers to display with ellipsis
 */
function getPageNumbers(currentPage: number, totalPages: number, siblingCount = 1) {
  const pages: (number | 'ellipsis-left' | 'ellipsis-right')[] = [];

  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const start = Math.max(1, currentPage - siblingCount);
  const end = Math.min(totalPages, currentPage + siblingCount);

  if (start > 2) {
    pages.push(1);
    if (start > 3) pages.push('ellipsis-left');
  }

  for (let i = start; i <= end; i++) {
    pages.push(i);
  }

  if (end < totalPages - 1) {
    if (end < totalPages - 2) pages.push('ellipsis-right');
    pages.push(totalPages);
  }

  return pages;
}

/**
 * Pagination component
 */
export function Pagination({
  currentPage,
  totalPages,
  onPageChange,
  totalItems,
  pageSize,
  siblingCount = 1,
  showPageNumbers = true,
  className,
}: PaginationProps) {
  if (totalPages <= 1) return null;

  const pages = showPageNumbers ? getPageNumbers(currentPage, totalPages, siblingCount) : [];

  const renderButton = (page: number, label: React.ReactNode, disabled: boolean, active?: boolean) => (
    <button
      key={typeof label === 'number' ? label : `nav-${label}`}
      type="button"
      disabled={disabled}
      onClick={() => onPageChange(page)}
      aria-label={typeof label === 'number' ? `Page ${label}` : label?.toString()}
      aria-current={active ? 'page' : undefined}
      className={classNames(
        'inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md px-2 text-sm',
        'transition-colors disabled:opacity-40 disabled:cursor-not-allowed',
        active
          ? 'bg-[var(--color-primary)] text-white'
          : 'text-[var(--color-text)] hover:bg-[var(--color-border-light)]'
      )}
    >
      {label}
    </button>
  );

  return (
    <div
      className={classNames(
        'flex flex-wrap items-center justify-between gap-4 px-2 py-3',
        className
      )}
    >
      {totalItems !== undefined && pageSize !== undefined ? (
        <div className="text-sm text-[var(--color-text-secondary)]">
          {totalItems === 0 ? (
            '0 results'
          ) : (
            <>
              Showing{' '}
              <span className="font-medium text-[var(--color-text)]">
                {(currentPage - 1) * pageSize + 1}-{Math.min(currentPage * pageSize, totalItems)}
              </span>{' '}
              of{' '}
              <span className="font-medium text-[var(--color-text)]">
                {totalItems}
              </span>
            </>
          )}
        </div>
      ) : (
        <div />
      )}

      <div className="flex items-center gap-1">
        {renderButton(
          currentPage - 1,
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>,
          currentPage === 1
        )}

        {pages.map((page, index) => {
          if (page === 'ellipsis-left' || page === 'ellipsis-right') {
            return (
              <span
                key={page}
                className="flex h-10 w-8 items-center justify-center text-[var(--color-text-secondary)]"
              >
                &hellip;
              </span>
            );
          }
          return renderButton(
            page,
            page,
            false,
            page === currentPage
          );
        })}

        {renderButton(
          currentPage + 1,
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>,
          currentPage === totalPages
        )}
      </div>
    </div>
  );
}
