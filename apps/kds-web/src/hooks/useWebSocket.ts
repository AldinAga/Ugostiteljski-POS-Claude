import { useEffect, useRef, useCallback } from 'react';
import { useKDSStore } from '@/stores/kdsStore';
import { logger } from '@/utils/logger';
import { buildAuthMessage, openAuthenticatedWebSocket, openLocalWebSocket } from '@/utils/wsAuth';
import { isConnectionOutage } from '@/utils/deviceRejected';
import { servedByGateway } from '@/utils/gatewayMode';
import { fetchWsTicket } from '@/utils/sessionAuth';

interface UseWebSocketOptions {
  url: string;
  reconnectInterval?: number;
  onOpen?: () => void;
}

const MAX_RECONNECT_DELAY_MS = 30_000;
const JITTER_RATIO = 0.15;
// While on the gateway's local socket, how often the cloud is tried again (T-044).
export const LOCAL_CLOUD_RETRY_MS = 30_000;

/**
 * KDS WebSocket transport with single-flight ticket fetch and reconnect.
 *
 * "Connected" means the CLOUD accepted the socket, not that the gateway completed the upgrade:
 * KdsGateway has no auth ack, so the first frame it sends (the `board:sync` answer to the
 * `board:subscribe` that onOpen sends) is the proof. Marking the board live on `open` showed
 * "Uživo" for a socket that was about to be closed. For the same reason the backoff is only reset
 * by that first frame, so a socket that dies right after opening keeps backing off.
 *
 * There is no attempt limit: a kitchen screen is left on for a whole shift, and one that gave up
 * after a long outage stayed offline until somebody reloaded it. The delay is capped instead.
 */
export function useWebSocket(options: UseWebSocketOptions) {
  const { url, reconnectInterval = Number(import.meta.env.VITE_WS_RECONNECT_INTERVAL) || 3000 } =
    options;

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectingRef = useRef(false);
  const stoppedRef = useRef(false);
  const generationRef = useRef(0);
  const cloudRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearCloudRetry = useCallback(() => {
    if (cloudRetryTimerRef.current) clearTimeout(cloudRetryTimerRef.current);
    cloudRetryTimerRef.current = null;
  }, []);
  const onOpenRef = useRef(options.onOpen);
  onOpenRef.current = options.onOpen;

  const { setConnected, setWsConnected } = useKDSStore();

  const connect = useCallback(async () => {
    if (
      stoppedRef.current ||
      connectingRef.current ||
      wsRef.current?.readyState === WebSocket.OPEN
    ) {
      return;
    }

    const scheduleReconnect = () => {
      if (stoppedRef.current || reconnectTimerRef.current) return;

      const attempt = reconnectAttemptsRef.current;
      const backoff = Math.min(reconnectInterval * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
      const jitter = backoff * (1 + (Math.random() * 2 - 1) * JITTER_RATIO);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        // Capped so 2 ** attempt cannot grow without bound over a long outage.
        reconnectAttemptsRef.current = Math.min(reconnectAttemptsRef.current + 1, 30);
        void connect();
      }, jitter);
    };

    // On the local socket the cloud is tried again every LOCAL_CLOUD_RETRY_MS; once a ticket comes
    // back the local socket is dropped and the normal connect (cloud first) takes over.
    const scheduleCloudRetry = (local: WebSocket) => {
      clearCloudRetry();
      cloudRetryTimerRef.current = setTimeout(() => {
        cloudRetryTimerRef.current = null;
        void (async () => {
          try {
            await fetchWsTicket();
          } catch (error) {
            // Only a lost link keeps the local socket. A refusal (403, 423, 429...) or a screen
            // still being linked (TERMINAL_PENDING) is an answer from the cloud: carry on below, so
            // the normal connect reports it instead of the header staying on "Povezano (lokalno)".
            if (isConnectionOutage(error)) {
              if (wsRef.current === local) scheduleCloudRetry(local);
              return;
            }
          }
          if (stoppedRef.current || wsRef.current !== local) return;
          wsRef.current = null;
          local.onopen = local.onmessage = local.onerror = local.onclose = null;
          local.close();
          // The handlers are gone, so onclose will not clear the live flags: do it here, or the
          // header keeps saying "Povezano (lokalno)" for a socket that no longer exists.
          setConnected(false);
          setWsConnected(false);
          void connect();
        })();
      }, LOCAL_CLOUD_RETRY_MS);
    };

    connectingRef.current = true;
    const generation = generationRef.current;
    try {
      let local = false;
      let opened: { socket: WebSocket; ticket: string };
      try {
        opened = await openAuthenticatedWebSocket(url);
      } catch (error) {
        // Behind the gateway a lost cloud link must not take the live screen with it: the gateway's
        // own socket carries the local board. Any other failure keeps the plain backoff.
        if (!servedByGateway() || !isConnectionOutage(error)) throw error;
        opened = await openLocalWebSocket(url);
        local = true;
      }
      const { socket: ws, ticket } = opened;
      // A cleanup + re-run (StrictMode, url change) while the ticket was in flight flips
      // stoppedRef back to false, so it alone cannot tell this fetch is stale: it would install
      // a second live socket next to the new one and double every board message.
      if (stoppedRef.current || generation !== generationRef.current) {
        ws.close();
        return;
      }

      wsRef.current = ws;
      let answered = false;
      ws.onopen = () => {
        ws.send(buildAuthMessage(ticket));
        logger.info('WS otvoren, čeka se odgovor servera');
        onOpenRef.current?.();
      };
      ws.onmessage = (event) => {
        if (!answered) {
          answered = true;
          logger.info('WS povezan');
          setConnected(true);
          setWsConnected(true, local);
          reconnectAttemptsRef.current = 0;
          if (local) scheduleCloudRetry(ws);
        }
        try {
          const message = JSON.parse(event.data as string) as { type: string; payload: unknown };
          window.dispatchEvent(new CustomEvent('kds:ws-message', { detail: message }));
        } catch (error) {
          console.error('[KDS WS] Failed to parse message:', error);
        }
      };
      ws.onclose = () => {
        clearCloudRetry();
        if (wsRef.current === ws) wsRef.current = null;
        setConnected(false);
        setWsConnected(false);
        scheduleReconnect();
      };
      ws.onerror = (error) => {
        console.error('[KDS WS] Error:', error);
        ws.close();
      };
    } catch (error) {
      // Ticket issuance and socket construction use the socket backoff too.
      console.error('[KDS WS] Connection failed:', error);
      if (generation !== generationRef.current) return; // superseded; the new connect owns state
      setConnected(false);
      setWsConnected(false);
      scheduleReconnect();
    } finally {
      connectingRef.current = false;
    }
  }, [url, reconnectInterval, setConnected, setWsConnected, clearCloudRetry]);

  const disconnect = useCallback(() => {
    stoppedRef.current = true;
    generationRef.current += 1;
    connectingRef.current = false;
    clearCloudRetry();
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    // A browser fires `close` only after the closing handshake, which on a dying link can land
    // after a remount's socket is live: detach first so it cannot mark that socket down.
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws.close();
    setConnected(false);
    setWsConnected(false);
  }, [setConnected, setWsConnected, clearCloudRetry]);

  const send = useCallback((type: string, payload?: unknown) => {
    if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
    wsRef.current.send(JSON.stringify({ type, payload }));
    return true;
  }, []);

  useEffect(() => {
    stoppedRef.current = false;
    reconnectAttemptsRef.current = 0;
    void connect();
    return disconnect;
  }, [connect, disconnect]);

  return { send };
}
