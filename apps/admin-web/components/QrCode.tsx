'use client';

import { useMemo } from 'react';
import QRCode from 'qrcode';

/**
 * Draws a QR code as inline SVG from the module matrix of the `qrcode` package.
 *
 * Why not toDataURL: that path needs a canvas in the browser build and a PNG encoder in Node, so
 * it behaves differently in the page and in tests. The matrix is the same everywhere, and an
 * SVG scales to any size without blurring on a phone screen.
 */
export function QrCode({
  value,
  label,
  size = 176,
}: {
  value: string;
  label: string;
  size?: number;
}) {
  const { count, path } = useMemo(() => {
    const { modules } = QRCode.create(value, { errorCorrectionLevel: 'M' });
    const n = modules.size;
    let d = '';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (modules.data[y * n + x]) d += `M${x} ${y}h1v1h-1z`;
      }
    }
    return { count: n, path: d };
  }, [value]);

  // A quiet zone of 2 modules keeps the code scannable on a dark card.
  const margin = 2;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`${-margin} ${-margin} ${count + margin * 2} ${count + margin * 2}`}
      shapeRendering="crispEdges"
      className="rounded-lg bg-white"
    >
      <path d={path} fill="#111827" />
    </svg>
  );
}
