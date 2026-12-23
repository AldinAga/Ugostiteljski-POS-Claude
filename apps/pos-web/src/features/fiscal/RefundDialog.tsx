import { useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import {
  getStornoApprovalThreshold,
  refundFiscalInvoice,
  requestStornoApproval,
  StornoApprovalError,
  type FiscalComplianceMode,
  type FiscalDocument,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { clearApprovalAssertion, setApprovalAssertion } from '@/utils/approvalAssertion';
import { formatMinor } from '@/utils/money';
import { CashOutAction } from './CashOutAction';
import { DialogShell } from './DialogShell';
import {
  outcomeAfterEarlierUnknown,
  refundEligibility,
  useListCheck,
  useSingleFlight,
} from './fiscalFlow';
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
  // A supervisor is needed when the total EXCEEDS the location's threshold (default 0: always).
  // null while unknown; the gateway enforces it either way, this only decides what to show.
  const [threshold, setThreshold] = useState<number | null | undefined>(undefined);
  const [forceApproval, setForceApproval] = useState(false);
  const [pin, setPin] = useState('');
  const [approvalError, setApprovalError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void getStornoApprovalThreshold().then((t) => live && setThreshold(t));
    return () => {
      live = false;
    };
  }, []);
  const needsApproval =
    forceApproval || (typeof threshold === 'number' && document.total_amount_minor > threshold);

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
    // Not decided yet: the threshold read is in flight, and a storno sent now could skip the PIN.
    if (threshold === undefined || (needsApproval && pin.length < 4)) return;
    await storno.run(async () => {
      setApprovalError(null);
      setOutcome(null);
      if (needsApproval) {
        // The PIN goes to the cloud once, for this document, and is dropped at once.
        const typed = pin;
        setPin('');
        try {
          setApprovalAssertion(await requestStornoApproval(typed, document.id));
        } catch (error) {
          // Nothing reached the gateway: the cashier may try again.
          setApprovalError(
            error instanceof StornoApprovalError ? error.message : 'Odobrenje nije uspelo.'
          );
          return;
        }
      }
      setAttempted(true);
      try {
        const result = await refundFiscalInvoice(document.id, employeeId);
        setRefundDoc(result);
        setOutcome(resolveFiscalUiOutcome(mode, result, 'refund'));
      } catch (error) {
        const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data
          ?.code;
        if (code === 'APPROVAL_REQUIRED' || code === 'APPROVAL_INVALID') {
          // The gateway refused BEFORE issuing anything: ask for (another) approval and allow a retry.
          setForceApproval(true);
          setAttempted(false);
        }
        // An earlier attempt that ended unknown may exist: this refusal does not say it did not.
        setOutcome(outcomeAfterEarlierUnknown(error, mode, 'refund', warnPossiblyIssued));
      } finally {
        clearApprovalAssertion();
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
          {eligibility.ok && !attempted && needsApproval && (
            <div>
              <label>
                <span>Unesite PIN supervizora</span>
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  aria-label="PIN supervizora"
                  maxLength={12}
                  value={pin}
                  disabled={storno.busy}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                />
              </label>
              {approvalError && <p role="alert">{approvalError}</p>}
            </div>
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
              disabled={storno.busy || threshold === undefined || (needsApproval && pin.length < 4)}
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
