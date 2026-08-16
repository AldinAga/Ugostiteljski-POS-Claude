import React from 'react';
import { classNames } from '../../utils/classNames';
import { formatCurrency } from '../../utils/formatters';
import type { Product } from '../../types';

export interface ProductButtonProps {
  product: Product;
  onClick: (product: Product) => void;
  quantity?: number;
  disabled?: boolean;
  selected?: boolean;
  className?: string;
}

/**
 * ProductButton component for POS
 */
export function ProductButton({
  product,
  onClick,
  quantity = 0,
  disabled = false,
  selected = false,
  className,
}: ProductButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onClick(product)}
      className={classNames(
        'group relative flex flex-col items-center justify-center gap-2 rounded-lg p-3',
        'min-h-[120px] transition-all touch-manipulation',
        'active:scale-95 disabled:opacity-50',
        'border-2',
        selected
          ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/10 ring-2 ring-[var(--color-primary)]'
          : 'border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-primary)] hover:shadow-md',
        className
      )}
    >
      {quantity > 0 && (
        <span className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--color-primary)] text-xs font-bold text-white">
          {quantity}
        </span>
      )}

      {product.imageUrl ? (
        <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-md">
          <img
            src={product.imageUrl}
            alt={product.name}
            className="h-full w-full object-cover"
          />
        </div>
      ) : (
        <div className="flex h-16 w-16 items-center justify-center rounded-md bg-[var(--color-border-light)] text-[var(--color-text-secondary)]">
          <svg className="h-8 w-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 10h16M4 14h16M4 18h16" />
          </svg>
        </div>
      )}

      <div className="flex flex-col items-center gap-0.5 text-center">
        <span className="line-clamp-2 text-sm font-medium text-[var(--color-text)]">
          {product.name}
        </span>
        <span className="text-sm font-semibold text-[var(--color-primary)]">
          {formatCurrency(product.price)}
        </span>
      </div>
    </button>
  );
}
