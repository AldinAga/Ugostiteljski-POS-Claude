/**
 * Whether this bundle is the one the site gateway serves at <gateway origin>/kuhinja/.
 *
 * In that mode the gateway answers both its own routes and, as a reverse proxy, the cloud API
 * (/api/backend/*) and the kitchen WebSocket (/ws/kds) on ONE origin, so nothing is cross-origin.
 * The screen has no staff session: it is a paired terminal and every request carries its device
 * credential. It is a function, not a constant, so a test can switch the mode per case; in a
 * build the bundler inlines the value either way.
 */
export function servedByGateway(): boolean {
  return import.meta.env.VITE_SERVED_BY_GATEWAY === '1';
}

/** Path prefix the bundle is served under: '' at the root, '/kuhinja' behind the gateway. */
export function appBasePath(): string {
  return (import.meta.env.BASE_URL ?? '/').replace(/\/+$/, '');
}

/** A router path ('/login') as the browser must be sent to it with a full navigation. */
export function appPath(route: string): string {
  return `${appBasePath()}${route}`;
}
