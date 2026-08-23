import React from 'react';
import { classNames } from '../../utils/classNames';

export interface TableColumn<T> {
  key: string;
  header: React.ReactNode;
  accessor?: (row: T) => React.ReactNode;
  align?: 'left' | 'center' | 'right';
  className?: string;
  width?: string;
}

export interface TableProps<T> {
  columns: TableColumn<T>[];
  data: T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  emptyText?: string;
  isLoading?: boolean;
  striped?: boolean;
  className?: string;
  maxHeight?: string;
}

const alignStyles: Record<NonNullable<TableColumn<unknown>['align']>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

/**
 * Table component
 */
export function Table<T>({
  columns,
  data,
  rowKey,
  onRowClick,
  emptyText = 'No data available',
  isLoading = false,
  striped = false,
  className,
  maxHeight,
}: TableProps<T>) {
  if (isLoading) {
    return (
      <div className="flex h-40 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-[3px] border-[var(--color-border)] border-t-[var(--color-primary)]" />
      </div>
    );
  }

  return (
    <div
      className={classNames(
        'overflow-auto rounded-lg border border-[var(--color-border)]',
        className
      )}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <table className="w-full min-w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
            {columns.map((col) => (
              <th
                key={col.key}
                className={classNames(
                  'px-4 py-3 font-semibold text-[var(--color-text-secondary)]',
                  alignStyles[col.align || 'left'],
                  col.width && `w-[${col.width}]`
                )}
              >
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.length === 0 ? (
            <tr>
              <td
                colSpan={columns.length}
                className="px-4 py-8 text-center text-[var(--color-text-secondary)]"
              >
                {emptyText}
              </td>
            </tr>
          ) : (
            data.map((row, index) => (
              <tr
                key={rowKey(row)}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                className={classNames(
                  'border-b border-[var(--color-border-light)] last:border-0',
                  striped && index % 2 === 1 && 'bg-[var(--color-surface)]',
                  onRowClick && 'cursor-pointer hover:bg-[var(--color-border-light)]'
                )}
              >
                {columns.map((col) => (
                  <td
                    key={col.key}
                    className={classNames(
                      'px-4 py-3 text-[var(--color-text)]',
                      alignStyles[col.align || 'left'],
                      col.className
                    )}
                  >
                    {col.accessor
                      ? col.accessor(row)
                      : (row as Record<string, React.ReactNode>)[col.key]}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
