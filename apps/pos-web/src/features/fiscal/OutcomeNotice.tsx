import type { FiscalUiOutcome } from '@/services/fiscalComplianceUi';

/**
 * One rendering of a fiscal outcome for all three flows. Only `success` is styled as success;
 * retry-later / not-issued / unknown are warnings and `blocked` an error, so a pending or
 * unknown document can never look like a finished one.
 */
export function OutcomeNotice({ outcome }: { outcome: FiscalUiOutcome }) {
  const variant =
    outcome.kind === 'success' ? 'success' : outcome.kind === 'blocked' ? 'error' : 'warning';
  return (
    <div
      className={`banner banner--${variant}`}
      role={outcome.kind === 'success' ? 'status' : 'alert'}
      data-outcome={outcome.kind}
    >
      {outcome.message}
      {outcome.kind === 'success' && outcome.invoiceNumber && (
        <div>Broj računa: {outcome.invoiceNumber}</div>
      )}
    </div>
  );
}
