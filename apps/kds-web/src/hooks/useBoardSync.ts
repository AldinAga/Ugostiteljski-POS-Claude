import { useCallback, useEffect, useRef, useState } from 'react';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useWebSocket } from '@/hooks/useWebSocket';
import { useInterval } from '@/hooks/useInterval';
import { boardApi } from '@/api/endpoints';
import { WS_MESSAGE_TYPES } from '@/utils/constants';
import { logger } from '@/utils/logger';
import { proxiedWsUrl } from '@/utils/sessionAuth';
import { playNewOrderSound, installAudioUnlock } from '@/utils/sound';
import { cloudFailureMessage, isConnectionOutage } from '@/utils/deviceRejected';
import { BoardResponse } from '@/types/kds';
import {
  isGatewayLock,
  isHardLock,
  licenceLockOf,
  LICENCE_LOCK_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';

// Real KdsGateway endpoint — shares cloud-api's HTTP port (see
// apps/cloud-api/src/main.ts: app.useWebSocketAdapter(new WsAdapter(app)))
// at path /ws/kds, instead of the old nonexistent standalone :3001/ws.
const WS_URL = proxiedWsUrl();

/** Polling cadence used while the WebSocket is down (fallback safety net kicks in fast). */
export const FALLBACK_POLL_INTERVAL_MS = 3000;

/**
 * Sinkronizuje KDS board za trenutnu stanicu.
 * - WebSocket (KdsGateway) je primarni kanal: šalje board:subscribe na
 *   svaki connect/reconnect i dobija pun board:sync snapshot nazad (FAZA 3
 *   §68-69 — reconnect nije samo ponovno otvaranje socket-a, klijent mora
 *   dobiti autoritativan snapshot, ne osloniti se samo na propuštene delte).
 * - REST polling je uvijek-prisutna sigurnosna mreža: dok je WS spojen radi
 *   sporo (autoRefreshInterval) samo kao safety net; čim WS padne, ubrza se
 *   na FALLBACK_POLL_INTERVAL_MS dok se veza ne vrati.
 * - Zvučni signal za pridošle narudžbe (ako je uključen u postavkama).
 */
export function useBoardSync(): { readRefused: boolean } {
  const stationId = useKDSStore((s) => s.stationId);
  const locationId = useKDSStore((s) => s.locationId);
  const wsConnected = useKDSStore((s) => s.wsConnected);
  const setBoard = useKDSStore((s) => s.setBoard);
  const setError = useKDSStore((s) => s.setError);
  // Keyed on the read itself, not the licence flag: a refused bump must not throttle a board that still loads.
  const [readRefused, setReadRefused] = useState(false);
  const autoRefreshInterval = useSettingsStore((s) => s.autoRefreshInterval);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);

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

  // A snapshot or a forced reread supersedes any REST reads started before it.
  const snapshotSeqRef = useRef(0);
  const forcedReadSeqRef = useRef<number | null>(null);
  // Reads in flight. Only the poll waits for them: a hung gateway (10 s timeout) under the 3 s
  // fallback poll stacked four reads. Station change, refresh and WS triggers still read at once.
  const readsInFlight = useRef(0);

  // A served gateway read (this board, or Expo's feed) lifts a gateway lock, so leaving the station
  // screen lifts it too: a screen whose reads are not refused would keep it for good. The next 423
  // sets it again.
  useEffect(() => {
    useKDSStore.getState().addStationMount(1);
    return () => {
      useKDSStore.getState().addStationMount(-1);
      useKDSStore.getState().liftGatewayLock();
    };
  }, []);

  const fetchBoard = useCallback(async (forced = false) => {
    const sid = stationIdRef.current;
    const lid = locationIdRef.current;
    if (!sid || !lid) return;
    if (forced) forcedReadSeqRef.current = ++snapshotSeqRef.current;
    const seq = snapshotSeqRef.current;
    const superseded = () =>
      seq !== snapshotSeqRef.current ||
      sid !== stationIdRef.current ||
      lid !== locationIdRef.current;
    readsInFlight.current += 1;
    try {
      const board = await boardApi.get(lid, sid);
      if (superseded()) return;
      // A gateway lock is the gateway's verdict, so only its own served board lifts it, to the lock
      // that board reports (a plain expiry keeps 'expired'). First, or a hard lock drops the board.
      useKDSStore.getState().liftGatewayLock(board.licenceLock);
      setBoardRef.current(board);
      setReadRefused(false);
      useKDSStore.getState().setReadFailed(false);
      useKDSStore.getState().recheckLicenceIfLocked();
    } catch (err) {
      if (superseded()) return;
      const store = useKDSStore.getState();
      const lock = licenceLockOf(err);
      // Locked first, so a hard lock does not bring back the saved board (restoreCachedBoard refuses).
      // A 423 that lands after unmount locks as the cloud's: no board read is left to lift it.
      if (lock) store.lockLicence(lock, isGatewayLock(err) && store.stationMounts > 0);
      // Nothing live loaded yet (a restart): the last saved snapshot, labelled, beats an empty board.
      if (store.orders.length === 0 && store.lastUpdatedAt === null) store.restoreCachedBoard();
      if (lock) {
        // Not an outage: the cloud refuses reads, so stop the 3 s retry loop. What is on screen stays
        // under an expiry; a block has already emptied it (kdsStore lockState).
        setReadRefused(true);
        // The cloud answers: an earlier outage message is no longer true.
        setErrorRef.current(null);
        store.setReadFailed(false);
        // The chip is hidden while only the lock explains things, but isConnected stays honest: a dead
        // WS is a dead feed, so once a real error returns the chip says "Bez veze", not "Povezano".
        if (!store.wsConnected) store.setConnected(false);
        return;
      }
      logger.warn('Učitavanje board-a nije uspjelo', err);
      // A real outage after a lock: the error below brings the chip and the alarm back, poll goes fast.
      setReadRefused(false);
      store.setReadFailed(true);
      // Same wording as Expo: a lost link says so, any other failure keeps the generic retry text.
      setErrorRef.current(
        cloudFailureMessage(err) ??
          (isConnectionOutage(err)
            ? 'Nema veze sa serverom.'
            : 'Nije moguće učitati narudžbe. Pokušavamo ponovno…')
      );
      // With the WS down the poll is the only feed. Its earlier success left isConnected true, so
      // without this the header would say "Povezano" over a board that can no longer refresh.
      // With the WS delivering, a failed safety-net poll says nothing about freshness.
      if (!useKDSStore.getState().wsConnected) useKDSStore.getState().setConnected(false);
    } finally {
      if (forced && forcedReadSeqRef.current === seq) forcedReadSeqRef.current = null;
      readsInFlight.current -= 1;
    }
  }, []);

  const subscribeToStation = useCallback((send: (type: string, payload?: unknown) => boolean) => {
    const sid = stationIdRef.current;
    const lid = locationIdRef.current;
    if (!sid || !lid) return;
    send(WS_MESSAGE_TYPES.BOARD_SUBSCRIBE, { locationId: lid, stationId: sid });
  }, []);

  const { send } = useWebSocket({
    url: WS_URL,
    // Fires on every open, including reconnects, so a client that missed
    // events while disconnected always recovers via a fresh full snapshot
    // rather than trusting stale local state.
    onOpen: () => subscribeToStation(send),
  });

  // Station/location changed → (re)subscribe to the new station instead of waiting for the next
  // reconnect. Not gated on wsConnected: that only turns true after the cloud's first frame, and
  // the first frame is the answer to this subscribe, so a station picked on an open but still
  // silent socket would otherwise never be subscribed. send() is a no-op on a closed socket.
  // Nor does it re-fire on wsConnected: every connect is already subscribed by onOpen, and a
  // second subscribe only cost the cloud a second snapshot.
  useEffect(() => {
    if (active) subscribeToStation(send);
  }, [active, stationId, locationId, subscribeToStation, send]);

  // Polling: slow safety net while WS is up, fast fallback while it's down.
  const pollInterval = !active
    ? null
    : readRefused
      ? LICENCE_LOCK_POLL_INTERVAL_MS
      : wsConnected
        ? autoRefreshInterval
        : FALLBACK_POLL_INTERVAL_MS;
  useInterval(() => {
    if (active && readsInFlight.current === 0) void fetchBoard();
  }, pollInterval);

  // Inicijalno učitavanje pri promjeni stanice.
  useEffect(() => {
    snapshotSeqRef.current += 1;
    forcedReadSeqRef.current = null;
    if (active) void fetchBoard();
  }, [active, fetchBoard, stationId, locationId]);

  // A lifted block left an empty board: read now, not after the slow lock poll, which would leave
  // "no orders" (and an armed loss alarm) on screen for up to a minute.
  const blocked = useKDSStore((s) => isHardLock(s.licenceLocked));
  const wasBlocked = useRef(blocked);
  useEffect(() => {
    if (wasBlocked.current && !blocked && active) void fetchBoard();
    wasBlocked.current = blocked;
  }, [blocked, active, fetchBoard]);

  // Kitchen actions can ask for one fresh read; the read itself never asks again.
  const refreshSeq = useKDSStore((s) => s.boardRefreshSeq);
  const seenRefreshSeq = useRef(refreshSeq);
  useEffect(() => {
    if (refreshSeq === seenRefreshSeq.current) return;
    seenRefreshSeq.current = refreshSeq;
    if (!active) return;
    void fetchBoard(true);
  }, [refreshSeq, active, fetchBoard]);

  // Reaguj na WS poruke i lokalne board promjene.
  useEffect(() => {
    let refetchTimer: ReturnType<typeof setTimeout> | null = null;

    const onWsMessage = (e: Event) => {
      const detail = (e as CustomEvent<{ type: string; payload: unknown }>).detail;
      if (!detail) return;
      switch (detail.type) {
        case WS_MESSAGE_TYPES.BOARD_SYNC:
        case WS_MESSAGE_TYPES.ORDERS_SYNC:
          // A frame may have been produced before the action. The forced GET started after it.
          if (forcedReadSeqRef.current !== null) break;
          snapshotSeqRef.current += 1;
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
      // Switch off means silence: this used to fall back to the alert tone, so a kitchen that
      // turned the sound off still got beeped at.
      if (incoming.length > 0 && soundRef.current) playNewOrderSound();
    };

    window.addEventListener('kds:ws-message', onWsMessage);
    window.addEventListener('kds:board-changed', onBoardChanged);
    const removeUnlock = installAudioUnlock();
    return () => {
      removeUnlock();
      window.removeEventListener('kds:ws-message', onWsMessage);
      window.removeEventListener('kds:board-changed', onBoardChanged);
      if (refetchTimer) clearTimeout(refetchTimer);
    };
  }, [fetchBoard]);

  return { readRefused };
}
