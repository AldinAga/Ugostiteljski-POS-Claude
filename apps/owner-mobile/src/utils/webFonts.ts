import { Platform } from 'react-native';
import { Asset } from 'expo-asset';

/**
 * Geist, bundled with the app (woff2 copied from pos-web, OFL licence next to
 * them). The web build is react-native-web, which renders every Text with the
 * system font unless a font-family is set, so on web we declare the @font-face
 * rules ourselves — expo-font is not a direct dependency of this app.
 * Native keeps the platform font.
 */
export const FONT_FAMILY =
  Platform.OS === 'web'
    ? "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    : 'System';

// Same unicode-range split as pos-web: latin-ext carries Serbian č ć š ž đ.
const LATIN_RANGE =
  'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT_RANGE =
  'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF';

const face = (uri: string, range: string) =>
  `@font-face{font-family:'Geist';font-style:normal;font-display:swap;font-weight:100 900;` +
  `src:url('${uri}') format('woff2-variations');unicode-range:${range};}`;

/**
 * Idempotent; web only. `#root` outranks react-native-web's single-class
 * `font: 14px System` default. react-native-web turns an explicit fontFamily
 * (the icon font) into an `r-fontFamily-*` class, not an inline style, so those
 * elements are excluded or the icons would render as boxes.
 */
export function installWebFonts(): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return;
  if (document.getElementById('geist-font-faces')) return;
  // Metro resolves asset ids only through require().
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const latin = Asset.fromModule(require('../../assets/fonts/geist-latin-wght-normal.woff2')).uri;
  const latinExt = Asset.fromModule(
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../assets/fonts/geist-latin-ext-wght-normal.woff2')
  ).uri;
  const style = document.createElement('style');
  style.id = 'geist-font-faces';
  style.textContent =
    face(latinExt, LATIN_EXT_RANGE) +
    face(latin, LATIN_RANGE) +
    `#root :where(div,span,input,textarea,button):not([class*="r-fontFamily"]){font-family:${FONT_FAMILY};}`;
  document.head.appendChild(style);
}

/** Web only: Expo's generated page has no lang and a generic title, so screen readers pick the wrong voice. */
export function installWebDocument(): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return;
  document.documentElement.lang = 'sr';
  document.title = 'Ugostiteljski POS - Vlasnik';
}
