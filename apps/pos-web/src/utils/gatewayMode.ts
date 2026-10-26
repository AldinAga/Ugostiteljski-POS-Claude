/**
 * Whether this bundle is the one the site gateway serves at <gateway origin>/kasa/.
 *
 * In that mode the gateway answers both its own routes and, as a reverse proxy, the cloud API
 * (/api/backend/*) on ONE origin, so nothing is cross-origin and the terminal's credential rides
 * on the proxied cloud calls too. It is a function, not a constant, so a test can switch the mode
 * per case; in a build the bundler inlines the value either way.
 *
 * Lives in its own module (not utils/config.ts) so code that only needs the mode does not pull
 * in the whole config object, which several tests replace.
 */
export function servedByGateway(): boolean {
  return import.meta.env.VITE_SERVED_BY_GATEWAY === '1';
}

/** Path prefix the bundle is served under: '' at the root, '/kasa' behind the gateway. */
export function appBasePath(): string {
  return (import.meta.env.BASE_URL ?? '/').replace(/\/+$/, '');
}

/**
 * A stored same-origin asset path ('/menu/omlet.webp', as products.image_url keeps it) as the
 * browser must request it. Behind the gateway the bundle lives under /kasa/ and the gateway's
 * default-deny device auth answers 401 for anything at the root, while the same file is served
 * at /kasa/menu/omlet.webp; so a root-relative path gets the app base put in front. Absolute,
 * protocol-relative, data: and blob: URLs are left alone, and in the cloud-served build the base
 * is empty, so the path comes back unchanged.
 */
export function appAssetUrl(url: string): string {
  const base = appBasePath();
  if (!base || !url.startsWith('/') || url.startsWith('//')) return url;
  // Already under the base (a path stored with it): prefixing again would break it.
  if (url === base || url.startsWith(`${base}/`)) return url;
  return `${base}${url}`;
}

/** A router path ('/pairing') as the browser must be sent to it with a full navigation. */
export function appPath(route: string): string {
  return `${appBasePath()}${route}`;
}
