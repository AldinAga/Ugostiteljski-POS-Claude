import { classNames } from '../../utils/classNames';
import { formatCurrency } from '../../utils/formatters';
import type { OrderItem } from '../../types';

export interface CartItemProps {
  item: OrderItem;
  onQuantityChange: (itemId: string, quantity: number) => void;
  onRemove: (itemId: string) => void;
  onNoteChange?: (itemId: string, notes: string) => void;
  onModifierToggle?: (itemId: string, modifier: string) => void;
  availableModifiers?: string[];
  compact?: boolean;
  className?: string;
}

/**
 * CartItem component for POS cart display
 */
export function CartItem({
  item,
  onQuantityChange,
  onRemove,
  onNoteChange,
  onModifierToggle,
  availableModifiers,
  compact = false,
  className,
}: CartItemProps) {
  const handleIncrement = () => onQuantityChange(item.id, item.quantity + 1);
  const handleDecrement = () => onQuantityChange(item.id, Math.max(1, item.quantity - 1));

  return (
    <div
      className={classNames(
        'flex items-start gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3',
        compact && 'p-2',
        className
      )}
    >
      {/* Product info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-[var(--color-text)] truncate">{item.product.name}</p>
            <p className="text-sm text-[var(--color-primary)] font-medium">
              {formatCurrency(item.unitPrice)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onRemove(item.id)}
            className="flex-shrink-0 rounded-md p-1 text-[var(--color-text-secondary)] hover:bg-[var(--color-danger)]/10 hover:text-[var(--color-danger)]"
            aria-label="Remove item"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {/* Modifiers */}
        {availableModifiers && availableModifiers.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {availableModifiers.map((modifier) => (
              <button
                key={modifier}
                type="button"
                onClick={() => onModifierToggle?.(item.id, modifier)}
                className={classNames(
                  'rounded-full px-2 py-0.5 text-xs font-medium transition-colors',
                  item.modifiers?.includes(modifier)
                    ? 'bg-[var(--color-primary)] text-white'
                    : 'bg-[var(--color-border-light)] text-[var(--color-text)] hover:bg-[var(--color-border)]'
                )}
              >
                {modifier}
              </button>
            ))}
          </div>
        )}

        {/* Notes */}
        <div className="mt-2">
          <textarea
            value={item.notes || ''}
            onChange={(e) => onNoteChange?.(item.id, e.target.value)}
            placeholder="Add note..."
            className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background)] px-2 py-1 text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-secondary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
            rows={1}
          />
        </div>
      </div>

      {/* Quantity controls and total */}
      <div className="flex flex-col items-end gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleDecrement}
            disabled={item.quantity <= 1}
            className="flex h-9 w-9 items-center justify-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text)] disabled:opacity-50 hover:bg-[var(--color-border-light)]"
            aria-label="Decrease quantity"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 12H4" />
            </svg>
          </button>
          <span className="w-10 text-center text-lg font-semibold text-[var(--color-text)]">
            {item.quantity}
          </span>
          <button
            type="button"
            onClick={handleIncrement}
            className="flex h-9 w-9 items-center justify-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text)] hover:bg-[var(--color-border-light)]"
            aria-label="Increase quantity"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
          </button>
        </div>

        <div className="text-right">
          <p className="font-bold text-[var(--color-text)]">
            {formatCurrency(item.unitPrice * item.quantity)}
          </p>
          <p className="text-xs text-[var(--color-text-secondary)]">
            {item.product.unit !== undefined ? `/${item.product.unit}` : ''}
          </p>
        </div>
      </div>
    </div>
  );
}
