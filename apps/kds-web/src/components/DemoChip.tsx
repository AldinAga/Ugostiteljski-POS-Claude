import { useEffect, useState } from 'react';
import { bootstrapSession, isDemoSession } from '@/utils/sessionAuth';
import styles from './Header.module.css';

/** Pure view — what the tests render. Not dismissible by design (spec §3.4). */
export function DemoChipView({ isDemo }: { isDemo: boolean }) {
  if (!isDemo) return null;
  return (
    <span
      className={styles.demoChip}
      role="status"
      aria-label="Demo restoran — podaci nisu stvarni"
    >
      DEMO
    </span>
  );
}

/**
 * Reads the shared page-load /auth/me probe (bootstrapSession dedupes it), so
 * adding the chip costs no extra request. A failed probe shows no chip rather
 * than a wrong one.
 */
export function DemoChip() {
  const [isDemo, setIsDemo] = useState(false);
  useEffect(() => {
    let alive = true;
    bootstrapSession()
      .then((s) => alive && setIsDemo(isDemoSession(s)))
      .catch(() => alive && setIsDemo(false));
    return () => {
      alive = false;
    };
  }, []);
  return <DemoChipView isDemo={isDemo} />;
}
