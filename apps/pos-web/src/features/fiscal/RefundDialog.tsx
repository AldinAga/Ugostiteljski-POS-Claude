import { useState } from 'react';
import { TouchButton } from '@/components';
import { apiClient } from '@/api/client';
import { resolveOpenCashSession } from '@/features/payment/useOpenCashSession';
import {
  refundFiscalInvoice,
  type FiscalComplianceMode,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { extractErrorMessage } from '@/utils/errors';
import { formatMinor } from '@/utils/money';
import { outcomeFromError, refundEligibility, useSingleFlight } from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface RefundDialogProps {
  document: FiscalDocumentListItem;
  mode: FiscalComplianceMode;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
  /** `changed`: a storno was attempted, so the caller must re-read the document list. */
  onClose(changed: boolean): void;
}

type CashOut = { state: 'idle' } | { state: 'done' } | { state: 'failed'; message: string };

/**
 * Storno (full refund) of one fiscal document. The fiscal storno and the money going out of the
 * till are TWO explicit steps (owner decision): the fiscal document never claims money moved,
 * and a failed storno never implies a payout.
 */
export function RefundDialog({
  document,
  mode,
  currency,
  locationId,
  employeeId,
  onClose,
}: RefundDialogProps) {
  const storno = useSingleFlight();
  const payout = useSingleFlight();
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [cashOut, setCashOut] = useState<CashOut>({ state: 'idle' });

  // Re-checked here, not only where the button is drawn: a stale list must not offer a second storno.
  const eligibility = refundEligibility(document);
  const amount = formatMinor(document.total_amount_minor, currency);
  const when = document.sdc_date_time
    ? new Date(document.sdc_date_time).toLocaleString('sr-RS')
    : '';

  async function handleRefund() {
    if (!eligibility.ok || attempted || !employeeId) return;
    await storno.run(async () => {
      setAttempted(true);
      try {
        setOutcome(
          resolveFiscalUiOutcome(
            mode,
            await refundFiscalInvoice(document.id, employeeId ?? ''),
            'refund'
          )
        );
      } catch (error) {
        setOutcome(outcomeFromError(error, mode, 'refund'));
      }
    });
  }

  async function handleCashOut() {
    if (!locationId) return;
    await payout.run(async () => {
      try {
        const session = await resolveOpenCashSession(locationId);
        if (session.status !== 'open') {
          setCashOut({
            state: 'failed',
            message: 'Nema poznate otvorene smene — povraćaj novca nije evidentiran.',
          });
          return;
        }
        await apiClient.post(`/payments/cash-sessions/${session.id}/movements`, {
          type: 'refund',
          amountMinor: document.total_amount_minor,
          employeeId,
          note: `Storno računa ${document.invoice_number ?? document.id}`,
        });
        setCashOut({ state: 'done' });
      } catch (error) {
        setCashOut({
          state: 'failed',
          message: `Povraćaj novca nije evidentiran: ${extractErrorMessage(error)}`,
        });
      }
    });
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Storno računa">
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Storno računa</h2>
        </div>
        <div className="item-dialog-body">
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
          {outcome?.kind === 'success' && cashOut.state !== 'done' && (
            <div>
              <p>Evidentirajte povraćaj novca: {amount}.</p>
              <TouchButton
                variant="primary"
                size="lg"
                disabled={payout.busy}
                onClick={() => void handleCashOut()}
              >
                {payout.busy ? 'Evidentiranje…' : 'Evidentiraj povraćaj novca'}
              </TouchButton>
            </div>
          )}
          {cashOut.state === 'done' && (
            <div className="banner banner--success" role="status">
              Povraćaj novca evidentiran.
            </div>
          )}
          {cashOut.state === 'failed' && (
            <div className="banner banner--error" role="alert">
              {cashOut.message}
            </div>
          )}
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton
            variant="secondary"
            size="lg"
            disabled={storno.busy || payout.busy}
            onClick={() => onClose(attempted)}
          >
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
    </div>
  );
}
