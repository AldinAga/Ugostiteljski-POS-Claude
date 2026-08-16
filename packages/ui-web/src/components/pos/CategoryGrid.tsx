import React from 'react';
import { classNames } from '../../utils/classNames';

export interface Category {
  id: string;
  name: string;
  icon?: React.ReactNode;
  color?: string;
}

export interface CategoryGridProps {
  categories: Category[];
  selectedId?: string;
  onSelect: (categoryId: string) => void;
  columns?: number;
  className?: string;
}

/**
 * CategoryGrid component for POS - displays product categories in a grid
 */
export function CategoryGrid({
  categories,
  selectedId,
  onSelect,
  columns = 4,
  className,
}: CategoryGridProps) {
  return (
    <div
      className={classNames(
        'grid gap-3',
        className
      )}
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {categories.map((category) => (
        <button
          key={category.id}
          type="button"
          onClick={() => onSelect(category.id)}
          className={classNames(
            'flex flex-col items-center justify-center gap-2 rounded-lg p-4',
            'min-h-[100px] transition-all touch-manipulation active:scale-95',
            'border-2',
            selectedId === category.id
              ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/10'
              : 'border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-primary)] hover:bg-[var(--color-border-light)]'
          )}
        >
          {category.icon && (
            <div className="flex h-10 w-10 items-center justify-center">
              {category.icon}
            </div>
          )}
          <span className="text-center text-sm font-medium text-[var(--color-text)]">
            {category.name}
          </span>
        </button>
      ))}
    </div>
  );
}
