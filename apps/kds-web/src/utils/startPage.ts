import { appBasePath } from '@/utils/gatewayMode';

/**
 * Handing the kitchen screen's identity to the cloud start page (apps/admin-web/app/uredjaj).
 *
 * That page is the one stable https address every device opens; it stores the gateway's LAN
 * address and locator token and, on later visits, asks the cloud where the gateway is now. After
 * a screen pairs on the gateway origin it passes both back as `#sacuvaj=<base64url JSON>`. The
 * fragment never reaches a server. The address includes the app path (`/kuhinja/`), or the start
 * page would send the kitchen screen to the till.
 */

/**
 * Mirrors the start page's own guard (and the cloud's `normalizeLanUrl`): http or https, no
 * credentials, host a private IPv4 or `name.local`. Anything else would be refused there, so it
 * is not sent: `localhost` and dotless or `.lan` names are NOT accepted. Keep the three in step.
 */
export function isLanGatewayUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((n) => n > 255)) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^[a-z0-9-]+\.local$/.test(host);
}

function base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface HandbackInput {
  startPageUrl: string;
  /** The gateway origin WITH the app path, e.g. http://192.168.1.50:3100/kuhinja/. */
  gatewayUrl: string;
  locatorToken: string | undefined;
}

/** The start-page URL to navigate to, or null when there is nothing the page would accept. */
export function buildHandbackUrl(input: HandbackInput): string | null;
/** Convenience: the current page's gateway address and the configured start page. */
export function buildHandbackUrl(locatorToken: string | undefined): string | null;
export function buildHandbackUrl(arg: HandbackInput | string | undefined): string | null {
  const input: HandbackInput =
    typeof arg === 'object'
      ? arg
      : {
          startPageUrl: import.meta.env.VITE_START_PAGE_URL || '',
          gatewayUrl: `${window.location.origin}${appBasePath()}/`,
          locatorToken: arg,
        };
  if (!input.startPageUrl || !input.locatorToken) return null;
  if (!isLanGatewayUrl(input.gatewayUrl)) return null;
  let target: URL;
  try {
    target = new URL(input.startPageUrl);
  } catch {
    return null;
  }
  const payload = base64Url(
    JSON.stringify({ gatewayUrl: input.gatewayUrl, locatorToken: input.locatorToken })
  );
  return `${target.origin}${target.pathname}${target.search}#sacuvaj=${payload}`;
}

/** A full navigation (the start page is another origin); a seam so a test can observe it. */
export function goToStartPage(url: string): void {
  window.location.assign(url);
}
