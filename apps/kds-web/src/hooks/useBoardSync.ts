import { useCallback, useEffect, useRef } from "react";
import { useKDSStore } from "@/stores/kdsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useWebSocket } from "@/hooks/useWebSocket";
import { useInterval } from "@/hooks/useInterval";
import { boardApi } from "@/api/endpoints";
import { WS_MESSAGE_TYPES } from "@/utils/constants";
import { logger } from "@/utils/logger";
import { playNewOrderSound, playAlertSound } from "@/utils/sound";
import { BoardResponse } from "@/types/kds";

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:3001/ws";

/**
 * Sinkronizuje KDS board za trenutnu stanicu.
 * - WebSocket za live update (board:sync), kad je dostupan.
 * - Polling kao sigurnosna mreža i fallback kad WS nije spojen.
 * - Zvučni signal za pridošle narudžbe (ako je uključen u postavkama).
 */
export function useBoardSync(): void {
  const stationId = useKDSStore((s) => s.stationId);
  const locationId = useKDSStore((s) => s.locationId);
  const setBoard = useKDSStore((s) => s.setBoard);
  const setError = useKDSStore((s) => s.setError);
  const autoRefreshInterval = useSettingsStore((s) => s.autoRefreshInterval);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);

  useWebSocket({ url: WS_URL });

  const active = !!stationId && !!locationId;
  const stationIdRef = useRef(stationId);
  const locationIdRef = useRef(locationId);
  stationIdRef.current = stationId;
  locationIdRef.current = locationId;
  const setBoardRef = useRef(setBoard);
  setBoardRef.current = setBoard;
  const setErrorRef = useRef(setError);
  setErrorRef.current = setError;
  const soundRef = useRef(soundEnabled);
  soundRef.current = soundEnabled;

  const fetchBoard = useCallback(async () => {
    const sid = stationIdRef.current;
    const lid = locationIdRef.current;
    if (!sid || !lid) return;
    try {
      const board = await boardApi.get(lid, sid);
      setBoardRef.current(board);
    } catch (err) {
      logger.warn("Učitavanje board-a nije uspjelo", err);
      setErrorRef.current("Nije moguće učitati narudžbe. Pokušavamo ponovno…");
    }
  }, []);

  // Polling fallback + sigurnosna mreža.
  useInterval(() => {
    if (active) void fetchBoard();
  }, active ? autoRefreshInterval : null);

  // Inicijalno učitavanje pri promjeni stanice.
  useEffect(() => {
    if (active) void fetchBoard();
  }, [active, fetchBoard, stationId, locationId]);

  // Reaguj na WS poruke i lokalne board promjene.
  useEffect(() => {
    let refetchTimer: ReturnType<typeof setTimeout> | null = null;

    const onWsMessage = (e: Event) => {
      const detail = (e as CustomEvent<{ type: string; payload: unknown }>).detail;
      if (!detail) return;
      switch (detail.type) {
        case WS_MESSAGE_TYPES.BOARD_SYNC:
        case WS_MESSAGE_TYPES.ORDERS_SYNC:
          setBoardRef.current(detail.payload as BoardResponse);
          break;
        case WS_MESSAGE_TYPES.ORDER_UPDATED:
        case WS_MESSAGE_TYPES.ORDER_REMOVED:
          // Board se promijenio → osvježi (debounce-ano).
          if (refetchTimer) clearTimeout(refetchTimer);
          refetchTimer = setTimeout(() => void fetchBoard(), 300);
          break;
        default:
          break;
      }
    };

    const onBoardChanged = (e: Event) => {
      const { incoming } = (e as CustomEvent<{ incoming: unknown[] }>).detail;
      if (incoming.length > 0 && soundRef.current) {
        playNewOrderSound();
      } else if (incoming.length > 0) {
        playAlertSound();
      }
    };

    window.addEventListener("kds:ws-message", onWsMessage);
    window.addEventListener("kds:board-changed", onBoardChanged);
    return () => {
      window.removeEventListener("kds:ws-message", onWsMessage);
      window.removeEventListener("kds:board-changed", onBoardChanged);
      if (refetchTimer) clearTimeout(refetchTimer);
    };
  }, [fetchBoard]);
}
