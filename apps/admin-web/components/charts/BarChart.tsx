export interface BarItem {
  label: string;
  value: number;
  /** Already formatted value shown next to the bar. */
  display: string;
}

/** Horizontal bars in plain HTML markup; width transition respects reduced motion. */
export function BarChart({ items, ariaLabel }: { items: BarItem[]; ariaLabel: string }) {
  const max = Math.max(...items.map((i) => i.value), 1);
  return (
    <ul
      role="img"
      aria-label={`${ariaLabel}. ${items.map((i) => `${i.label}: ${i.display}`).join('; ')}`}
      className="m-0 list-none space-y-3 p-0"
    >
      {items.map((item) => (
        <li key={item.label} aria-hidden="true">
          <div className="mb-1 flex justify-between gap-3 text-sm">
            <span className="truncate text-gray-900 dark:text-white">{item.label}</span>
            <span className="shrink-0 text-gray-500 dark:text-gray-400">{item.display}</span>
          </div>
          <div className="h-2 rounded-full bg-gray-100 dark:bg-gray-700">
            <div
              className="h-2 rounded-full bg-primary-500 motion-safe:transition-[width] motion-safe:duration-500"
              style={{ width: `${Math.max((item.value / max) * 100, 2)}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
