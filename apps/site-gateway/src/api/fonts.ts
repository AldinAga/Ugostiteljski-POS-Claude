/**
 * Keep the CSS and route URLs together so the gateway pages can load Geist offline.
 * @author Ald1n <https://ald1n.com>
 */
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';

const FONTS = [
  { url: '/fonts/geist-latin-wght-normal.woff2', file: 'geist-latin-wght-normal.woff2' },
  { url: '/fonts/geist-latin-ext-wght-normal.woff2', file: 'geist-latin-ext-wght-normal.woff2' },
] as const;

// Same unicode-range split as owner-mobile/pos-web: latin-ext carries Serbian č ć š ž đ.
const LATIN_RANGE =
  'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT_RANGE =
  'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF';

const face = (url: string, range: string) =>
  `@font-face { font-family: 'Geist'; font-style: normal; font-weight: 100 900; font-display: swap;
    src: url('${url}') format('woff2-variations'); unicode-range: ${range}; }`;

/** Included by GATEWAY_TOKENS_CSS; --font there already names Geist first, with the system fallback. */
export const GATEWAY_FONT_FACE_CSS = `
  ${face(FONTS[1].url, LATIN_EXT_RANGE)}
  ${face(FONTS[0].url, LATIN_RANGE)}`;

/**
 * A missing file is logged and its route skipped: the gateway also runs the till and the kitchen,
 * so a cosmetic asset must never stop it from starting. The pages then use the system fallback.
 */
export function registerFontRoutes(gateway: FastifyInstance): void {
  for (const { url, file } of FONTS) {
    let body: Buffer;
    try {
      body = readFileSync(new URL(`../assets/fonts/${file}`, import.meta.url));
    } catch (error) {
      gateway.log.warn({ file, err: error }, 'Geist font file missing; pages fall back to system fonts');
      continue;
    }
    gateway.get(url, async (_request, reply) =>
      reply
        .type('font/woff2')
        .header('cache-control', 'public, max-age=604800')
        .send(body)
    );
  }
}
