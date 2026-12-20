import { useState } from 'react';
import { clsx } from 'clsx';
import { TouchButton } from '@/components';
import { formatMinor } from '@/utils/money';
import {
  MAX_ITEM_PARTS,
  MIN_ITEM_PARTS,
  buildAllocations,
  claimAmount,
  selectionTotal,
  type Allocation,
  type ItemBalance,
  type LineClaim,
  type Selection,
} from './itemSplitMath';
import './SplitByItemsPanel.css';

export interface SplitLine {
  orderItemId: string;
  name: string;
  quantity: number;
}

interface SplitByItemsPanelProps {
  lines: ReadonlyArray<SplitLine>;
  /** From GET /orders/:id/item-balances online, or localBalances() offline. */
  balances: ReadonlyArray<ItemBalance>;
  currency: string;
  submitting?: boolean;
  /** Receives exactly what the payment should be allocated to; the total is their sum. */
  onConfirm(allocations: Allocation[], totalMinor: number): void;
}

/**
 * Pick the lines this guest pays, or one of N shares of a line (a bottle of wine for four).
 * Controlled by data only: it fetches nothing and books nothing, so the same panel serves the
 * online and the offline balances. Not mounted anywhere yet: PaymentPage will render it behind
 * config.features.splitByItems once the gateway endpoint is merged.
 */
export function SplitByItemsPanel({
  lines,
  balances,
  currency,
  submitting = false,
  onConfirm,
}: SplitByItemsPanelProps) {
  const [selection, setSelection] = useState<Selection>({});
  const byId = new Map(balances.map((b) => [b.orderItemId, b]));
  const totalMinor = selectionTotal(balances, selection);

  function setClaim(id: string, claim: LineClaim | null) {
    setSelection((prev) => {
      const next = { ...prev };
      if (claim) next[id] = claim;
      else delete next[id];
      return next;
    });
  }

  function toggle(id: string) {
    setClaim(id, selection[id] ? null : { kind: 'all' });
  }

  function changeParts(id: string, delta: number) {
    const current = selection[id];
    const parts = current?.kind === 'share' ? current.parts : 1;
    const nextParts = Math.min(MAX_ITEM_PARTS, Math.max(1, parts + delta));
    // One part is the whole remainder again; below the minimum a share makes no sense.
    setClaim(
      id,
      nextParts < MIN_ITEM_PARTS ? { kind: 'all' } : { kind: 'share', parts: nextParts, index: 0 }
    );
  }

  return (
    <section className="split-items" aria-label="Podela po stavkama">
      <ul className="split-items__list">
        {lines.map((line) => {
          const balance = byId.get(line.orderItemId);
          if (!balance) return null;
          const claim = selection[line.orderItemId];
          const paid = balance.remainingMinor === 0;
          return (
            <li
              key={line.orderItemId}
              className={clsx(
                'split-items__line',
                claim && 'split-items__line--selected',
                paid && 'split-items__line--paid'
              )}
            >
              <button
                type="button"
                className="split-items__pick"
                aria-pressed={Boolean(claim)}
                disabled={paid || submitting}
                onClick={() => toggle(line.orderItemId)}
              >
                <span className="split-items__name">
                  {line.quantity} × {line.name}
                  <span className="split-items__meta">
                    {paid
                      ? 'Plaćeno'
                      : balance.allocatedMinor > 0
                        ? `Preostalo ${formatMinor(balance.remainingMinor, currency)} od ${formatMinor(balance.lineTotalMinor, currency)}`
                        : formatMinor(balance.lineTotalMinor, currency)}
                  </span>
                </span>
                <span className="split-items__amount">
                  {claim ? formatMinor(claimAmount(balance, claim), currency) : ''}
                </span>
              </button>
              {claim && !paid && (
                <div className="split-items__shares">
                  <span>Deli na</span>
                  <span className="split-items__stepper">
                    <button
                      type="button"
                      className="split-items__step"
                      aria-label="Manje delova"
                      disabled={submitting || claim.kind === 'all'}
                      onClick={() => changeParts(line.orderItemId, -1)}
                    >
                      −
                    </button>
                    <output aria-live="polite">{claim.kind === 'share' ? claim.parts : 1}</output>
                    <button
                      type="button"
                      className="split-items__step"
                      aria-label="Više delova"
                      disabled={
                        submitting || (claim.kind === 'share' && claim.parts >= MAX_ITEM_PARTS)
                      }
                      onClick={() =>
                        changeParts(line.orderItemId, claim.kind === 'all' ? MIN_ITEM_PARTS : 1)
                      }
                    >
                      +
                    </button>
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="split-items__footer">
        <span>
          Za naplatu{' '}
          <strong className="split-items__total">{formatMinor(totalMinor, currency)}</strong>
        </span>
        <TouchButton
          variant="success"
          disabled={submitting || totalMinor <= 0}
          onClick={() => onConfirm(buildAllocations(balances, selection), totalMinor)}
        >
          Naplati
        </TouchButton>
      </div>
    </section>
  );
}
