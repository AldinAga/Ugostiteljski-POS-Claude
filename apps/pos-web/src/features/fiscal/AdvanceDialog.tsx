import { useState } from 'react';
import { TouchButton } from '@/components';
import { issueAdvance, type FiscalComplianceMode, type PaymentType } from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { config } from '@/utils/config';
import { formatMinor } from '@/utils/money';
import { getActiveTenantId } from '@/utils/tenant';
import { outcomeFromError, useSingleFlight } from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface AdvanceDialogProps {
  mode: FiscalComplianceMode;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
  /** The advance's own key, so the panel can list it again with its real status. */
  onIssued(advanceKey: string): void;
  onClose(): void;
}

/** "1200" or "1.200,50" or "1200,5" (whole dinars + optional 1-2 decimals) -> minor units, else null. */
export function parseAmountMinor(text: string): number | null {
  const cleaned = text.trim().replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, fraction = ''] = cleaned.split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

/**
 * Avans (advance invoice): issue only. It is not the final invoice and nothing here deducts it
 * from one (deferred, owner decision 2026-12-08).
 */
export function AdvanceDialog({
  mode,
  currency,
  locationId,
  employeeId,
  onIssued,
  onClose,
}: AdvanceDialogProps) {
  const issue = useSingleFlight();
  const [amountText, setAmountText] = useState('');
  const [paymentType, setPaymentType] = useState<PaymentType>('Cash');
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [attempted, setAttempted] = useState(false);
  // One key per dialog: a retry after an unknown outcome reuses it, so it cannot become a second advance.
  const [advanceKey] = useState(() => `advance:${crypto.randomUUID()}`);

  const amountMinor = parseAmountMinor(amountText);

  async function handleIssue() {
    if (amountMinor === null || (attempted && outcome?.kind !== 'unknown')) return;
    await issue.run(async () => {
      setAttempted(true);
      // Listed even when the outcome is unknown: the panel then shows what the gateway really holds.
      onIssued(advanceKey);
      try {
        const { document } = await issueAdvance({
          advanceKey,
          tenantId: getActiveTenantId(),
          locationId: locationId ?? undefined,
          amountMinor,
          paymentType,
          taxLabel: config.fiscal.defaultTaxLabel,
          cashier: employeeId,
        });
        setOutcome(resolveFiscalUiOutcome(mode, document, 'advance'));
      } catch (error) {
        setOutcome(outcomeFromError(error, mode, 'advance'));
      }
    });
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Novi avans">
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Novi avans</h2>
        </div>
        <div className="item-dialog-body">
          {!attempted && !confirming && (
            <>
              <label>
                Iznos avansa
                <input
                  type="text"
                  inputMode="decimal"
                  value={amountText}
                  onChange={(e) => setAmountText(e.target.value)}
                  placeholder="npr. 5000"
                />
              </label>
              <label>
                Način plaćanja
                <select
                  value={paymentType}
                  onChange={(e) => setPaymentType(e.target.value as PaymentType)}
                >
                  <option value="Cash">Gotovina</option>
                  <option value="Card">Kartica</option>
                </select>
              </label>
              {amountText.trim() !== '' && amountMinor === null && (
                <div className="banner banner--warning" role="alert">
                  Unesite iznos veći od nule, npr. 5000 ili 1.250,50.
                </div>
              )}
            </>
          )}
          {confirming && !attempted && amountMinor !== null && (
            <p>
              Izdajete AVANSNI račun na {formatMinor(amountMinor, currency)}. Ovo nije konačan
              račun.
            </p>
          )}
          {issue.busy && <p role="status">Fiskalizacija avansa…</p>}
          {outcome && <OutcomeNotice outcome={outcome} />}
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton variant="secondary" size="lg" disabled={issue.busy} onClick={onClose}>
            {attempted ? 'Zatvori' : 'Odustani'}
          </TouchButton>
          {!attempted && !confirming && (
            <TouchButton
              variant="primary"
              size="lg"
              disabled={amountMinor === null}
              onClick={() => setConfirming(true)}
            >
              Dalje
            </TouchButton>
          )}
          {((!attempted && confirming) || outcome?.kind === 'unknown') && (
            <TouchButton
              variant="primary"
              size="lg"
              disabled={issue.busy}
              onClick={() => void handleIssue()}
            >
              {outcome?.kind === 'unknown' ? 'Pokušaj ponovo' : 'Izdaj avans'}
            </TouchButton>
          )}
        </div>
      </div>
    </div>
  );
}
