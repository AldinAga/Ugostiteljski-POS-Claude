import { fetchGatewayWsTicket, fetchWsTicket } from './sessionAuth';
import { servedByGateway } from './gatewayMode';

export type WsAuthMode = 'query' | 'message';

/**
 * Both apps fetch a fresh, 30-second, single-use WS ticket for every socket
 * attempt. Message mode keeps even that short-lived credential out of proxy
 * access logs; query mode remains an explicit rollback lever for gateways
 * that do not support the existing first-frame auth envelope.
 */
export const WS_AUTH_MODE: WsAuthMode =
  (import.meta.env.VITE_WS_AUTH_MODE as WsAuthMode | undefined) === 'query' ? 'query' : 'message';

export function buildWsUrl(
  baseUrl: string,
  ticket: string | null,
  mode: WsAuthMode = WS_AUTH_MODE
): string {
  if (!ticket || mode === 'message') return baseUrl;
  return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(ticket)}`;
}

/** The auth frame must be the first frame sent after the socket opens. */
export function buildAuthMessage(ticket: string): string {
  return JSON.stringify({ type: 'auth', payload: { token: ticket } });
}

/**
 * The gateway's own kitchen socket (T-044), for when the cloud ticket cannot be had: gateway
 * ticket only, nothing from the cloud. The address is the proxied one with its path swapped.
 */
export async function openLocalWebSocket(
  baseUrl: string
): Promise<{ socket: WebSocket; ticket: string }> {
  const ticket = await fetchGatewayWsTicket();
  const local = baseUrl.replace(/\/ws\/kds(?=$|\?)/, '/ws/kds-local');
  const address = `${local}${local.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
  return { socket: new WebSocket(address), ticket };
}

/** Fetch a fresh single-use ticket before constructing each socket attempt. */
export async function openAuthenticatedWebSocket(
  baseUrl: string
): Promise<{ socket: WebSocket; ticket: string }> {
  const ticket = await fetchWsTicket();
  // Fetched last so the 30 seconds it lives for start as late as possible.
  const address = servedByGateway()
    ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(await fetchGatewayWsTicket())}`
    : baseUrl;
  return { socket: new WebSocket(buildWsUrl(address, ticket)), ticket };
}
