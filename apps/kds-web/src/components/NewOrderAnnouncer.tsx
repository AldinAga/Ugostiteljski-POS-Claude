import { useEffect, useState } from 'react';
import type { BoardOrder } from '@/types/kds';
import styles from './NewOrderAnnouncer.module.css';

/** "Nova porudžbina: #12, Sto 4" (or the plural form when several arrive in one sync). */
export function announcementFor(incoming: BoardOrder[]): string {
  if (incoming.length === 0) return '';
  const label = (o: BoardOrder) => `#${o.orderNumber}${o.tableName ? `, ${o.tableName}` : ''}`;
  return incoming.length === 1
    ? `Nova porudžbina: ${label(incoming[0]!)}`
    : `Nove porudžbine: ${incoming.map(label).join('; ')}`;
}

/**
 * Screen-reader announcement of new tickets. Independent of the sound switch: a muted kitchen
 * still has assistive technology users. Always mounted, because a live region that appears
 * together with its text is often not announced.
 */
export function NewOrderAnnouncer() {
  const [text, setText] = useState('');

  useEffect(() => {
    const onChange = (e: Event) => {
      const { incoming } = (e as CustomEvent<{ incoming: BoardOrder[] }>).detail;
      if (incoming.length > 0) setText(announcementFor(incoming));
    };
    window.addEventListener('kds:board-changed', onChange);
    return () => window.removeEventListener('kds:board-changed', onChange);
  }, []);

  return (
    <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}
