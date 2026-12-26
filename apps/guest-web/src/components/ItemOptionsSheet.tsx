import { useMemo, useRef, useState } from 'react';
import { useDialogA11y } from '@/hooks/useDialogA11y';
import type { Product } from '@/stores/catalog';
import { formatMinor } from '@/utils/money';
import { useT } from '@/i18n';
import { useSessionStore } from '@/stores/session';
import { pickDescription } from '@/utils/allergens';
import { AllergenInfo } from './AllergenInfo';
import {
  defaultSelection,
  modifierDeltaMinor,
  selectedModifiers,
  sortedGroups,
  toggleModifier,
  unmetGroupIds,
  type CartModifier,
} from '@/utils/modifierSelection';

interface Props {
  product: Product;
  currency: string;
  onAdd: (modifiers: CartModifier[], note: string) => void;
  onClose: () => void;
}

/** Bottom sheet: the guest's choices (size, milk, extras) and a note for the kitchen. */
export function ItemOptionsSheet({ product, currency, onAdd, onClose }: Props) {
  const sheetRef = useRef<HTMLDivElement>(null);
  useDialogA11y(sheetRef, onClose);
  const { t, lang } = useT();
  const menuFlags = useSessionStore((s) => s.session?.menu);
  const showAllergens = menuFlags?.showAllergens === true;
  const showDescriptions = menuFlags?.showDescriptions === true;
  const groups = useMemo(() => sortedGroups(product.modifierGroups), [product]);
  const [selection, setSelection] = useState(() => defaultSelection(groups));
  const [note, setNote] = useState('');
  const [tried, setTried] = useState(false);

  const unmet = unmetGroupIds(groups, selection);
  const mods = selectedModifiers(groups, selection);
  const unit = product.basePriceMinor + modifierDeltaMinor(mods);

  function submit() {
    if (unmet.length > 0) {
      setTried(true);
      return;
    }
    onAdd(mods, note);
  }

  return (
    <>
      <div className="cart-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        ref={sheetRef}
        tabIndex={-1}
        className="cart-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={product.name}
      >
        <div className="cart-sheet-handle" aria-hidden="true" />
        <h2 className="cart-sheet-title">{product.name}</h2>
        {showDescriptions && pickDescription(product, lang) && (
          <p className="option-sheet-desc">{pickDescription(product, lang)}</p>
        )}
        {showAllergens && (
          <>
            <AllergenInfo product={product} detail />
            <p className="allergen-disclaimer">{t('allergen.disclaimer')}</p>
          </>
        )}

        <div className="option-sheet-body">
          {groups.map((group) => {
            const chosen = selection[group.id] ?? [];
            const need = group.isRequired || group.minSelect > 0;
            const hint =
              group.maxSelect === 1
                ? need
                  ? t('options.pickOne')
                  : t('options.optional')
                : `${group.maxSelect === null ? t('options.unlimited') : t('options.upTo', { max: group.maxSelect })}${need ? ` · ${t('options.atLeast', { min: Math.max(group.minSelect, 1) })}` : ''}`;
            return (
              <section
                key={group.id}
                className={`option-group${tried && unmet.includes(group.id) ? ' option-group--unmet' : ''}`}
              >
                <h3 className="option-group-title">
                  {group.name} <span className="option-group-hint">{hint}</span>
                </h3>
                <div className="option-chips" role="group" aria-label={group.name}>
                  {[...group.modifiers]
                    .sort((a, b) => a.displayOrder - b.displayOrder)
                    .map((m) => {
                      const on = chosen.includes(m.id);
                      const full =
                        !on &&
                        group.maxSelect !== null &&
                        group.maxSelect > 1 &&
                        chosen.length >= group.maxSelect;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`option-chip${on ? ' option-chip--on' : ''}`}
                          aria-pressed={on}
                          disabled={full}
                          onClick={() => setSelection((s) => toggleModifier(s, group, m.id))}
                        >
                          {m.name}
                          {m.priceDeltaMinor !== 0 && (
                            <span className="option-chip-price">
                              {m.priceDeltaMinor > 0 ? '+' : ''}
                              {formatMinor(m.priceDeltaMinor, currency)}
                            </span>
                          )}
                        </button>
                      );
                    })}
                </div>
              </section>
            );
          })}

          <section className="option-group">
            <label className="option-group-title" htmlFor="guest-item-note">
              {t('options.note')} <span className="option-group-hint">{t('options.optional')}</span>
            </label>
            <input
              id="guest-item-note"
              className="option-note-input"
              type="text"
              maxLength={200}
              placeholder={t('options.notePlaceholder')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </section>
        </div>

        {tried && unmet.length > 0 && (
          <p className="option-error" role="alert">
            {t('options.required')}
          </p>
        )}
        <button type="button" className="guest-submit-button" onClick={submit}>
          {t('options.add', { price: formatMinor(unit, currency) })}
        </button>
      </div>
    </>
  );
}
