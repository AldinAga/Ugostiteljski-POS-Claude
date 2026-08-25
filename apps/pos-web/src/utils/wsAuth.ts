/**
 * WebSocket authentication strategy — shared by every WS client in this app, and kept
 * deliberately identical to apps/kds-web/src/utils/wsAuth.ts so the two front-ends stay in
 * lockstep.
 *
 * THE PROBLEM
 * Browsers cannot set custom headers on a WebSocket handshake, so the token was historically
 * passed as `?token=<jwt>` on the upgrade URL. Any reverse proxy / load balancer / gateway
 * that logs request URLs then persists a live bearer token in plaintext in its access log —
 * a credential leak with no expiry-shortening mitigation available to us. cloud-api's own log
 * redaction had to grow a value-shaped rule purely to scrub `GET /ws/kds?token=eyJ…` out of
 * its access log; that is a bandage over this, not a fix for it.
 *
 * THE FIX — both halves have now shipped
 *   1. client (here): send the token in a post-connect `{ type: 'auth', payload: { token } }`
 *      frame instead of on the URL. This is the DEFAULT.
 *   2. server (apps/cloud-api/src/modules/kds/kds.gateway.ts): `handleConnection()` accepts a
 *      tokenless upgrade and parks the socket in `pending` — it is NOT in `clients`, which is
 *      what every broadcast iterates, so it can neither subscribe nor receive anything — then
 *      authenticates on the `auth` frame. An invalid token, or no frame within
 *      `KDS_WS_AUTH_TIMEOUT_MS`, closes 1008.
 *
 * WHY `query` STILL EXISTS
 * Not for the current server's benefit: the gateway handles both modes, and its own comment
 * says mode 1 can be deleted once both front-ends flip. It survives here as a rollback lever.
 * These are Vite BUILD-time env vars, so nothing here can be toggled at runtime — and against
 * a gateway older than the server-side change, a tokenless upgrade is rejected 1008 on the
 * spot (see the pre-change `handleConnection`, which closed whenever the query token failed to
 * decode). That fails fast rather than hanging, but it fails total: kds-web burns its 10
 * reconnect attempts and then stops trying (REST polling in useBoardSync carries the board),
 * and pos-web reconnect-loops forever while silently delivering no "order ready" toasts.
 * During a rolling deploy, or a cloud-api rollback, `VITE_WS_AUTH_MODE=query` is the way back
 * without a code change. Delete this mode only after cloud-api deletes its own mode 1.
 *
 * The `auth` frame is sent in BOTH modes — the gateway treats it as a deliberate no-op on an
 * already-authenticated (query-mode) socket — so the modes differ only in whether the
 * credential ALSO lands on the URL.
 */

export type WsAuthMode = 'query' | 'message';

/**
 * Defaults to `message`. Only an explicit `VITE_WS_AUTH_MODE=query` opts back into putting the
 * credential on the handshake URL; any other value (including unset or a typo) gets the safe
 * mode rather than the leaky one.
 */
export const WS_AUTH_MODE: WsAuthMode =
  (import.meta.env.VITE_WS_AUTH_MODE as WsAuthMode | undefined) === 'query' ? 'query' : 'message';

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
