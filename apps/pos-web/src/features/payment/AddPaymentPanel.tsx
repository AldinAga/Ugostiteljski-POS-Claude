import { useEffect, useRef, useState, type ReactNode } from 'react';
import { clsx } from 'clsx';
import { NumericKeypad, TouchButton } from '@/components';
import { formatMinor } from '@/utils/money';
import { buildCardReference, cashBooking, nextShare } from './paymentMath';

const MAX_AMOUNT_DIGITS = 7; // whole dinars: caps entry well above any realistic bill total
/** The keypad types whole dinars, like the opening float (OpenCashSessionDialog). */
const MINOR_PER_UNIT = 100;
const MIN_SPLIT_PARTS = 2;
const MAX_SPLIT_PARTS = 20;

type Method = 'cash' | 'card';
type ShareMode = 'full' | 'split' | 'custom';
type KeypadTarget = 'tendered' | 'custom';

export type AddPaymentSubmission =
  | { methodType: 'cash'; amountMinor: number; tenderedMinor: number; changeMinor: number }
  | { methodType: 'card'; amountMinor: number; reference: string };

interface AddPaymentPanelProps {
  remainingMinor: number;
  /** Captured payments on the bill; drives how many split shares are still unpaid. */
  paymentsCount: number;
  currency: string;
  submitting: boolean;
  /** Ruling R1: cash needs an open shift. Card is never blocked by this. */
  cashBlocked: boolean;
  /**
   * The shift lookup has not answered yet. Cash waits for it: a cash payment sent now would
   * carry no cashSessionId, write no sale movement, and leave the shift's expected cash short.
   */
  cashLoading?: boolean;
  cashNotice?: ReactNode;
  /**
   * Split by items: the amount is already decided by the lines the cashier picked, so the share
   * chooser is hidden and exactly this amount is booked (the label says what it is for).
   */
  fixedDueMinor?: number;
  /** Resolves true when the payment was recorded (the panel then clears its inputs). */
  onSubmit(submission: AddPaymentSubmission): Promise<boolean>;
}

// Paras are never typed: a cashier who taps 1000 means 1.000 din., not 10,00. An exact amount
// with paras (a split share) is still paid in full by leaving "Primljeno" empty.
const digitsToMinor = (digits: string) => (digits === '' ? 0 : Number(digits) * MINOR_PER_UNIT);

/**
 * Takes the next payment on the bill: tender (cash / card), how much of the debt it covers
 * (the whole rest, the next of N equal shares, or a typed amount) and, for cash, what the guest
 * handed over. Only the share is ever booked; cash above it is change.
 *
 * Split bookkeeping is derived, not counted: the share for the next guest is always
 * nextShare(remaining, partsLeft), where partsLeft is the split count minus the payments
 * captured since the split was chosen. A guest who pays a custom amount rebalances the rest,
 * and a voided payment gives its share back — both without any extra state to keep in sync.
 */
export function AddPaymentPanel({
  remainingMinor,
  paymentsCount,
  currency,
  submitting,
  cashBlocked,
  cashLoading = false,
  cashNotice,
  fixedDueMinor,
  onSubmit,
}: AddPaymentPanelProps) {
  const fixed = fixedDueMinor !== undefined;
  const [method, setMethod] = useState<Method>(cashBlocked ? 'card' : 'cash');
  const [pickedShareMode, setShareMode] = useState<ShareMode>('full');
  const shareMode: ShareMode = fixed ? 'full' : pickedShareMode;
  const [splitParts, setSplitParts] = useState(3);
  const [splitBaseCount, setSplitBaseCount] = useState(0);
  const [customDigits, setCustomDigits] = useState('');
  const [tenderDigits, setTenderDigits] = useState('');
  const [keypadTarget, setKeypadTarget] = useState<KeypadTarget>('tendered');
  const [last4, setLast4] = useState('');
  const [authCode, setAuthCode] = useState('');
  const userPickedMethod = useRef(false);

  // The shift lookup resolves after first render: move off a blocked cash tab once, but never
  // override a tender the cashier chose.
  useEffect(() => {
    if (cashBlocked && method === 'cash' && !userPickedMethod.current) setMethod('card');
    if (!cashBlocked && method === 'card' && !userPickedMethod.current) setMethod('cash');
  }, [cashBlocked, method]);

  const partsPaid = Math.max(0, paymentsCount - splitBaseCount);
  const partsLeft = Math.max(1, splitParts - partsPaid);
  const customMinor = digitsToMinor(customDigits);
  const typedTenderMinor = digitsToMinor(tenderDigits);

  const dueMinor =
    fixedDueMinor !== undefined
      ? fixedDueMinor
      : shareMode === 'full'
        ? remainingMinor
        : shareMode === 'split'
          ? nextShare(remainingMinor, partsLeft)
          : customMinor;
  // Nothing typed means the guest paid exactly: waiters confirm cash straight away and work out
  // the change in their heads rather than typing what they were handed.
  const tenderedMinor = typedTenderMinor > 0 ? typedTenderMinor : dueMinor;
  const overRemaining = dueMinor > remainingMinor;
  const { bookedMinor, changeMinor } = cashBooking(tenderedMinor, dueMinor);

  const canPayCash = !submitting && !cashBlocked && !cashLoading && !overRemaining && dueMinor > 0;
  const canPayCard = !submitting && !overRemaining && dueMinor > 0;

  const effectiveTarget: KeypadTarget =
    method === 'card' ? 'custom' : shareMode === 'custom' ? keypadTarget : 'tendered';
  const showKeypad = method === 'cash' || shareMode === 'custom';

  function pickMethod(next: Method) {
    userPickedMethod.current = true;
    setMethod(next);
  }

  function pickShareMode(next: ShareMode) {
    setShareMode(next);
    if (next === 'split') setSplitBaseCount(paymentsCount);
    if (next === 'custom') setKeypadTarget('custom');
    if (next !== 'custom') setKeypadTarget('tendered');
  }

  function changeSplit(delta: number) {
    setSplitParts((n) => Math.min(MAX_SPLIT_PARTS, Math.max(MIN_SPLIT_PARTS, n + delta)));
    if (shareMode !== 'split') {
      setShareMode('split');
      setSplitBaseCount(paymentsCount);
      setKeypadTarget('tendered');
    }
  }

  const editTarget = (fn: (prev: string) => string) =>
    effectiveTarget === 'custom' ? setCustomDigits(fn) : setTenderDigits(fn);

  async function submit() {
    const submission: AddPaymentSubmission =
      method === 'cash'
        ? { methodType: 'cash', amountMinor: bookedMinor, tenderedMinor, changeMinor }
        : {
            methodType: 'card',
            amountMinor: dueMinor,
            reference: buildCardReference({ last4, authCode }),
          };
    const recorded = await onSubmit(submission);
    if (recorded) {
      setTenderDigits('');
      setCustomDigits('');
      setLast4('');
      setAuthCode('');
      if (shareMode === 'custom') setKeypadTarget('custom');
    }
  }

  return (
    <section className="add-payment" aria-label="Nova uplata">
      <div className="segmented" role="group" aria-label="Način plaćanja">
        <button
          type="button"
          className="segmented__option"
          aria-pressed={method === 'cash'}
          onClick={() => pickMethod('cash')}
        >
          Gotovina
        </button>
        <button
          type="button"
          className="segmented__option"
          aria-pressed={method === 'card'}
          onClick={() => pickMethod('card')}
        >
          Kartica
        </button>
      </div>
      {/* Shown on both tabs: when the till opens on card, this says why cash is unavailable. */}
      {cashBlocked && cashNotice}

      <div className="share-modes" role="group" aria-label="Iznos uplate" hidden={fixed}>
        <button
          type="button"
          className="share-mode"
          aria-pressed={shareMode === 'full'}
          onClick={() => pickShareMode('full')}
        >
          Ceo ostatak
        </button>
        <div className={clsx('share-mode share-mode--split', shareMode === 'split' && 'is-active')}>
          <button
            type="button"
            className="share-mode__step"
            aria-label="Manje delova"
            disabled={splitParts <= MIN_SPLIT_PARTS}
            onClick={() => changeSplit(-1)}
          >
            −
          </button>
          <button
            type="button"
            className="share-mode__label"
            aria-pressed={shareMode === 'split'}
            onClick={() => pickShareMode('split')}
          >
            Podeli na {splitParts}
          </button>
          <button
            type="button"
            className="share-mode__step"
            aria-label="Više delova"
            disabled={splitParts >= MAX_SPLIT_PARTS}
            onClick={() => changeSplit(1)}
          >
            +
          </button>
        </div>
        <button
          type="button"
          className="share-mode"
          aria-pressed={shareMode === 'custom'}
          onClick={() => pickShareMode('custom')}
        >
          Drugi iznos
        </button>
      </div>

      <div className="add-payment__figures">
        {shareMode === 'custom' ? (
          <button
            type="button"
            className="amount-field"
            aria-pressed={effectiveTarget === 'custom'}
            onClick={() => setKeypadTarget('custom')}
          >
            <span>Iznos uplate</span>
            <span className="amount-field__value">{formatMinor(customMinor, currency)}</span>
          </button>
        ) : (
          <div className="amount-field amount-field--static">
            <span>
              {shareMode === 'split'
                ? `Deo ${Math.min(partsPaid + 1, splitParts)} od ${splitParts}`
                : fixed
                  ? 'Odabrane stavke'
                  : 'Za naplatu'}
            </span>
            <span className="amount-field__value amount-field__value--due">
              {formatMinor(dueMinor, currency)}
            </span>
          </div>
        )}

        {method === 'cash' && (
          <>
            <button
              type="button"
              className="amount-field"
              aria-pressed={effectiveTarget === 'tendered'}
              onClick={() => setKeypadTarget('tendered')}
            >
              <span>Primljeno (gotovina)</span>
              <span className="amount-field__value">{formatMinor(tenderedMinor, currency)}</span>
            </button>
            <div className="amount-field amount-field--static amount-field--change">
              <span>Kusur</span>
              <span className="amount-field__value">{formatMinor(changeMinor, currency)}</span>
            </div>
          </>
        )}
      </div>

      {overRemaining && (
        <p className="add-payment__hint add-payment__hint--error">
          Iznos je veći od preostalog duga (preostalo: {formatMinor(remainingMinor, currency)})
        </p>
      )}
      {method === 'cash' && !overRemaining && tenderedMinor > 0 && tenderedMinor < dueMinor && (
        <p className="add-payment__hint">
          Delimična uplata {formatMinor(bookedMinor, currency)} — ostaje{' '}
          {formatMinor(remainingMinor - bookedMinor, currency)}
        </p>
      )}

      {method === 'card' && (
        <div className="card-fields">
          <label className="card-field">
            <span>Poslednje 4 cifre (opciono)</span>
            <input
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              value={last4}
              onChange={(e) => setLast4(e.target.value.replace(/\D/g, ''))}
            />
          </label>
          <label className="card-field">
            <span>Autorizacioni kod (opciono)</span>
            <input
              autoComplete="off"
              autoCapitalize="characters"
              maxLength={12}
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value.toUpperCase())}
            />
          </label>
        </div>
      )}

      {showKeypad && (
        <NumericKeypad
          disabled={submitting}
          onDigit={(digit) =>
            editTarget((prev) => (prev.length < MAX_AMOUNT_DIGITS ? prev + digit : prev))
          }
          onBackspace={() => editTarget((prev) => prev.slice(0, -1))}
          onClear={() => editTarget(() => '')}
        />
      )}

      {/* Pinned to the bottom of whatever scrolls (index.css: .add-payment__submit), so the
          one action this screen exists for is never below the fold, whatever the viewport. */}
      <div className="add-payment__submit">
        {method === 'cash' ? (
          <TouchButton
            variant="primary"
            size="xl"
            fullWidth
            disabled={!canPayCash}
            aria-busy={cashLoading || undefined}
            onClick={() => void submit()}
          >
            {submitting ? (
              'Obrada plaćanja…'
            ) : cashLoading ? (
              <span className="add-payment__pending">
                <span className="spinner spinner--inline" aria-hidden="true" />
                Provera smene…
              </span>
            ) : (
              'Naplati gotovinom'
            )}
          </TouchButton>
        ) : (
          <TouchButton
            variant="primary"
            size="xl"
            fullWidth
            disabled={!canPayCard}
            onClick={() => void submit()}
          >
            {submitting ? 'Obrada plaćanja…' : 'Plaćeno na terminalu'}
          </TouchButton>
        )}
      </div>
    </section>
  );
}
