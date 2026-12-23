import { useMemo, useRef, useState } from 'react';
import type { Product } from '@/stores';
import { formatMinor, formatModifierDelta } from '@/utils/money';
import {
  initialSelection,
  isSelectionComplete,
  normalizeNote,
  prepAreaOf,
  selectedModifiers,
  toggleModifier,
  unitPriceWithModifiers,
  unmetGroups,
  type SelectedModifier,
} from '@/utils/modifierSelection';
import { DialogShell } from '@/features/fiscal/DialogShell';
import { BackToTop } from './BackToTop';
import { ItemNoteField } from './ItemNoteField';
import { TouchButton } from './TouchButton';

interface ItemOptionsModalProps {
  product: Product;
  onConfirm: (
    quantity: number,
    options: { modifiers: SelectedModifier[]; note?: string }
  ) => void | Promise<void>;
  onCancel: () => void;
  isSubmitting?: boolean;
  /** Shown inside the dialog: after a failed add it stays open, above the page's own banner. */
  error?: string | null;
}

const MAX_QUANTITY = 999;

export function ItemOptionsModal({
  product,
  onConfirm,
  onCancel,
  isSubmitting,
  error,
}: ItemOptionsModalProps) {
  const groups = useMemo(() => product.modifierGroups ?? [], [product.modifierGroups]);
  const [selection, setSelection] = useState(() => initialSelection(groups));
  const [quantity, setQuantity] = useState(1);
  const [note, setNote] = useState('');
  const [triedConfirm, setTriedConfirm] = useState(false);

  const selected = useMemo(() => selectedModifiers(groups, selection), [groups, selection]);
  const unmet = unmetGroups(groups, selection);
  const complete = isSelectionComplete(groups, selection);
  const total = unitPriceWithModifiers(product.basePriceMinor, selected) * quantity;

  // Same double-tap latch as QuantityModal (see its comment).
  const confirming = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  function handleConfirm() {
    if (!complete) {
      setTriedConfirm(true);
      return;
    }
    if (confirming.current) return;
    confirming.current = true;
    void Promise.resolve(
      onConfirm(quantity, { modifiers: selected, note: normalizeNote(note) })
    ).finally(() => {
      confirming.current = false;
    });
  }

  return (
    <DialogShell label={product.name} onEscape={isSubmitting ? undefined : onCancel}>
      {/* Same head / scrolling body / pinned actions shape as QuantityModal. */}
      <div className="modal-card item-dialog item-options-modal">
        <div className="item-dialog-head">
          <h2 className="modal-title">{product.name}</h2>
        </div>

        <div className="item-dialog-body" ref={bodyRef}>
          <div className="quantity-stepper">
            <button
              type="button"
              className="quantity-step-button"
              aria-label="Umanji količinu"
              disabled={isSubmitting || quantity <= 1}
              onClick={() => setQuantity((q) => Math.max(1, q - 1))}
            >
              −
            </button>
            <div className="quantity-display">{quantity}</div>
            <button
              type="button"
              className="quantity-step-button"
              aria-label="Uvećaj količinu"
              disabled={isSubmitting || quantity >= MAX_QUANTITY}
              onClick={() => setQuantity((q) => Math.min(MAX_QUANTITY, q + 1))}
            >
              +
            </button>
          </div>

          {groups.map((group) => {
            const missing = triedConfirm && unmet.includes(group.id);
            return (
              <section
                key={group.id}
                className={`item-group${missing ? ' item-group--missing' : ''}`}
              >
                <span className="item-section-title">
                  {group.name}
                  {group.isRequired || group.minSelect > 0
                    ? ' · obavezno'
                    : group.maxSelect === null
                      ? ' · bez ograničenja'
                      : group.maxSelect > 1
                        ? ` · do ${group.maxSelect}`
                        : ''}
                </span>
                <div className="item-chips" role="group" aria-label={group.name}>
                  {group.modifiers.map((modifier) => {
                    const on = selection[group.id]?.includes(modifier.id) ?? false;
                    return (
                      <button
                        key={modifier.id}
                        type="button"
                        aria-pressed={on}
                        disabled={isSubmitting}
                        className={`item-chip${on ? ' item-chip--on' : ''}`}
                        onClick={() =>
                          setSelection((s) => toggleModifier(groups, s, group.id, modifier.id))
                        }
                      >
                        {modifier.name}
                        {modifier.priceDeltaMinor !== 0 && (
                          <small>
                            {' '}
                            {formatModifierDelta(modifier.priceDeltaMinor, product.currency)}
                          </small>
                        )}
                      </button>
                    );
                  })}
                </div>
                {missing && (
                  <span className="item-group-hint" role="alert">
                    Izaberite opciju
                  </span>
                )}
              </section>
            );
          })}

          <ItemNoteField
            value={note}
            onChange={setNote}
            disabled={isSubmitting}
            prepArea={prepAreaOf(product.kitchenStation)}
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
            {isSubmitting ? 'Dodavanje…' : `Dodaj · ${formatMinor(total, product.currency)}`}
          </TouchButton>
        </div>
      </div>
      <BackToTop scrollRef={bodyRef} inDialog />
    </DialogShell>
  );
}
