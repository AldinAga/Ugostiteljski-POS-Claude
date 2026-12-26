import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  BUMP_UNKNOWN_NOTICE_MS,
  RECALL_NEEDS_CLOUD_MESSAGE,
  RECALL_NOTICE_MS,
  hostsOnlyHeldItems,
  isHeldItem,
  useKDSStore,
} from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useBoardSync } from '@/hooks/useBoardSync';
import { useFullscreen } from '@/hooks/useFullscreen';
import { useInterval } from '@/hooks/useInterval';
import { useConnectionLossAlert } from '@/hooks/useConnectionLossAlert';
import { OrderCard } from '@/components/OrderCard';
import { NewOrderAnnouncer } from '@/components/NewOrderAnnouncer';
import { servedByGateway } from '@/utils/gatewayMode';
import { ConnectionLossBanner } from '@/components/ConnectionLossBanner';
import { LicenceBanner } from '@/components/LicenceBanner';
import { BackToTop } from '@/components/BackToTop';
import { staleLabel } from '@/utils/staleLabel';
import { cacheTimeLabel } from '@/utils/boardCache';
import { isHardLock } from '@/utils/licenceLock';
import { isAudioLocked } from '@/utils/sound';
import styles from './Station.module.css';

export function Station() {
  const { stationId } = useParams<{ stationId: string }>();
  // Behind the gateway the station is changed from the header, behind a manager's PIN.
  const gateway = servedByGateway();
  const locationId = useSettingsStore((s) => s.locationId);

  const setStation = useKDSStore((s) => s.setStation);
  const stationName = useKDSStore((s) => s.stationName);
  const orders = useKDSStore((s) => s.orders);
  const error = useKDSStore((s) => s.error);
  const isConnected = useKDSStore((s) => s.isConnected);
  const readFailed = useKDSStore((s) => s.readFailed);
  const lastUpdatedAt = useKDSStore((s) => s.lastUpdatedAt);
  const cachedAt = useKDSStore((s) => s.cachedAt);
  const mirrorEmpty = useKDSStore((s) => s.mirrorEmpty);
  const licenceLocked = useKDSStore((s) => s.licenceLocked);
  const bumpOutcomeUnknownAt = useKDSStore((s) => s.bumpOutcomeUnknownAt);
  const recallNeedsCloudAt = useKDSStore((s) => s.recallNeedsCloudAt);
  const recallFailedNotice = useKDSStore((s) => s.recallFailedNotice);
  // When the server's elapsed times were taken: the live sync, or the saved snapshot after a restart.
  const elapsedBase = lastUpdatedAt ?? cachedAt;

  const { isFullscreen, toggleFullscreen } = useFullscreen();
  const fullscreenOnStart = useSettingsStore((s) => s.fullscreen);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);

  // Live sat za header + tekuće elapsed vrijeme.
  const [now, setNow] = useState(() => Date.now());
  const boardRef = useRef<HTMLDivElement>(null);
  useInterval(() => setNow(Date.now()), 1000);

  // Podesi stanicu u store-u (potrebno za board sync i bump).
  useEffect(() => {
    if (stationId && locationId) {
      setStation({ id: stationId, locationId });
    }
  }, [stationId, locationId, setStation]);

  // Automatski fullscreen.
  useEffect(() => {
    if (fullscreenOnStart && !document.fullscreenElement) {
      void toggleFullscreen();
    }
  }, [fullscreenOnStart, toggleFullscreen]);

  // Sinkronizuj board (WS + polling).
  const { readRefused } = useBoardSync();
  // The cloud served this board live and its last read was not refused or failed.
  const boardLoaded = lastUpdatedAt !== null && !readFailed && !readRefused;

  const effectiveStationId = stationId;
  const ready = !!effectiveStationId && !!locationId;

  // Under the licence lock the cloud is reachable and refusing (the WS ticket too): "check the
  // network" and its beep would send the kitchen after the wrong problem.
  // A real failed read (readFailed, set by useBoardSync, not the shared error text) overrides the
  // lock: then the outage is true again.
  const lockOnly = !!licenceLocked && !readFailed;
  // WS down while the poll still answers is a working link: no loss alarm (the chip already follows the poll).
  const wsConnected = useKDSStore((s) => s.wsConnected);
  const linkUp = wsConnected || (lastUpdatedAt !== null && !readFailed);
  const connectionLost = useConnectionLossAlert(ready && !lockOnly, linkUp);

  // A blocked licence or none at all shows no board (owner's decision): only the banner's message.
  const blocked = isHardLock(licenceLocked);
  const liveOrders =
    ready && !blocked
      ? orders.map((o) => {
          const offset = elapsedBase ? (now - elapsedBase) / 1000 : 0;
          return {
            ...o,
            elapsedSeconds: Math.max(0, o.elapsedSeconds + Math.floor(offset)),
            items: o.items.map((it) => ({
              ...it,
              elapsedSeconds: Math.max(0, it.elapsedSeconds + Math.floor(offset)),
            })),
          };
        })
      : [];

  // Items the cloud cancelled stay on screen (struck through) but are no work (#442).
  const orderCount = liveOrders.filter((o) => !hostsOnlyHeldItems(o)).length;
  const totalItems = liveOrders.reduce(
    (acc, o) => acc + o.items.filter((i) => !isHeldItem(i)).length,
    0
  );

  return (
    <div className={styles.page}>
      <NewOrderAnnouncer />
      <ConnectionLossBanner lost={connectionLost} />
      <LicenceBanner now={now} boardLoaded={boardLoaded} />
      <header className={styles.topBar}>
        <div className={styles.topLeft}>
          {!gateway && (
            <Link to="/dashboard" className={styles.backLink} aria-label="Nazad na stanice">
              ←
            </Link>
          )}
          <h1 className={styles.stationTitle}>{stationName ?? 'Kuhinjska stanica'}</h1>
          {/* Lock only (no read error): the cloud answers and the banner explains; "Bez veze" would be false. */}
          {!lockOnly && (
            <span
              className={`${styles.status} ${
                isConnected ? styles.statusOnline : styles.statusOffline
              }`}
            >
              {isConnected ? 'Povezano' : 'Bez veze'}
            </span>
          )}
        </div>

        <div className={styles.topRight}>
          <Link to="/expo" className={styles.expoLink}>
            Expo
          </Link>
          <span className={styles.clock}>
            {new Date(now).toLocaleTimeString('hr-HR', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            })}
          </span>
          <button
            className={styles.fullscreenButton}
            onClick={() => void toggleFullscreen()}
            aria-label={isFullscreen ? 'Izađi iz fullscreen-a' : 'Uključi fullscreen'}
          >
            {isFullscreen ? '⊖' : '⛶'}
          </button>
        </div>
      </header>

      <div className={styles.summaryBar}>
        {!blocked && (
          <>
            <span className={styles.summaryItem}>
              Narudžbe: <strong>{orderCount}</strong>
            </span>
            <span className={styles.summaryItem}>
              Stavke: <strong>{totalItems}</strong>
            </span>
          </>
        )}
        {error && <span className={styles.errorText}>{error}</span>}
        {/* Always mounted, so the polite announcement is read; quiet text, no alarm (504 result unknown). */}
        <span className={styles.summaryItem} aria-live="polite">
          {bumpOutcomeUnknownAt !== null && now - bumpOutcomeUnknownAt < BUMP_UNKNOWN_NOTICE_MS
            ? 'Ishod nije poznat, osvežavamo'
            : ''}
          {recallNeedsCloudAt !== null && now - recallNeedsCloudAt < RECALL_NOTICE_MS
            ? RECALL_NEEDS_CLOUD_MESSAGE
            : ''}
          {recallFailedNotice && now - recallFailedNotice.at < RECALL_NOTICE_MS
            ? recallFailedNotice.text
            : ''}
        </span>
        {/* After a reload the browser blocks sound until a tap; new orders would arrive silently.
            shortcut: read on the 1 s clock re-render, not on the context's statechange event. */}
        {soundEnabled && isAudioLocked() && (
          <span className={styles.warningText}>🔇 Zvuk je zaključan: dodirnite ekran za zvuk</span>
        )}
        {/* Orders stay on screen while offline; this tells the kitchen how old they are. */}
        {!blocked && !isConnected && lastUpdatedAt !== null && (
          <span className={styles.errorText} role="status">
            {staleLabel(lastUpdatedAt)}
          </span>
        )}
        {!blocked && cachedAt !== null && (
          <span className={styles.warningText} role="status">
            {cacheTimeLabel(cachedAt)}
          </span>
        )}
      </div>

      {!ready ? (
        <div className={styles.empty}>
          <h2>Nije podešena lokacija</h2>
          {gateway ? (
            <p>Ovaj ekran nema lokal. Odvežite ga i zatražite odobrenje ponovo.</p>
          ) : (
            <>
              <p>
                Postavite <strong>VITE_KDS_LOCATION_ID</strong> (ili u Postavkama) da biste
                prikazali board.
              </p>
              <Link to="/settings" className={styles.settingsLink}>
                Otvori postavke
              </Link>
            </>
          )}
        </div>
      ) : blocked ? null : liveOrders.length === 0 &&
        elapsedBase === null &&
        (error || licenceLocked) ? (
        // Nothing was ever loaded and the read fails: "no orders" would be a claim we cannot make.
        <div className={styles.empty}>
          <h2>Narudžbe trenutno nisu dostupne</h2>
        </div>
      ) : liveOrders.length === 0 ? (
        <div className={styles.empty}>
          {mirrorEmpty ? (
            <h2>Lokalna kopija još nije popunjena. Sačekaj vezu sa oblakom.</h2>
          ) : (
            <>
              <h2>Nema aktivnih narudžbi</h2>
              <p>Nove narudžbe za ovu stanicu će se pojaviti ovdje.</p>
            </>
          )}
        </div>
      ) : (
        <div className={styles.board} data-no-select="true" ref={boardRef}>
          {liveOrders.map((order) => (
            <OrderCard key={order.orderId} order={order} />
          ))}
          <BackToTop target={boardRef} />
        </div>
      )}
    </div>
  );
}
