import { useEffect, useRef, useState } from 'react';
import type { ExpoOrder } from '@/types/kds';
import styles from './NewOrderAnnouncer.module.css';

/** Screen-reader announcement when an order becomes ready at the pass; not on first load or repeat polls. */
export function ExpoReadyAnnouncer({
  orders,
  loaded = true,
}: {
  orders: ExpoOrder[];
  loaded?: boolean;
}) {
  const [text, setText] = useState('');
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    // Orders arrive empty before the first poll; that is not a baseline, or every ready order would be announced.
    if (!loaded) return;
    const ready = new Set(orders.filter((o) => o.allReady).map((o) => o.orderId));
    const prev = seen.current;
    seen.current = ready;
    if (prev === null) return;
    const fresh = orders.filter((o) => ready.has(o.orderId) && !prev.has(o.orderId));
    if (fresh.length === 0) return;
    const label = (o: ExpoOrder) => `#${o.orderNumber}${o.tableName ? `, ${o.tableName}` : ''}`;
    setText(`Spremno za izdavanje: ${fresh.map(label).join('; ')}`);
  }, [orders, loaded]);

  return (
    <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}
