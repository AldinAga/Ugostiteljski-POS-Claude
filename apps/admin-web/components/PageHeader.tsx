import type { ReactNode } from 'react';

/**
 * The one page title block for every dashboard screen: h1 in the shared
 * `admin-heading` ink, an optional one-line description and an optional
 * right-aligned action slot that wraps under the title on narrow screens.
 */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-bold admin-heading">{title}</h1>
        {description && (
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{description}</p>
        )}
      </div>
      {actions}
    </div>
  );
}
