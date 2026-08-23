import { useEffect, useRef } from 'react';
import { useAuthStore } from '@/stores';
import { useCartStore } from '@/stores/cart';
import { useNotificationStore } from '@/stores/notifications';
import { config } from '@/utils/config';
import { buildAuthMessage, buildWsUrl } from '@/utils/wsAuth';

const RECONNECT_INTERVAL_MS = 5000;

interface OrderReadyPayload {
  orderId: string;
  orderNumber: number | string;
  locationId: string;
  tableId: string | null;
  tableDisplayName: string | null;
}

/**
 * Minimal WS client for the KDS "order ready for pickup" notification (FAZA 3
 * §55-56). Reuses cloud-api's existing KdsGateway (`/ws/kds`, see
 * apps/cloud-api/src/modules/kds/kds.gateway.ts) via a dedicated
 * `order-ready:subscribe` message — deliberately NOT the full board protocol
 * (`board:subscribe`) kds-web uses; this is a single-purpose subscription for
 * a single event type, not a KDS board client.
 *
 * Chose WebSocket over polling because the infrastructure already exists
 * (KdsGateway/KdsEventsService), the payload is tiny/event-shaped rather than
 * a resource to page through, and it avoids a POS terminal hammering a new
 * `GET /kds/expo`-derived endpoint every few seconds just to catch a rare
 * "ready" transition. If pos-web later needs a broader WS surface, this hook
 * should fold into it — for now it is intentionally standalone.
 */
export function useOrderReadyNotifications(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const resolveLocationId = useCartStore((s) => s.resolveLocationId);
  const addToast = useNotificationStore((s) => s.addToast);

  const wsRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedRef = useRef(false);

  useEffect(() => {
    if (!isAuthenticated || !config.ws.url) return;

    stoppedRef.current = false;

    async function connect() {
      if (stoppedRef.current) return;

      let locationId: string;
      try {
        locationId = await resolveLocationId();
      } catch {
        // No location resolved yet — retry later rather than giving up.
        timerRef.current = setTimeout(connect, RECONNECT_INTERVAL_MS);
        return;
      }
      if (stoppedRef.current) return;

      // Token handling lives in utils/wsAuth so pos-web and kds-web stay in lockstep — see
      // that file for why the token is still on the URL by default and what cloud-api's
      // KdsGateway must change before VITE_WS_AUTH_MODE=message can be turned on.
      const token = localStorage.getItem('auth_token');
      const ws = new WebSocket(buildWsUrl(config.ws.url, token));
      wsRef.current = ws;

      ws.onopen = () => {
        // Auth frame first, before any subscription.
        if (token) ws.send(buildAuthMessage(token));
        ws.send(JSON.stringify({ type: 'order-ready:subscribe', payload: { locationId } }));
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as { type?: string; payload?: unknown };
          if (msg.type !== 'order:ready') return;
          const payload = (msg.payload ?? {}) as Partial<OrderReadyPayload>;
          const where = payload.tableDisplayName ? `${payload.tableDisplayName} — ` : '';
          addToast(`${where}Porudžbina #${payload.orderNumber ?? ''} spremna za preuzimanje`);
        } catch {
          /* malformed message — ignore */
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (!stoppedRef.current) {
          timerRef.current = setTimeout(connect, RECONNECT_INTERVAL_MS);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    void connect();

    return () => {
      stoppedRef.current = true;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [isAuthenticated, resolveLocationId, addToast]);
}
