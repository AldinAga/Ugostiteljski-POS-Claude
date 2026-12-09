export interface SparkPoint {
  label: string;
  value: number;
  /** Already formatted value, used in the text alternative. */
  display: string;
}

/**
 * Lightweight SVG area/line chart. The text alternative lists every point so
 * the chart is not the only carrier of the data. Draw-in animation is CSS-only
 * and disabled under prefers-reduced-motion.
 */
export function Sparkline({ points, ariaLabel }: { points: SparkPoint[]; ariaLabel: string }) {
  const w = 280;
  const h = 72;
  const pad = 6;
  const max = Math.max(...points.map((p) => p.value), 1);
  const step = points.length > 1 ? (w - pad * 2) / (points.length - 1) : 0;
  const xy = points.map((p, i) => [pad + i * step, h - pad - (p.value / max) * (h - pad * 2)]);
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = xy.length
    ? `${pad},${h - pad} ${line} ${(pad + (xy.length - 1) * step).toFixed(1)},${h - pad}`
    : '';
  const summary = points.map((p) => `${p.label}: ${p.display}`).join('; ');

  return (
    <figure className="m-0">
      <svg
        role="img"
        aria-label={`${ariaLabel}. ${summary}`}
        viewBox={`0 0 ${w} ${h}`}
        className="h-20 w-full text-primary-500"
        preserveAspectRatio="none"
      >
        <polygon points={area} fill="currentColor" opacity="0.14" />
        <polyline
          points={line}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        {xy.map(([x, y], i) => (
          <circle key={points[i].label} cx={x} cy={y} r="3" fill="currentColor" />
        ))}
      </svg>
      <figcaption className="mt-1 flex justify-between text-xs text-gray-500 dark:text-gray-400">
        <span>{points[0]?.label}</span>
        <span>{points[points.length - 1]?.label}</span>
      </figcaption>
    </figure>
  );
}
