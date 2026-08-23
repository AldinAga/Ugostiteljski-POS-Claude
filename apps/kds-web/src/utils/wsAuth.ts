/**
 * WebSocket authentication strategy — shared by every WS client in this app, and kept
 * deliberately identical to apps/pos-web/src/utils/wsAuth.ts so the two front-ends migrate
 * together.
 *
 * THE PROBLEM
 * Browsers cannot set custom headers on a WebSocket handshake, so the token has historically
 * been passed as `?token=<jwt>` on the upgrade URL. Any reverse proxy / load balancer /
 * gateway that logs request URLs then persists a live bearer token in plaintext in its access
 * log — a credential leak with no expiry-shortening mitigation available to us.
 *
 * THE FIX (two halves, only one of which lives in this repo's front-ends)
 *   1. client (here): send the token in a post-connect `{ type: 'auth', payload: { token } }`
 *      frame instead of on the URL.
 *   2. server (apps/cloud-api/src/modules/kds/kds.gateway.ts, NOT owned by this change):
 *      accept an unauthenticated upgrade, hold the socket in an "unauthenticated" state with
 *      a short timeout, authenticate on the `auth` frame, and close 1008 if it never arrives
 *      or is invalid. Today `KdsGateway.handleConnection()` rejects any upgrade whose query
 *      string has no valid token, and `KdsGateway.extractToken()` reads ONLY the query param.
 *
 * Until half 2 ships, dropping the query param would simply break authentication, so the
 * default mode stays `query`. The `auth` frame is sent in BOTH modes: KdsGateway ignores
 * unknown message types (see its onMessage), so it is a harmless no-op today and the whole
 * migration becomes a single env-var flip (`VITE_WS_AUTH_MODE=message`) once the server side
 * lands — no front-end release required.
 */

export type WsAuthMode = 'query' | 'message';

export const WS_AUTH_MODE: WsAuthMode =
  (import.meta.env.VITE_WS_AUTH_MODE as WsAuthMode | undefined) === 'message' ? 'message' : 'query';

/**
 * Builds the WebSocket handshake URL. In `message` mode the token is NOT appended, so it
 * never reaches a proxy access log.
 */
export function buildWsUrl(
  baseUrl: string,
  token: string | null,
  mode: WsAuthMode = WS_AUTH_MODE
): string {
  if (!token || mode === 'message') return baseUrl;
  return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

/** The post-connect auth frame. Must be the FIRST frame sent on the socket. */
export function buildAuthMessage(token: string): string {
  return JSON.stringify({ type: 'auth', payload: { token } });
}
