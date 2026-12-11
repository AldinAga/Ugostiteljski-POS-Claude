import { ExpoOrder, ExpoStationStatus } from '@/types/kds';
import { formatElapsedClock } from '@/utils/format';
import styles from './ExpoCard.module.css';

const STATUS_LABEL: Record<ExpoStationStatus, string> = {
  queued: 'Čeka',
  preparing: 'U pripremi',
  partially_ready: 'Delimično spremno',
  ready: 'Spremno',
  completed: 'Spremno',
  cancelled: 'Otkazano',
};

interface Props {
  order: ExpoOrder;
  now: number;
}

export function ExpoCard({ order, now }: Props) {
  const title = order.tableName ?? `Narudžba #${order.orderNumber}`;
  const queuedAt = Date.parse(order.oldestQueuedAt);
  // An unparseable timestamp must not render NaN:NaN on a kitchen screen.
  const elapsed = Number.isFinite(queuedAt) ? formatElapsedClock((now - queuedAt) / 1000) : '--:--';

  return (
    <article
      className={`${styles.card} ${order.allReady ? styles.allReady : ''}`}
      data-all-ready={order.allReady ? 'true' : undefined}
    >
      {order.allReady && <div className={styles.banner}>SVE SPREMNO</div>}
      <header className={styles.header}>
        <div>
          <h2 className={styles.title}>{title}</h2>
          {order.areaName && <div className={styles.area}>{order.areaName}</div>}
        </div>
        <span className={styles.elapsed}>{elapsed}</span>
      </header>
      <ul className={styles.chips}>
        {order.stations.map((st) => {
          const done = st.status === 'ready' || st.status === 'completed';
          return (
            <li
              key={st.stationId}
              className={`${styles.chip} ${done ? styles.chipReady : ''}`}
              data-ready={done ? 'true' : 'false'}
            >
              <span className={styles.chipName}>{st.stationName ?? st.stationCode ?? '—'}</span>
              <span className={styles.chipStatus}>{STATUS_LABEL[st.status]}</span>
            </li>
          );
        })}
      </ul>
    </article>
  );
}
