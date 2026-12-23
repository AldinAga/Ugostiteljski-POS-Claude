import { useRef, useState } from 'react';
import { TouchButton } from '@/components';
import { issueAdvance, type FiscalComplianceMode, type PaymentType } from '@/services/fiscal';
import {
  resolveFiscalUiOutcome,
  resolveFiscalUiOutcomeForError,
  type FiscalUiOutcome,
} from '@/services/fiscalComplianceUi';
import { config } from '@/utils/config';
import { formatMinor } from '@/utils/money';
import { getActiveTenantId } from '@/utils/tenant';
import { DialogShell } from './DialogShell';
import { outcomeFromError, useSingleFlight } from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface AdvanceDialogProps {
  mode: FiscalComplianceMode;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
  /** Set when an earlier attempt ended unknown: the SAME key and amount are re-sent. */
  initial?: AdvanceDraft;
  /** The key to keep: called with the draft BEFORE each request is sent. The owner persists it. */
  onDraft(draft: AdvanceDraft): void;
  /** A definitive answer arrived (or the cashier discarded the attempt): free exactly this key. */
  onRelease(key: string): void;
  /** A draft is returned only while the outcome is unknown; null once it is definitive. */
  onClose(unresolved: AdvanceDraft | null): void;
}

export interface AdvanceDraft {
  key: string;
  amountText: string;
  paymentType: PaymentType;
}

/** "1200" or "1.200,50" or "1200,5" (whole dinars + optional 1-2 decimals) -> minor units, else null. */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper, imported by tests and sibling modules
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
  initial,
  onDraft,
  onRelease,
  onClose,
}: AdvanceDialogProps) {
  const issue = useSingleFlight();
  const [amountText, setAmountText] = useState(initial?.amountText ?? '');
  const [paymentType, setPaymentType] = useState<PaymentType>(initial?.paymentType ?? 'Cash');
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [attempted, setAttempted] = useState(false);
  // cancellable only while waiting between tries; a request already sent is never cut off.
  const [retry, setRetry] = useState<{ text: string; cancellable: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The key outlives the dialog while the outcome is unknown (the parent keeps it), so a retry --
  // also after closing and reopening -- cannot become a second advance.
  const [advanceKey] = useState(() => initial?.key ?? crypto.randomUUID());
  const resuming = !!initial && !attempted;
  // True once any request with this key ended unknown (or the dialog resumed one that did).
  const everUnknown = useRef(!!initial);

  const amountMinor = parseAmountMinor(amountText);
  // The key is kept while the advance is unresolved: an unknown outcome, or a resumed draft the
  // cashier has not sent yet (closing that one with "Odustani" must not throw the key away, the
  // earlier request may have been issued). Only a definitive answer, or a fresh dialog nothing was
  // sent from, releases it.
  const unresolved = outcome ? outcome.kind === 'unknown' : resuming;
  const close = () => onClose(unresolved ? { key: advanceKey, amountText, paymentType } : null);

  async function handleIssue() {
    if (amountMinor === null || (attempted && outcome?.kind !== 'unknown')) return;
    if (!employeeId) return;
    await issue.run(async () => {
      setAttempted(true);
      setRetry(null);
      const controller = new AbortController();
      abortRef.current = controller;
      // Stored BEFORE the request leaves: a reload, back or sign-out while it is in flight must
      // still find the key, because that request may be issued without the till ever hearing.
      onDraft({ key: advanceKey, amountText, paymentType });
      let result: FiscalUiOutcome;
      try {
        const { document } = await issueAdvance({
          advanceKey,
          tenantId: getActiveTenantId(),
          locationId: locationId ?? undefined,
          amountMinor,
          paymentType,
          taxLabel: config.fiscal.defaultTaxLabel,
          cashier: employeeId,
          options: {
            signal: controller.signal,
            onRetry: (n, max) =>
              setRetry({ text: `Pokušavam ponovo ${n}/${max}`, cancellable: true }),
            onResend: () => setRetry((r) => (r ? { ...r, cancellable: false } : r)),
          },
        });
        result = resolveFiscalUiOutcome(mode, document, 'advance');
      } catch (error) {
        // A cancelled wait is an unknown outcome like any failed call: the same key can be sent again.
        result = outcomeFromError(error, mode, 'advance');
        // A refusal (401, 423, ...) of THIS request says nothing about an earlier unconfirmed one
        // with the same key, which may have been issued: it stays unknown, never "Nije izdato".
        if (everUnknown.current && result.kind === 'not-issued') {
          result = resolveFiscalUiOutcomeForError(mode, 'advance');
        }
      } finally {
        abortRef.current = null;
        setRetry(null);
      }
      if (result.kind === 'unknown') everUnknown.current = true;
      // Only a definitive answer releases the stored key.
      else onRelease(advanceKey);
      setOutcome(result);
    });
  }

  // The only way to give up an unconfirmed advance: a refusal never frees the key (the earlier
  // request may be issued), so a draft the gateway keeps refusing needs the cashier's decision,
  // made after looking at the receipt list.
  const [discarding, setDiscarding] = useState(false);
  const canDiscard = (resuming || outcome?.kind === 'unknown') && !issue.busy;
  function discard() {
    onRelease(advanceKey);
    onClose(null);
  }

  const cancelWait = () => abortRef.current?.abort();

  return (
    <DialogShell
      label="Novi avans"
      onEscape={issue.busy ? (retry?.cancellable ? cancelWait : undefined) : close}
    >
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Novi avans</h2>
        </div>
        <div className="item-dialog-body">
          {resuming && (
            <div className="banner banner--warning" role="alert">
              Prethodni pokušaj nije potvrđen — moguće da je avans već izdat. Osvežite listu ili
              pokušajte ponovo: šalje se isti zahtev (iznos{' '}
              {formatMinor(amountMinor ?? 0, currency)}).
            </div>
          )}
          {!attempted && !confirming && !resuming && (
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
          {issue.busy && <p role="status">Fiskalizacija avansa…{retry ? ` ${retry.text}` : ''}</p>}
          {outcome && <OutcomeNotice outcome={outcome} />}
          {discarding && (
            <div className="banner banner--warning" role="alert">
              Da li ste u „Nedavni računi“ proverili da ovaj avans (
              {formatMinor(amountMinor ?? 0, currency)}) nije izdat? Ako odbacite pokušaj, sledeći
              avans se šalje kao nov, a ovaj bi mogao ostati izdat.
            </div>
          )}
        </div>
        {discarding ? (
          <div className="modal-actions item-dialog-actions">
            <TouchButton variant="secondary" size="lg" onClick={() => setDiscarding(false)}>
              Nazad
            </TouchButton>
            <TouchButton variant="danger" size="lg" onClick={discard}>
              Da, odbaci pokušaj
            </TouchButton>
          </div>
        ) : (
          <div className="modal-actions item-dialog-actions">
            {issue.busy && retry?.cancellable ? (
              <TouchButton variant="secondary" size="lg" onClick={cancelWait}>
                Otkaži
              </TouchButton>
            ) : (
              <TouchButton variant="secondary" size="lg" disabled={issue.busy} onClick={close}>
                {attempted ? 'Zatvori' : 'Odustani'}
              </TouchButton>
            )}
            {!attempted && !confirming && !resuming && (
              <TouchButton
                variant="primary"
                size="lg"
                disabled={amountMinor === null}
                onClick={() => setConfirming(true)}
              >
                Dalje
              </TouchButton>
            )}
            {((!attempted && confirming) || resuming || outcome?.kind === 'unknown') && (
              <TouchButton
                variant="primary"
                size="lg"
                disabled={issue.busy}
                onClick={() => void handleIssue()}
              >
                {resuming || outcome?.kind === 'unknown' ? 'Pokušaj ponovo' : 'Izdaj avans'}
              </TouchButton>
            )}
            {canDiscard && (
              <TouchButton variant="secondary" size="lg" onClick={() => setDiscarding(true)}>
                Odbaci pokušaj
              </TouchButton>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
}
