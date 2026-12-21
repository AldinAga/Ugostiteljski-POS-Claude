import { useEffect, useRef } from 'react';
import { useT } from '@/i18n';

/**
 * Full-page notice for "menu off / licence lapsed". A page, not a change on the page, so it is
 * plain content (no role=alert) and moves focus to its heading once, for screen readers.
 */
export function UnavailableNotice() {
  const { t } = useT();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="redeem-page" data-testid="unavailable-notice">
      <h1 ref={heading} tabIndex={-1} className="confirmation-title">
        {t('unavailable.title')}
      </h1>
      <p>{t('unavailable.body')}</p>
    </section>
  );
}
