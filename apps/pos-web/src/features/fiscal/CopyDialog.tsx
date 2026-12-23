import { useState } from 'react';
import { TouchButton } from '@/components';
import {
  copyFiscalInvoice,
  type FiscalComplianceMode,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { DialogShell } from './DialogShell';
import {
  copyEligibility,
  outcomeAfterEarlierUnknown,
  useListCheck,
  useSingleFlight,
} from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface CopyDialogProps {
  document: FiscalDocumentListItem;
  mode: FiscalComplianceMode;
  employeeId: string | undefined;
  /** An earlier attempt on this document ended unknown: it may already exist. */
  warnPossiblyIssued: boolean;
  /** Re-reads the list (also refreshing the screen); null when the gateway cannot be asked. */
  loadList(): Promise<FiscalDocumentListItem[] | null>;
  onClose(changed: boolean, unknown: boolean): void;
}

/**
 * Kopija of a fiscal document. Each copy is its own legal document, so the button is locked
 * after the first attempt: a second tap after a lost response would create a duplicate (the
 * gateway also dedupes identical copies within a short window, but the till must not rely on it).
 */
export function CopyDialog({
  document,
  mode,
  employeeId,
  warnPossiblyIssued,
  loadList,
  onClose,
}: CopyDialogProps) {
  const copy = useSingleFlight();
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [attempted, setAttempted] = useState(false);
  const listCheck = useListCheck(document, 'copy', loadList);
  const eligibility = copyEligibility(document);
  const unknown = outcome?.kind === 'unknown';
  const close = () => onClose(attempted, unknown);

  async function handleCopy() {
    if (!eligibility.ok || attempted || !employeeId) return;
    await copy.run(async () => {
      setAttempted(true);
      try {
        setOutcome(
          resolveFiscalUiOutcome(mode, await copyFiscalInvoice(document.id, employeeId), 'copy')
        );
      } catch (error) {
        // An earlier attempt that ended unknown may exist: this refusal does not say it did not.
        setOutcome(outcomeAfterEarlierUnknown(error, mode, 'copy', warnPossiblyIssued));
      }
    });
  }

  return (
    <DialogShell label="Kopija računa" onEscape={copy.busy ? undefined : close}>
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Kopija računa</h2>
        </div>
        <div className="item-dialog-body">
          {warnPossiblyIssued && !attempted && (
            <div className="banner banner--warning" role="alert">
              Moguće da je kopija već izdata — osvežite listu.
            </div>
          )}
          {!eligibility.ok ? (
            <div className="banner banner--warning" role="alert">
              {eligibility.reason ?? 'Za ovaj dokument kopija nije moguća.'}
            </div>
          ) : (
            <p>
              Izdaćete KOPIJU računa br. {document.invoice_number}. Kopija se štampa sa oznakom
              KOPIJA i evidentira kod Poreske uprave.
            </p>
          )}
          {copy.busy && <p role="status">Izdavanje kopije…</p>}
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
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton variant="secondary" size="lg" disabled={copy.busy} onClick={close}>
            {attempted ? 'Zatvori' : 'Odustani'}
          </TouchButton>
          {eligibility.ok && !attempted && (
            <TouchButton
              variant="primary"
              size="lg"
              disabled={copy.busy}
              onClick={() => void handleCopy()}
            >
              Izdaj kopiju
            </TouchButton>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
