import { useEffect, useRef, useCallback } from "react";
import { useKDSStore } from "@/stores/kdsStore";
import { useAuthStore } from "@/stores/authStore";
import { logger } from "@/utils/logger";
import { buildAuthMessage, buildWsUrl } from "@/utils/wsAuth";

interface UseWebSocketOptions {
  url: string;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
  /**
   * Called every time the socket successfully opens, including reconnects.
   * Used by useBoardSync to (re)send `board:subscribe` so a reconnecting
   * client always recovers a full authoritative snapshot rather than
   * relying on deltas it may have missed while disconnected (FAZA 3 §68).
   */
  onOpen?: () => void;
}

const MAX_RECONNECT_DELAY_MS = 30_000;
/** +/- jitter applied to each computed backoff delay, to avoid a thundering herd of KDS screens reconnecting in lockstep. */
const JITTER_RATIO = 0.15;

/**
 * Upravlja WebSocket vezom: povezivanje, auto-reconnect sa eksponencijalnim
 * backoff-om (+ jitter, kapirano na MAX_RECONNECT_DELAY_MS) i dispečiranje
 * primljenih poruka kao DOM `kds:ws-message` događaja (događaj nosi parsed
 * `{ type, payload }`). Ovako su useBoardSync i ostali slojevi odvojeni od
 * transporta i mogu reagovati na iste poruke.
 *
 * REST polling (useBoardSync) ostaje aktivan nezavisno od ovog hook-a —
 * WS je primarni kanal, polling je uvek-prisutna sigurnosna mreža koja
 * preuzima ulogu čim `wsConnected` padne na false.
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
  const onOpenRef = useRef(options.onOpen);
  onOpenRef.current = options.onOpen;

  const { setConnected, setWsConnected } = useKDSStore();

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      return;
    }

    try {
      // Token handling lives in utils/wsAuth so kds-web and pos-web stay in lockstep — see
      // that file for why the token is still on the URL by default and what cloud-api's
      // KdsGateway must change before VITE_WS_AUTH_MODE=message can be turned on.
      const token = useAuthStore.getState().token;
      const ws = new WebSocket(buildWsUrl(url, token));

      ws.onopen = () => {
        // Auth frame first, before onOpen re-sends board:subscribe.
        if (token) ws.send(buildAuthMessage(token));
        logger.info("WS povezan");
        setConnected(true);
        setWsConnected(true);
        reconnectAttemptsRef.current = 0;
        onOpenRef.current?.();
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
        setWsConnected(false);

        // Eksponencijalni backoff sa jitter-om: reconnectInterval * 2^attempt,
        // kapirano na MAX_RECONNECT_DELAY_MS. REST polling (useBoardSync)
        // u međuvremenu preuzima ulogu primarnog kanala.
        if (reconnectAttemptsRef.current < maxReconnectAttempts) {
          const attempt = reconnectAttemptsRef.current;
          const backoff = Math.min(reconnectInterval * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
          const jitter = backoff * (1 + (Math.random() * 2 - 1) * JITTER_RATIO);
          reconnectTimerRef.current = setTimeout(() => {
            reconnectAttemptsRef.current += 1;
            connect();
          }, jitter);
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
  }, [url, reconnectInterval, maxReconnectAttempts, setConnected, setWsConnected]);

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

  const send = useCallback((type: string, payload?: unknown) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type, payload }));
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    connect();
    return disconnect;
  }, [connect, disconnect]);

  return { send };
}
