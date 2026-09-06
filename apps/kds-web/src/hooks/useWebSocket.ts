import { useEffect, useRef, useCallback } from 'react';
import { useKDSStore } from '@/stores/kdsStore';
import { logger } from '@/utils/logger';
import { buildAuthMessage, openAuthenticatedWebSocket } from '@/utils/wsAuth';

interface UseWebSocketOptions {
  url: string;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
  onOpen?: () => void;
}

const MAX_RECONNECT_DELAY_MS = 30_000;
const JITTER_RATIO = 0.15;

/** KDS WebSocket transport with single-flight ticket fetch + reconnect attempts. */
export function useWebSocket(options: UseWebSocketOptions) {
  const {
    url,
    reconnectInterval = Number(import.meta.env.VITE_WS_RECONNECT_INTERVAL) || 3000,
    maxReconnectAttempts = Number(import.meta.env.VITE_WS_MAX_RECONNECT_ATTEMPTS) || 10,
  } = options;

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectingRef = useRef(false);
  const stoppedRef = useRef(false);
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
      if (reconnectAttemptsRef.current >= maxReconnectAttempts) return;

      const attempt = reconnectAttemptsRef.current;
      const backoff = Math.min(reconnectInterval * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
      const jitter = backoff * (1 + (Math.random() * 2 - 1) * JITTER_RATIO);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        reconnectAttemptsRef.current += 1;
        void connect();
      }, jitter);
    };

    connectingRef.current = true;
    try {
      const { socket: ws, ticket } = await openAuthenticatedWebSocket(url);
      if (stoppedRef.current) {
        ws.close();
        return;
      }

      wsRef.current = ws;
      ws.onopen = () => {
        ws.send(buildAuthMessage(ticket));
        logger.info('WS povezan');
        setConnected(true);
        setWsConnected(true);
        reconnectAttemptsRef.current = 0;
        onOpenRef.current?.();
      };
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data as string) as { type: string; payload: unknown };
          window.dispatchEvent(new CustomEvent('kds:ws-message', { detail: message }));
        } catch (error) {
          console.error('[KDS WS] Failed to parse message:', error);
        }
      };
      ws.onclose = () => {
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
      setConnected(false);
      setWsConnected(false);
      scheduleReconnect();
    } finally {
      connectingRef.current = false;
    }
  }, [url, reconnectInterval, maxReconnectAttempts, setConnected, setWsConnected]);

  const disconnect = useCallback(() => {
    stoppedRef.current = true;
    connectingRef.current = false;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    ws?.close();
  }, []);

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
