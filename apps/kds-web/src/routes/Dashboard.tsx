import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { stationApi } from "@/api/endpoints";
import { KDSStation } from "@/types/kds";
import { useSettingsStore } from "@/stores/settingsStore";
import { logger } from "@/utils/logger";
import styles from "./Dashboard.module.css";

export function Dashboard() {
  const locationId = useSettingsStore((s) => s.locationId);
  const [stations, setStations] = useState<KDSStation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!locationId) {
        setLoading(false);
        setStations([]);
        return;
      }
      setLoading(true);
      try {
        const list = await stationApi.getAll(locationId);
        if (!cancelled) {
          setStations(list);
          setError(null);
        }
      } catch (err) {
        logger.warn("Učitavanje stanica nije uspjelo", err);
        if (!cancelled) setError("Nije moguće učitati stanice.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [locationId]);

  return (
    <div className={styles.dashboard}>
      <h1 className={styles.title}>Stanice</h1>

      {!locationId ? (
        <div className={styles.empty}>
          <p>
            Nije podešena lokacija. Postavite <strong>VITE_KDS_LOCATION_ID</strong>{" "}
            ili upišite ID u <Link to="/settings">Postavkama</Link>.
          </p>
        </div>
      ) : loading ? (
        <div className={styles.empty}>Učitavanje…</div>
      ) : error ? (
        <div className={styles.empty}>{error}</div>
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
            >
              <h2 className={styles.stationName}>{station.name}</h2>
              <div className={styles.stationStatus}>
                <span
                  className={`${styles.statusDot} ${
                    station.isActive ? styles.active : styles.idle
                  }`}
                />
                {station.isActive ? "Aktivna" : "Neaktivna"}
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
