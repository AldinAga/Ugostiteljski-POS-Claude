/**
 * Server-side mirror of apps/owner-mobile/src/utils/index.ts's
 * `formatMinorExact` — kept as a tiny standalone copy (not a shared package
 * import) because the two apps do not share a runtime bundle here, and the
 * format is a fixed convention (Serbian Latin, '.' thousands, ',' decimals),
 * not something that should drift between server-authored notification text
 * and the mobile app's own re-render of the same payload.
 *
 * Money is integer minor units everywhere in this codebase (para; 100 minor
 * = 1 RSD) — see CLAUDE.md "Conventions that are load-bearing". Never hand a
 * raw minor-unit integer straight into a user-facing string.
 */

/** "1234567" -> "1.234.567" for a non-negative integer string. */
const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** Minor units with para shown: 1985000 -> "19.850,00 RSD". Integer math, no float drift. */
export function formatMinorExact(minor: number | null | undefined, currency = 'RSD'): string {
  const m = Math.round(minor ?? 0);
  const abs = Math.abs(m);
  const out = `${groupThousands(String(Math.floor(abs / 100)))},${String(abs % 100).padStart(2, '0')}`;
  return `${m < 0 ? '-' : ''}${out} ${currency}`;
}
