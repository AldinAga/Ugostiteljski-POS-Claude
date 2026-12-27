/** Formatting helpers for KDS Web */

/** Format a timestamp as a local time string (HH:MM) */
export function formatTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return '--:--';
  }
  return date.toLocaleTimeString('hr-HR', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Format elapsed time since a given timestamp */
export function formatElapsed(isoString: string): string {
  const start = new Date(isoString).getTime();
  if (Number.isNaN(start)) {
    return '-';
  }
  const elapsedMs = Date.now() - start;
  const minutes = Math.max(0, Math.floor(elapsedMs / 60000));
  return `${minutes}m`;
}

/** Format a number with thousands separators */
export function formatNumber(value: number): string {
  return value.toLocaleString('hr-HR');
}

/** Format elapsed seconds as MM:SS (protekle vremena na board-u). */
export function formatElapsedClock(seconds: number): string {
  // An unreadable date upstream gives NaN; "NaN:NaN" on a kitchen ticket reads as a bug.
  if (!Number.isFinite(seconds)) return '--:--';
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Ensure a value is within a range */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
