import { useEffect, useRef } from 'react';
import { useAuthStore } from '@/stores';
import { useCartStore } from '@/stores/cart';
import { useNotificationStore } from '@/stores/notifications';
import {
  announceGuestRequest,
  guestRequestToastKey,
  retractGuestRequest,
  useGuestRequestsStore,
  type GuestRequest,
} from '@/stores/guestRequests';
import { buildAuthMessage, openAuthenticatedWebSocket } from '@/utils/wsAuth';
import { proxiedWsUrl } from '@/utils/sessionAuth';

const RECONNECT_INTERVAL_MS = 5000;

interface OrderReadyPayload {
  orderId: string;
  orderNumber: number | string;
  locationId: string;
  tableId: string | null;
  tableDisplayName: string | null;
}

/** Connects the POS pickup notification subscription through the same-origin proxy. */
export function useOrderReadyNotifications(): void {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const resolveLocationId = useCartStore((state) => state.resolveLocationId);
  const addToast = useNotificationStore((state) => state.addToast);

  const wsRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedRef = useRef(false);
  const connectingRef = useRef(false);

  useEffect(() => {
    if (!isAuthenticated) return;
    stoppedRef.current = false;

    async function connect(): Promise<void> {
      if (stoppedRef.current || connectingRef.current) return;
      connectingRef.current = true;
      try {
        const locationId = await resolveLocationId();
        if (stoppedRef.current) return;

        const { socket: ws, ticket } = await openAuthenticatedWebSocket(proxiedWsUrl());
        if (stoppedRef.current) {
          ws.close();
          return;
        }
        wsRef.current = ws;

        ws.onopen = () => {
          useGuestRequestsStore.getState().setLive(true);
          ws.send(buildAuthMessage(ticket));
          ws.send(JSON.stringify({ type: 'order-ready:subscribe', payload: { locationId } }));
          // Same socket, independent subscription (KdsGateway ClientState).
          ws.send(JSON.stringify({ type: 'guest-requests:subscribe', payload: { locationId } }));
        };
        ws.onmessage = (event) => {
          try {
            const message = JSON.parse(event.data as string) as {
              type?: string;
              payload?: unknown;
            };
            if (message.type === 'guest-request:created') {
              const request = message.payload as GuestRequest;
              if (useGuestRequestsStore.getState().receiveCreated(request)) {
                announceGuestRequest(request);
              }
              return;
            }
            if (message.type === 'guest-request:acknowledged') {
              const request = message.payload as GuestRequest;
              retractGuestRequest(request.id, request);
              return;
            }
            if (message.type === 'guest-request:closed') {
              const id = (message.payload as GuestRequest).id;
              useGuestRequestsStore.getState().receiveClosed(id);
              useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(id));
              return;
            }
            if (message.type !== 'order:ready') return;
            const payload = (message.payload ?? {}) as Partial<OrderReadyPayload>;
            const where = payload.tableDisplayName ? `${payload.tableDisplayName} — ` : '';
            addToast(`${where}Porudžbina #${payload.orderNumber ?? ''} spremna za preuzimanje`);
          } catch {
            // Ignore malformed server frames.
          }
        };
        ws.onclose = () => {
          useGuestRequestsStore.getState().setLive(false);
          wsRef.current = null;
          if (!stoppedRef.current) timerRef.current = setTimeout(connect, RECONNECT_INTERVAL_MS);
        };
        ws.onerror = () => ws.close();
      } catch {
        // Location, ticket, and socket failures all enter the same backoff.
        if (!stoppedRef.current) timerRef.current = setTimeout(connect, RECONNECT_INTERVAL_MS);
      } finally {
        connectingRef.current = false;
      }
    }

    void connect();
    return () => {
      stoppedRef.current = true;
      connectingRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      wsRef.current?.close();
      wsRef.current = null;
      useGuestRequestsStore.getState().setLive(false);
    };
  }, [isAuthenticated, resolveLocationId, addToast]);
}
