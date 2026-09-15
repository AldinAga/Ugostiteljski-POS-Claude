/**
 * Category colours (catalog.categories.color) are set per-tenant in admin-web with no gamut
 * restriction, unlike this file's own --color-*-fill tokens which are hand-picked to carry
 * white text at >= 5:1. A raw tenant colour used as a pill's background needs its own text
 * colour decided the same way, or roughly a third of the hue wheel (bright blue, orange,
 * yellow) fails WCAG AA against white -- confirmed here for the seeded demo colours
 * themselves (#1E90FF and #D2691E both come in under 4.5:1 on white).
 */
function relativeLuminance(hex: string): number | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(match[1].slice(i, i + 2), 16) / 255);
  const channel = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

const WHITE_TEXT = '#ffffff';
// Same dark token index.css uses for its one light fill (--color-on-warning) -- reused here
// rather than a new hardcoded value, so both places stay visually consistent.
const DARK_TEXT = '#12121c';

/** White or dark text, whichever reaches WCAG AA (4.5:1) against `backgroundHex` -- falls
 *  back to white for a colour that fails to parse rather than throwing on bad tenant data. */
export function readableTextColor(backgroundHex: string): string {
  const bgLuminance = relativeLuminance(backgroundHex);
  if (bgLuminance === null) return WHITE_TEXT;

  const contrastWithWhite = (1.0 + 0.05) / (bgLuminance + 0.05);
  const contrastWithDark = (bgLuminance + 0.05) / (relativeLuminance(DARK_TEXT)! + 0.05);

  return contrastWithWhite >= contrastWithDark ? WHITE_TEXT : DARK_TEXT;
}
