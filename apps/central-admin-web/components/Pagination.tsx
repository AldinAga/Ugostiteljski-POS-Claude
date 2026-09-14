'use client';

import { MIN_PAGE } from '@/lib/pagination';

interface PaginationProps {
  /** Current 1-based page, straight from the API envelope. */
  page: number;
  /** `totalPages` from the API envelope — the real last page, not a guess. */
  totalPages: number;
  /** `total` row count from the API envelope. */
  total: number;
  onPageChange: (_page: number) => void;
  /** True while the next page is in flight, so the controls can't be double-fired. */
  isFetching?: boolean;
  /** Accessible name for the <nav>, e.g. "Tenanti". */
  label: string;
}

/**
 * Footer pagination for the `/central/*` list tables.
 *
 * Both controls are real <button type="button"> elements: focusable, operable
 * with Enter/Space, and genuinely `disabled` (not just dimmed) on the first and
 * last page, so a user can never page past the end into an empty result set.
 * The bounds come from the envelope the API returned, and the requested page is
 * clamped to [1, totalPages] before it leaves this component.
 */
export function Pagination({
  page,
  totalPages,
  total,
  onPageChange,
  isFetching = false,
  label,
}: PaginationProps) {
  const lastPage = Math.max(MIN_PAGE, totalPages);
  const isFirst = page <= MIN_PAGE;
  const isLast = page >= lastPage;

  function goTo(next: number) {
    const clamped = Math.min(lastPage, Math.max(MIN_PAGE, next));
    if (clamped !== page) onPageChange(clamped);
  }

  return (
    <nav
      aria-label={`Straničenje – ${label}`}
      className="p-4 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between"
    >
      <p className="text-sm text-gray-500 dark:text-gray-400" aria-live="polite">
        Stranica {page} od {lastPage} — Ukupno: {total}
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          aria-label="Prethodna stranica"
          disabled={isFirst || isFetching}
          onClick={() => goTo(page - 1)}
          className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Prethodna
        </button>
        <button
          type="button"
          aria-label="Sljedeća stranica"
          disabled={isLast || isFetching}
          onClick={() => goTo(page + 1)}
          className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Sljedeća
        </button>
      </div>
    </nav>
  );
}

export default Pagination;
