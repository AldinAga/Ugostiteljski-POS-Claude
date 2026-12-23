import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { stationApi } from '@/api/endpoints';
import { KDSStation } from '@/types/kds';
import { useSettingsStore } from '@/stores/settingsStore';
import { useDeviceLivenessPoll } from '@/hooks/useDeviceLivenessPoll';
import { servedByGateway } from '@/utils/gatewayMode';
import { logger } from '@/utils/logger';
import { cloudFailureMessage } from '@/utils/deviceRejected';
import {
  isGatewayLock,
  isHardLock,
  licenceLockMessage,
  licenceLockOf,
  LICENCE_LOCK_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';
import { useKDSStore } from '@/stores/kdsStore';
import styles from './Dashboard.module.css';

export function Dashboard() {
  const gateway = servedByGateway();
  const locationId = useSettingsStore((s) => s.locationId);
  const chosenStationId = useSettingsStore((s) => s.kitchenStationId);
  const setSettings = useSettingsStore((s) => s.set);
  const [stations, setStations] = useState<KDSStation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // A screen that already has its station (from its code, or chosen earlier) goes straight to
  // that board and never lists the others.
  const skipList = gateway && !!chosenStationId;

  // The picker makes no request after its first load, so a screen revoked while it waits here
  // would never find out; the poll sends it back to the code screen. Not needed once it has a
  // station: the board syncs on its own interval.
  useDeviceLivenessPoll(!skipList);

  useEffect(() => {
    if (skipList) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = async (again = false) => {
      if (!locationId) {
        setLoading(false);
        setStations([]);
        return;
      }
      // A re-read under the lock keeps the lock message up instead of flashing "Učitavanje…".
      if (!again) setLoading(true);
      try {
        // Behind the gateway the cloud scopes this list to the screen's own location; the id is
        // only there to satisfy the request shape.
        const list = await stationApi.getAll(locationId);
        if (!cancelled) {
          // Served again: the gateway's own lock goes; a cloud lock waits for the status read.
          useKDSStore.getState().liftGatewayLock();
          setStations(list);
          setError(null);
        }
      } catch (err) {
        logger.warn('Učitavanje stanica nije uspjelo', err);
        // A licence refusal (402, or the gateway's 423 under a blocked licence) goes through the
        // shared lock and says why; the store keeps a hard lock the status read already set.
        const lock = licenceLockOf(err);
        // As on Expo: only a hard gateway lock is the gateway's own (the served retry lifts it); a
        // soft one is left to the status read, which may block.
        if (lock) useKDSStore.getState().lockLicence(lock, isGatewayLock(err) && isHardLock(lock));
        const held = useKDSStore.getState().licenceLocked;
        if (!cancelled)
          setError(
            lock && held
              ? licenceLockMessage(held, false)
              : (cloudFailureMessage(err) ?? 'Nije moguće učitati stanice.')
          );
        // Nothing else re-reads the list here, so a renewal would never show without this slow
        // retry. A plain failure is not retried, as before.
        if (lock && !cancelled)
          retry = setTimeout(() => void load(true), LICENCE_LOCK_POLL_INTERVAL_MS);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [locationId, skipList]);

  if (skipList) return <Navigate to={`/station/${chosenStationId}`} replace />;

  return (
    <div className={styles.dashboard}>
      <h1 className={styles.title}>{gateway ? 'Izaberite stanicu' : 'Stanice'}</h1>

      <Link to="/expo" className={styles.expoLink}>
        Expo
      </Link>

      {!locationId ? (
        <div className={styles.empty}>
          {gateway ? (
            <p>Ovaj ekran nema lokal. Odvežite ga i zatražite odobrenje ponovo.</p>
          ) : (
            <p>
              Nije podešena lokacija. Postavite <strong>VITE_KDS_LOCATION_ID</strong> ili upišite ID
              u <Link to="/settings">Postavkama</Link>.
            </p>
          )}
        </div>
      ) : loading ? (
        <div className={styles.empty} role="status">
          Učitavanje…
        </div>
      ) : error ? (
        <div className={styles.empty} role="alert">
          {error}
        </div>
      ) : stations.length === 0 ? (
        <div className={styles.empty}>
          <p>Nema aktivnih kuhinjskih stanica za ovu lokaciju.</p>
        </div>
      ) : (
        <div className={styles.grid}>
          {stations.map((station) => (
            <Link
              key={station.id}
              to={`/station/${station.id}`}
              className={styles.stationCard}
              // The choice is kept on this screen only; the cloud row keeps the station the code
              // was made for.
              onClick={() => gateway && setSettings({ kitchenStationId: station.id })}
            >
              <h2 className={styles.stationName}>{station.name}</h2>
              <div className={styles.stationStatus}>
                <span
                  className={`${styles.statusDot} ${
                    station.isActive ? styles.active : styles.idle
                  }`}
                />
                {station.isActive ? 'Aktivna' : 'Neaktivna'}
              </div>
              <div className={styles.pendingCount}>
                Kod: <strong>{station.code}</strong>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
