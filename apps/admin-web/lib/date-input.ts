/** Parses "13.11.2026." (trailing dot optional, 1- or 2-digit day/month) into ISO "2026-11-13", or null. */
export function parseSerbianDate(text: string): string | null {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\.?$/.exec(text.trim());
  if (!m) return null;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  // Date rolls 31.02. over into March, so the round trip is the real calendar check.
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** ISO "2026-11-13" -> "13.11.2026."; anything else -> "". */
export function formatSerbianDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}.` : '';
}
