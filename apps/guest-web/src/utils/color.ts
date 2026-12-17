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

/** WCAG contrast ratio of two 6-digit hex colours, or null when either fails to parse. */
export function contrastRatio(aHex: string, bHex: string): number | null {
  const a = relativeLuminance(aHex);
  const b = relativeLuminance(bHex);
  if (a === null || b === null) return null;
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const MIN_CONTRAST = 4.5;
// The darkest light surfaces accent-coloured text is drawn on (index.css --color-bg-tertiary;
// --color-bg-primary and -secondary are lighter), plus the tenant's own pale tint below.
const DARKEST_LIGHT_SURFACE = '#efebe3';

/** Darkens `hex` until the better of white/dark text (readableTextColor) reaches AA on it, so
 *  the fill carries a computed text colour instead of an assumed white. A fill that already
 *  passes is returned unchanged. */
function fillForReadableText(hex: string): string {
  let current = hex;
  for (let i = 0; i < 30; i++) {
    const ratio = contrastRatio(readableTextColor(current), current);
    if (ratio === null || ratio >= MIN_CONTRAST) return current;
    current = darken(current, 0.08);
  }
  return current;
}

/** Darkens `hex` until it reaches AA against EVERY background in `backgrounds` (the worst one
 *  decides). Light theme only; the dark theme counterpart is lightenUntilReadableOn. */
function darkenUntilReadableOn(hex: string, backgrounds: string[]): string {
  let current = hex;
  for (let i = 0; i < 40; i++) {
    const worst = Math.min(...backgrounds.map((bg) => contrastRatio(current, bg) ?? Infinity));
    if (worst >= MIN_CONTRAST) return current;
    current = darken(current, 0.05);
  }
  return current;
}

// Dark theme surfaces (styles/theme-dark.css): tertiary is the lightest of them, so a colour
// that passes on it passes on the page and card backgrounds too.
const LIGHTEST_DARK_SURFACE = '#26272c';

/** Lightens `hex` until it reaches `min` contrast against EVERY background (the worst decides). */
function lightenUntilReadableOn(hex: string, backgrounds: string[], min: number): string {
  let current = hex;
  for (let i = 0; i < 40; i++) {
    const worst = Math.min(...backgrounds.map((bg) => contrastRatio(current, bg) ?? Infinity));
    if (worst >= min) return current;
    current = lighten(current, 0.06);
  }
  return current;
}

/**
 * Derives the full --color-accent-* family (see styles/index.css's :root) from one tenant-
 * chosen colour. accent = the tenant colour itself (rings, icons). fill = the colour a control
 * is painted with; it is darkened only as far as needed for onAccent (white or dark, chosen by
 * readableTextColor) to reach AA on it, and the gradient's top stop (accentFillTop) is the same
 * flat fill so the text contrast holds over the whole painted area. accentText = the colour
 * for accent used as text, darkened until it reaches AA on the darkest light surface it sits on
 * (#efebe3 and the pale accentSoft tint). Returns null for anything that doesn't parse as a
 * 6-digit hex colour, so a bad tenant value falls back to guest-web's default palette.
 */
export function deriveAccentPalette(primaryColor: string) {
  if (!parseHex(primaryColor)) return null;
  const accentFill = fillForReadableText(primaryColor);
  const onAccent = readableTextColor(accentFill);
  // Hover goes darker, which helps white text but can sink dark text under AA: fall back to a
  // lighter hover then (lighter always helps dark text).
  let accentFillHover = darken(accentFill, 0.15);
  if ((contrastRatio(onAccent, accentFillHover) ?? Infinity) < MIN_CONTRAST) {
    accentFillHover = lighten(accentFill, 0.12);
  }
  const accentSoft = lighten(primaryColor, 0.85);
  // Dark theme: a deep tint of the tenant colour as surface, accent text lightened to AA on it
  // and on the lightest dark surface, ring colour lightened to 3:1 (non-text minimum).
  const accentSoftDark = darken(primaryColor, 0.8);
  return {
    accentDark: lightenUntilReadableOn(primaryColor, [LIGHTEST_DARK_SURFACE], 3),
    accentSoftDark,
    accentTextDark: lightenUntilReadableOn(
      primaryColor,
      [LIGHTEST_DARK_SURFACE, accentSoftDark],
      MIN_CONTRAST
    ),
    accent: primaryColor,
    accentFill,
    accentFillTop: accentFill,
    accentFillHover,
    accentSoft,
    accentText: darkenUntilReadableOn(primaryColor, [DARKEST_LIGHT_SURFACE, accentSoft]),
    onAccent,
  };
}
