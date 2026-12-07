import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { GATEWAY_TOKENS_CSS } from './setup-page.js';

/**
 * The A6 sticker the installer's last step offers to print and stick on the gateway PC: the
 * address a till or kitchen screen opens, as text and as a QR.
 *
 * It takes only the LAN addresses and the hostname, so it cannot show the claim code or anything
 * from cloud-link.json: this page is public and a sticker hangs where guests can read it.
 * The QR is rendered here as inline SVG (no image route, no script needed to draw it). The print
 * button's script is a separate same-origin file because helmet's CSP (script-src 'self') blocks
 * inline scripts, the same as the setup page.
 */
export interface StickerPageOptions {
  lanUrls: () => string[];
  hostname: () => string;
}

export const NO_ADDRESS_TEXT =
  'Gateway trenutno ne vidi nijednu mrežnu adresu; priključite mrežu i osvežite stranu.';

// On screen it wears the gateway palette; on paper it is black on white, which every printer and
// every phone camera reads (a dark page would waste toner and lower the QR's contrast).
const STICKER_CSS = `${GATEWAY_TOKENS_CSS}
  @page { size: A6; margin: 6mm; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; font-family: var(--font); background: var(--bg); color: var(--text);
    display: grid; place-items: center; padding: 1.5rem 1rem; }
  .sticker { width: 100%; max-width: 360px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 16px; padding: 1.5rem 1.25rem; text-align: center; }
  h1 { margin: 0 0 1rem; font-size: 1.25rem; line-height: 1.3; }
  .url { margin: 0 0 1rem; font-family: var(--mono); font-size: 1.35rem; font-weight: 700;
    color: var(--accent-text); overflow-wrap: anywhere; }
  .qr { display: block; width: 62%; margin: 0 auto 1rem; background: #fff; border-radius: 8px; }
  .qr svg { display: block; width: 100%; height: auto; }
  .host { margin: 0 0 1.25rem; color: var(--text-2); font-size: .9rem; }
  .none { margin: 0 0 1.25rem; color: var(--warn); }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 10px; padding: .75rem 1.5rem;
    background: var(--accent); color: var(--on-accent); cursor: pointer; }
  button:hover { background: var(--accent-hover); }
  button:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  @media print {
    body { background: #fff; color: #000; min-height: 0; padding: 0; display: block; }
    .sticker { max-width: none; border: 0; padding: 0; background: #fff; }
    .url { color: #000; }
    .host { color: #333; }
    .no-print { display: none; }
  }
`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// The first address may be an operator-set GATEWAY_PUBLIC_URL, and this page is unauthenticated:
// only scheme+host+port is printed and encoded, never userinfo, a path, a query or a fragment.
// An entry that is not an http(s) URL is skipped rather than printed raw.
function originOf(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}/`;
  } catch {
    return null;
  }
}

async function renderStickerHtml(urls: string[], hostname: string): Promise<string> {
  const url = urls.map(originOf).find((origin) => origin !== null);
  let body: string;
  if (url) {
    const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M' });
    body = `<h1>Kasa i kuhinja: otvorite ovu adresu</h1>
    <p class="url">${escapeHtml(url)}</p>
    <div class="qr" role="img" aria-label="QR kod adrese ${escapeHtml(url)}">${svg}</div>`;
  } else {
    body = `<h1>Kasa i kuhinja</h1>
    <p class="none" role="status">${NO_ADDRESS_TEXT}</p>`;
  }
  return `<!doctype html>
<html lang="sr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nalepnica</title>
<style>
${STICKER_CSS}</style>
</head>
<body>
<main class="sticker">
    ${body}
    <p class="host">Računar: ${escapeHtml(hostname)}</p>
    <button id="print" type="button" class="no-print">Odštampaj</button>
</main>
<script src="/nalepnica.js"></script>
</body>
</html>
`;
}

// Embedded as a string: no backticks, template placeholders or backslashes in it.
const STICKER_JS = `(function () {
  var button = document.getElementById('print');
  if (button) button.addEventListener('click', function () { window.print(); });
})();
`;

export function registerStickerPage(gateway: FastifyInstance, options: StickerPageOptions): void {
  gateway.get('/nalepnica', async (_request, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(await renderStickerHtml(options.lanUrls(), options.hostname()));
  });

  gateway.get('/nalepnica.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(STICKER_JS);
  });
}
