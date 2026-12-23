import { useRef, useState } from 'react';
import { normalizeNote, type PrepArea } from '@/utils/modifierSelection';
import { DialogShell } from '@/features/fiscal/DialogShell';
import { BackToTop } from './BackToTop';
import { ItemNoteField } from './ItemNoteField';
import { NumericKeypad } from './NumericKeypad';
import { TouchButton } from './TouchButton';

interface QuantityModalProps {
  productName: string;
  /** Where the product is made, for the note's quick chips and heading. */
  prepArea: PrepArea;
  onConfirm: (quantity: number, note?: string) => void | Promise<void>;
  onCancel: () => void;
  isSubmitting?: boolean;
  /** Shown inside the dialog: after a failed add it stays open, above the page's own banner. */
  error?: string | null;
}

const MAX_QUANTITY_DIGITS = 3; // caps entry at 999

export function QuantityModal({
  productName,
  prepArea,
  onConfirm,
  onCancel,
  isSubmitting,
  error,
}: QuantityModalProps) {
  const [digits, setDigits] = useState('');
  const [note, setNote] = useState('');
  const quantity = digits === '' ? 1 : Math.max(1, Number(digits));
  const maxQuantity = 10 ** MAX_QUANTITY_DIGITS - 1;

  function handleDecrement() {
    if (quantity <= 1) return;
    setDigits(String(quantity - 1));
  }

  function handleIncrement() {
    if (quantity >= maxQuantity) return;
    setDigits(String(quantity + 1));
  }

  /**
   * Re-entrancy latch for the confirm button. `disabled={isSubmitting}` is only a visual /
   * loading affordance: it travels through a React state round-trip, so on a rapid double-tap
   * the second click event is dispatched before the re-render that applies `disabled` has
   * committed — and both taps reach `onConfirm`. A ref is set synchronously inside the
   * handler, so it wins that race and the second tap becomes a no-op.
   */
  const confirming = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  function handleConfirm() {
    if (confirming.current) return;
    confirming.current = true;
    // Release only once the caller's work settles; releasing synchronously would let the
    // second tap of the same double-tap through again.
    void Promise.resolve(onConfirm(quantity, normalizeNote(note))).finally(() => {
      confirming.current = false;
    });
  }

  return (
    <DialogShell label={productName} onEscape={isSubmitting ? undefined : onCancel}>
      {/* Head / scrolling body / pinned actions (index.css: .item-dialog): "Dodaj" never
          leaves the screen, and on a landscape till the note sits beside the keypad. */}
      <div className="modal-card item-dialog quantity-modal">
        <div className="item-dialog-head">
          <h2 className="modal-title">{productName}</h2>
          <p className="modal-subtitle">Unesite količinu (podrazumevano 1)</p>
        </div>
        <div className="item-dialog-body quantity-modal__body" ref={bodyRef}>
          <div className="quantity-modal__entry">
            <div className="quantity-stepper">
              {quantity >= 2 ? (
                <button
                  type="button"
                  className="quantity-step-button"
                  onClick={handleDecrement}
                  disabled={isSubmitting}
                  aria-label="Umanji količinu"
                >
                  −
                </button>
              ) : (
                <span
                  className="quantity-step-button quantity-step-button--placeholder"
                  aria-hidden="true"
                />
              )}
              <div className="quantity-display">{digits === '' ? '1' : digits}</div>
              <button
                type="button"
                className="quantity-step-button"
                onClick={handleIncrement}
                disabled={isSubmitting || quantity >= maxQuantity}
                aria-label="Uvećaj količinu"
              >
                +
              </button>
            </div>

            <NumericKeypad
              disabled={isSubmitting}
              onDigit={(digit) =>
                setDigits((prev) => (prev.length < MAX_QUANTITY_DIGITS ? prev + digit : prev))
              }
              onBackspace={() => setDigits((prev) => prev.slice(0, -1))}
              onClear={() => setDigits('')}
            />
          </div>

          <ItemNoteField
            value={note}
            onChange={setNote}
            disabled={isSubmitting}
            prepArea={prepArea}
          />
        </div>

        {error && (
          <div className="banner banner--error item-dialog-error" role="alert">
            {error}
          </div>
        )}

        <div className="modal-actions item-dialog-actions">
          <TouchButton variant="secondary" size="lg" onClick={onCancel} disabled={isSubmitting}>
            Otkaži
          </TouchButton>
          <TouchButton variant="primary" size="lg" onClick={handleConfirm} disabled={isSubmitting}>
            {isSubmitting ? 'Dodavanje…' : `Dodaj (${quantity})`}
          </TouchButton>
        </div>
      </div>
      <BackToTop scrollRef={bodyRef} inDialog />
    </DialogShell>
  );
}
