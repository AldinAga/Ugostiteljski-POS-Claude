import { useEffect } from 'react';
import './orderStatus.css';
import { useT } from '@/i18n';
import {
  STEPS,
  announceKey,
  stepLabelKey,
  startOrderStatusPolling,
  useOrderStatusStore,
  type OrderProgress,
} from './orderStatus';

/** Presentational part, kept free of the store so it renders (and is tested) statically. */
export function OrderStatusView({ step }: { step: OrderProgress | null }) {
  const { t } = useT();
  if (!step) return null;
  const currentIndex = step === 'cancelled' ? -1 : STEPS.indexOf(step);
  return (
    <section className="order-status" aria-label={t('orderStatus.title')}>
      {step !== 'cancelled' && (
        <ol className="order-status-steps">
          {STEPS.map((s, i) => (
            <li
              key={s}
              className={`order-status-step${i < currentIndex ? ' is-done' : ''}${i === currentIndex ? ' is-current' : ''}`}
              aria-current={i === currentIndex ? 'step' : undefined}
            >
              <span className="order-status-dot" aria-hidden="true">
                {i <= currentIndex ? '✓' : i + 1}
              </span>
              <span className="order-status-label">{t(stepLabelKey(s))}</span>
            </li>
          ))}
        </ol>
      )}
      {/* One sentence, changing only when the step changes, so a poll that finds nothing new
          announces nothing. */}
      <p
        className={`order-status-announce${step === 'cancelled' ? ' is-cancelled' : ''}`}
        aria-live="polite"
      >
        {t(announceKey(step))}
      </p>
    </section>
  );
}

/** Tracks one order for as long as this component is on screen and the order is unfinished. */
export function OrderStatusTracker({ orderId }: { orderId: string | null }) {
  const step = useOrderStatusStore((s) => s.step);
  const unavailable = useOrderStatusStore((s) => s.unavailable);
  const { t } = useT();

  useEffect(() => {
    if (!orderId) return;
    useOrderStatusStore.getState().reset();
    const stop = startOrderStatusPolling(orderId);
    return () => {
      stop();
      useOrderStatusStore.getState().reset();
    };
  }, [orderId]);

  // A change on a page that is already showing, so role=status (polite), not alert.
  if (orderId && unavailable && !step) {
    return (
      <p className="order-status-announce" role="status">
        {t('unavailable.status')}
      </p>
    );
  }
  return <OrderStatusView step={orderId ? step : null} />;
}
