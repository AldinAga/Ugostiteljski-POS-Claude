import { useEffect, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { formatMinor } from '@/utils/money';
import type { PaymentRecord, PaymentSummary } from './usePaymentSummary';

/** How long the armed "Potvrdi storno" stays up before quietly disarming. */
const VOID_CONFIRM_WINDOW_MS = 5000;

const METHOD_LABEL: Record<PaymentRecord['methodType'], string> = {
  cash: 'Gotovina',
  card: 'Kartica',
};

// eslint-disable-next-line react-refresh/only-export-components -- pure helper, imported by tests and sibling modules
export function paymentChipLabel(payment: PaymentRecord, currency: string): string {
  return `${METHOD_LABEL[payment.methodType] ?? payment.methodType} ${formatMinor(payment.amountMinor, currency)}`;
}

interface PaymentLedgerProps {
  summary: PaymentSummary;
  currency: string;
  /** Voiding is disabled while another request is in flight or once the bill is closed. */
  busy: boolean;
  /**
   * The user holds `payments.void`. The gateway's void route authenticates the device, not the
   * employee, so this is where the permission is applied: without it there is no void control.
   */
  canVoid: boolean;
  /** The gateway's hard lock refuses a payment void (423): the control is shown but not usable. */
  voidLockedOut?: boolean;
  onVoid(paymentId: string): Promise<unknown>;
}

/**
 * Bill header (Ukupno / Plaćeno / Preostalo) plus one row per captured payment.
 *
 * Voiding is a two-step inline confirm rather than window.confirm: a native dialog blocks the
 * whole till, looks different on every WebView and cannot be styled or tested. The first tap
 * arms the row, the second tap within five seconds voids; anything else disarms it.
 */
export function PaymentLedger({
  summary,
  currency,
  busy,
  canVoid,
  voidLockedOut = false,
  onVoid,
}: PaymentLedgerProps) {
  const [armedId, setArmedId] = useState<string | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (disarmTimer.current) clearTimeout(disarmTimer.current);
    },
    []
  );

  function arm(id: string) {
    if (disarmTimer.current) clearTimeout(disarmTimer.current);
    setArmedId(id);
    disarmTimer.current = setTimeout(() => setArmedId(null), VOID_CONFIRM_WINDOW_MS);
  }

  function disarm() {
    if (disarmTimer.current) clearTimeout(disarmTimer.current);
    setArmedId(null);
  }

  async function confirmVoid(id: string) {
    disarm();
    setVoidingId(id);
    try {
      await onVoid(id);
    } catch {
      // The page shows the error banner; the row simply stays.
    } finally {
      setVoidingId(null);
    }
  }

  const voidLocked = busy || summary.closed || voidingId !== null || voidLockedOut;
  const paidShare = summary.totalMinor > 0 ? summary.paidMinor / summary.totalMinor : 0;

  return (
    <section className="payment-summary" aria-label="Stanje računa">
      <dl className="payment-totals">
        <div className="payment-totals__row">
          <dt>Ukupno</dt>
          <dd>{formatMinor(summary.totalMinor, currency)}</dd>
        </div>
        <div className="payment-totals__row payment-totals__row--paid">
          <dt>Plaćeno</dt>
          <dd>{formatMinor(summary.paidMinor, currency)}</dd>
        </div>
        <div
          className={clsx(
            'payment-totals__row payment-totals__row--remaining',
            summary.remainingMinor === 0 && 'payment-totals__row--settled'
          )}
        >
          <dt>Preostalo</dt>
          <dd>{formatMinor(summary.remainingMinor, currency)}</dd>
        </div>
      </dl>

      <div
        className="payment-progress"
        role="progressbar"
        aria-label="Plaćeni deo računa"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(paidShare * 100)}
      >
        <div className="payment-progress__fill" style={{ transform: `scaleX(${paidShare})` }} />
      </div>

      {summary.payments.length > 0 && (
        <ul className="payment-ledger" aria-label="Uplate">
          {summary.payments.map((payment) => {
            const armed = armedId === payment.id;
            return (
              <li
                key={payment.id}
                className={clsx(
                  'payment-ledger__item',
                  `payment-ledger__item--${payment.methodType}`,
                  // In a narrow column the armed row moves its two buttons onto a
                  // line of their own instead of squeezing the chip (see index.css).
                  armed && 'payment-ledger__item--armed'
                )}
              >
                <span className="payment-ledger__chip">
                  <span className="payment-ledger__method" aria-hidden="true">
                    {payment.methodType === 'card' ? '▭' : '◎'}
                  </span>
                  {paymentChipLabel(payment, currency)}
                </span>
                {payment.adopted ? (
                  // Paid by the guest in the cloud (QR) before the till took the bill over: the
                  // gateway refuses to void it, so no button promises otherwise.
                  <span className="payment-ledger__note">QR uplata</span>
                ) : !canVoid ? null : armed ? (
                  <span className="payment-ledger__confirm">
                    <button
                      type="button"
                      className="payment-ledger__button payment-ledger__button--danger"
                      onClick={() => void confirmVoid(payment.id)}
                    >
                      Potvrdi storno
                    </button>
                    <button type="button" className="payment-ledger__button" onClick={disarm}>
                      Odustani
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="payment-ledger__button"
                    disabled={voidLocked}
                    onClick={() => arm(payment.id)}
                  >
                    {voidingId === payment.id ? 'Storniranje…' : 'Storniraj'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
