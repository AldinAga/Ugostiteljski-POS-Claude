import { useEffect } from 'react';
import './orderStatus.css';
import {
  ORDER_STATUS_TITLE,
  STEPS,
  STEP_ANNOUNCEMENTS,
  STEP_LABELS,
  startOrderStatusPolling,
  useOrderStatusStore,
  type OrderProgress,
} from './orderStatus';

/** Presentational part, kept free of the store so it renders (and is tested) statically. */
export function OrderStatusView({ step }: { step: OrderProgress | null }) {
  if (!step) return null;
  const currentIndex = step === 'cancelled' ? -1 : STEPS.indexOf(step);
  return (
    <section className="order-status" aria-label={ORDER_STATUS_TITLE}>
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
              <span className="order-status-label">{STEP_LABELS[s]}</span>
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
        {STEP_ANNOUNCEMENTS[step]}
      </p>
    </section>
  );
}

/** Tracks one order for as long as this component is on screen and the order is unfinished. */
export function OrderStatusTracker({ orderId }: { orderId: string | null }) {
  const step = useOrderStatusStore((s) => s.step);

  useEffect(() => {
    if (!orderId) return;
    useOrderStatusStore.getState().reset();
    const stop = startOrderStatusPolling(orderId);
    return () => {
      stop();
      useOrderStatusStore.getState().reset();
    };
  }, [orderId]);

  return <OrderStatusView step={orderId ? step : null} />;
}
