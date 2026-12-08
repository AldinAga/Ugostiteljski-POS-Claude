import { useState } from 'react';
import { TouchButton } from '@/components';
import {
  refundFiscalInvoice,
  type FiscalComplianceMode,
  type FiscalDocument,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { formatMinor } from '@/utils/money';
import { CashOutAction } from './CashOutAction';
import { DialogShell } from './DialogShell';
import { outcomeFromError, refundEligibility, useListCheck, useSingleFlight } from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface RefundDialogProps {
  document: FiscalDocumentListItem;
  mode: FiscalComplianceMode;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
  /** An earlier attempt on this document ended unknown: it may already exist. */
  warnPossiblyIssued: boolean;
  /** Re-reads the list (also refreshing the screen); null when the gateway cannot be asked. */
  loadList(): Promise<FiscalDocumentListItem[] | null>;
  /** `changed`: a storno was attempted (re-read the list); `unknown`: its outcome is not known. */
  onClose(changed: boolean, unknown: boolean): void;
}

/**
 * Storno (full refund) of one fiscal document. The fiscal storno and the money going out of the
 * till are TWO explicit steps (owner decision): the fiscal document never claims money moved,
 * and a failed storno never implies a payout. Step 2 lives in CashOutAction, which is also
 * offered later on the storno's row in the list.
 */
export function RefundDialog({
  document,
  mode,
  currency,
  locationId,
  employeeId,
  warnPossiblyIssued,
  loadList,
  onClose,
}: RefundDialogProps) {
  const storno = useSingleFlight();
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [refundDoc, setRefundDoc] = useState<FiscalDocument | null>(null);
  const [attempted, setAttempted] = useState(false);
  const listCheck = useListCheck(document, 'refund', loadList);

  // Re-checked here, not only where the button is drawn: a stale list must not offer a second storno.
  const eligibility = refundEligibility(document);
  const amount = formatMinor(document.total_amount_minor, currency);
  const when = document.sdc_date_time
    ? new Date(document.sdc_date_time).toLocaleString('sr-RS')
    : '';
  const unknown = outcome?.kind === 'unknown';
  const close = () => onClose(attempted, unknown);

  async function handleRefund() {
    if (!eligibility.ok || attempted || !employeeId) return;
    await storno.run(async () => {
      setAttempted(true);
      try {
        const result = await refundFiscalInvoice(document.id, employeeId);
        setRefundDoc(result);
        setOutcome(resolveFiscalUiOutcome(mode, result, 'refund'));
      } catch (error) {
        setOutcome(outcomeFromError(error, mode, 'refund'));
      }
    });
  }

  return (
    <DialogShell label="Storno računa" onEscape={storno.busy ? undefined : close}>
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Storno računa</h2>
        </div>
        <div className="item-dialog-body">
          {warnPossiblyIssued && !attempted && (
            <div className="banner banner--warning" role="alert">
              Moguće da je storno već izdat — osvežite listu.
            </div>
          )}
          {!eligibility.ok ? (
            <div className="banner banner--warning" role="alert">
              {eligibility.reason ?? 'Za ovaj dokument storno nije moguć.'}
            </div>
          ) : (
            <p>
              Storniraćete fiskalni račun br. {document.invoice_number} od {when}, iznos {amount}.
              Ova radnja se ne može poništiti.
            </p>
          )}
          {storno.busy && <p role="status">Fiskalizacija storna…</p>}
          {outcome && <OutcomeNotice outcome={outcome} />}
          {unknown && (
            <div>
              <TouchButton
                variant="secondary"
                size="md"
                disabled={listCheck.busy}
                onClick={() => void listCheck.check()}
              >
                Proveri listu
              </TouchButton>
              {listCheck.result && <p role="status">{listCheck.result}</p>}
            </div>
          )}
          {outcome?.kind === 'success' && refundDoc && (
            <CashOutAction
              refundId={refundDoc.id}
              refundNumber={refundDoc.invoice_number}
              amountMinor={document.total_amount_minor}
              tender={refundDoc.payments}
              currency={currency}
              locationId={locationId}
              employeeId={employeeId}
            />
          )}
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton variant="secondary" size="lg" disabled={storno.busy} onClick={close}>
            {attempted ? 'Zatvori' : 'Odustani'}
          </TouchButton>
          {eligibility.ok && !attempted && (
            <TouchButton
              variant="danger"
              size="lg"
              disabled={storno.busy}
              onClick={() => void handleRefund()}
            >
              Storniraj
            </TouchButton>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
