import React from 'react';
import { classNames } from '../../utils/classNames';
import { formatCurrency } from '../../utils/formatters';
import type { Order, OrderItem } from '../../types';
import { Badge } from '../base/Badge';

export interface OrderTicketProps {
  order: Order;
  onItemClick?: (item: OrderItem) => void;
  onAction?: (action: 'print' | 'pay' | 'void', order: Order) => void;
  compact?: boolean;
  className?: string;
}

/**
 * OrderTicket component for POS - displays an order ticket
 */
export function OrderTicket({
  order,
  onItemClick,
  onAction,
  compact = false,
  className,
}: OrderTicketProps) {
  const statusStyles: Record<Order['status'], { badge: string; dot: string }> = {
    pending: { badge: 'warning', dot: 'warning' },
    preparing: { badge: 'info', dot: 'info' },
    ready: { badge: 'success', dot: 'success' },
    completed: { badge: 'success', dot: 'success' },
    cancelled: { badge: 'danger', dot: 'danger' },
  };

  const status = order.status;
  const { badge: statusBadge, dot: statusDot } = statusStyles[status];

  return (
    <div
      className={classNames(
        'flex flex-col rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-sm overflow-hidden',
        className
      )}
    >
      {/* Header */}
      <div
        className={classNames(
          'flex items-center justify-between border-b border-[var(--color-border)] px-4 py-3',
          compact && 'py-2'
        )}
      >
        <div className="flex items-center gap-3">
          <span
            className={classNames(
              'h-3 w-3 rounded-full',
              dotColor[statusDot]
            )}
          />
          <div>
            <p className="font-semibold text-[var(--color-text)]">
              Order #{order.id.slice(-6).toUpperCase()}
            </p>
            <p className="text-xs text-[var(--color-text-secondary)]">
              {order.tableId ? `Table ${order.tableId}` : 'Takeaway'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="soft" color={statusBadge as any}>
            {status}
          </Badge>
        </div>
      </div>

      {/* Items */}
      <div className="flex-1 overflow-y-auto">
        <ul className="divide-y divide-[var(--color-border-light)]">
          {order.items.map((item) => (
            <li
              key={item.id}
              onClick={() => onItemClick?.(item)}
              className={classNames(
                'px-4 py-3 transition-colors',
                onItemClick && 'cursor-pointer hover:bg-[var(--color-border-light)]'
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-[var(--color-text)] truncate">
                    {item.product.name}
                  </p>
                  {item.notes && (
                    <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                      {item.notes}
                    </p>
                  )}
                  {item.modifiers && item.modifiers.length > 0 && (
                    <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                      {item.modifiers.join(', ')}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <div className="flex items-center gap-1">
                    {formatCurrency(item.unitPrice)}
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="text-[var(--color-text-secondary)]">×</span>
                    <span className="font-medium">{item.quantity}</span>
                  </div>
                </div>
              </div>
              <div className="mt-2 flex justify-end">
                <span className="font-semibold text-[var(--color-text)]">
                  {formatCurrency(item.unitPrice * item.quantity)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      </div>

      {/* Footer */}
      <div className="border-t border-[var(--color-border)] bg-[var(--color-background)] px-4 py-3">
        <div className="flex items-center justify-between text-lg font-bold">
          <span className="text-[var(--color-text)]">Total</span>
          <span className="text-[var(--color-primary)]">
            {formatCurrency(order.total)}
          </span>
        </div>

        {onAction && !compact && (
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => onAction('print', order)}
              className="flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-2 text-sm font-medium text-[var(--color-text)] hover:bg-[var(--color-border-light)]"
            >
              Print
            </button>
            <button
              type="button"
              onClick={() => onAction('pay', order)}
              className="flex-1 rounded-lg bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-primary-dark)]"
            >
              Pay
            </button>
            {status !== 'completed' && status !== 'cancelled' && (
              <button
                type="button"
                onClick={() => onAction('void', order)}
                className="flex-1 rounded-lg border border-[var(--color-danger)] bg-[var(--color-surface)] px-4 py-2 text-sm font-medium text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10"
              >
                Void
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const dotColor: Record<string, string> = {
  primary: 'bg-[var(--color-primary)]',
  secondary: 'bg-[var(--color-secondary)]',
  success: 'bg-[var(--color-success)]',
  danger: 'bg-[var(--color-danger)]',
  warning: 'bg-[var(--color-warning)]',
  info: 'bg-[var(--color-info)]',
  neutral: 'bg-[var(--color-neutral)]',
};