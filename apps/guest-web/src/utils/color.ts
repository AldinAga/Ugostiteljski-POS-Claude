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

function parseHex(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  return [0, 2, 4].map((i) => parseInt(match[1].slice(i, i + 2), 16)) as [number, number, number];
}

function toHex([r, g, b]: [number, number, number]): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[r, g, b].map((v) => clamp(v).toString(16).padStart(2, '0')).join('')}`;
}

/** Mixes `hex` toward black by `amount` (0-1) -- used for a tenant's own --color-accent-fill-hover. */
function darken(hex: string, amount: number): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  return toHex(rgb.map((c) => c * (1 - amount)) as [number, number, number]);
}

/** Mixes `hex` toward white by `amount` (0-1) -- used for a tenant's own --color-accent-soft. */
function lighten(hex: string, amount: number): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  return toHex(rgb.map((c) => c + (255 - c) * amount) as [number, number, number]);
}

const WHITE_TEXT_MIN_CONTRAST = 4.5;

/** Darkens `hex` just enough that WHITE text reaches WCAG AA against it -- every existing
 *  --color-accent-fill usage in this stylesheet hardcodes white text (never reads a variable
 *  for it), so accentFill itself must be safe rather than pairing it with a computed text
 *  colour per element. A colour that's already dark enough is returned unchanged. */
function darkenForWhiteText(hex: string): string {
  let current = hex;
  for (let i = 0; i < 12; i++) {
    const luminance = relativeLuminance(current);
    if (luminance === null) return hex;
    const contrast = 1.05 / (luminance + 0.05);
    if (contrast >= WHITE_TEXT_MIN_CONTRAST) return current;
    current = darken(current, 0.12);
  }
  return current;
}

/**
 * Derives the full --color-accent-* family (see styles/index.css's :root) from one tenant-
 * chosen colour, the same relationship the hand-picked default teal palette already has
 * (the default is now saffron with dark text, see index.css; a tenant colour instead gets a
 * white-text fill: accent = the bright tier for icons/text/rings on light backgrounds; fill = the deep tier
 * that always carries white text, so it's darkened as needed to stay readable regardless of
 * what colour the tenant picked; soft = a pale tint for backgrounds). Returns null for
 * anything that doesn't parse as a 6-digit hex colour, so a bad/partial tenant value falls
 * back to guest-web's own default rather than breaking the theme.
 */
export function deriveAccentPalette(primaryColor: string) {
  if (!parseHex(primaryColor)) return null;
  const accentFill = darkenForWhiteText(primaryColor);
  return {
    accent: primaryColor,
    accentFill,
    accentFillHover: darken(accentFill, 0.15),
    accentSoft: lighten(primaryColor, 0.85),
  };
}
