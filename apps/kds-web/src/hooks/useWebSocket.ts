import { useEffect, useRef, useCallback } from "react";
import { useKDSStore } from "@/stores/kdsStore";
import { useAuthStore } from "@/stores/authStore";
import { logger } from "@/utils/logger";

interface UseWebSocketOptions {
  url: string;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
}

/**
 * Upravlja WebSocket vezom: povezivanje, auto-reconnect i dispečiranje
 * primljenih poruka kao DOM `kds:ws-message` događaja (događaj nosi parsed
 * `{ type, payload }`). Ovako su useBoardSync i ostali slojevi odvojeni od
 * transporta i mogu reagovati na iste poruke.
 */
export function useWebSocket(options: UseWebSocketOptions) {
  const {
    url,
    reconnectInterval = Number(import.meta.env.VITE_WS_RECONNECT_INTERVAL) || 3000,
    maxReconnectAttempts = Number(import.meta.env.VITE_WS_MAX_RECONNECT_ATTEMPTS) || 10,
  } = options;

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { setConnected } = useKDSStore();

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      return;
    }

    try {
      const token = useAuthStore.getState().token;
      const wsUrl = token ? `${url}?token=${token}` : url;
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        logger.info("WS povezan");
        setConnected(true);
        reconnectAttemptsRef.current = 0;
      };

      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data as string) as {
            type: string;
            payload: unknown;
          };
          window.dispatchEvent(
            new CustomEvent("kds:ws-message", { detail: message })
          );
        } catch (err) {
          console.error("[KDS WS] Failed to parse message:", err);
        }
      };

      ws.onclose = () => {
        console.log("[KDS WS] Disconnected");
        setConnected(false);

        // Pokušaj ponovno sa eksponencijalnim backoff-om.
        if (reconnectAttemptsRef.current < maxReconnectAttempts) {
          reconnectTimerRef.current = setTimeout(() => {
            reconnectAttemptsRef.current += 1;
            connect();
          }, reconnectInterval * Math.min(reconnectAttemptsRef.current + 1, 5));
        }
      };

      ws.onerror = (error) => {
        console.error("[KDS WS] Error:", error);
        ws.close();
      };

      wsRef.current = ws;
    } catch (err) {
      console.error("[KDS WS] Connection failed:", err);
    }
  }, [url, reconnectInterval, maxReconnectAttempts, setConnected]);

  const disconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }

    reconnectAttemptsRef.current = maxReconnectAttempts; // Spreči reconnect
  }, [maxReconnectAttempts]);

  const send = useCallback((type: string, payload: unknown) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type, payload }));
    }
  }, []);

  useEffect(() => {
    connect();
    return disconnect;
  }, [connect, disconnect]);

  return { send };
}
