import { useState } from 'react';
import { TouchButton } from '@/components';
import {
  copyFiscalInvoice,
  type FiscalComplianceMode,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { resolveFiscalUiOutcome, type FiscalUiOutcome } from '@/services/fiscalComplianceUi';
import { copyEligibility, outcomeFromError, useSingleFlight } from './fiscalFlow';
import { OutcomeNotice } from './OutcomeNotice';

interface CopyDialogProps {
  document: FiscalDocumentListItem;
  mode: FiscalComplianceMode;
  employeeId: string | undefined;
  onClose(changed: boolean): void;
}

/**
 * Kopija of a fiscal document. Each copy is its own legal document, so the button is locked
 * after the first attempt: a second tap after a lost response would create a duplicate (the
 * gateway also dedupes identical copies within a short window, but the till must not rely on it).
 */
export function CopyDialog({ document, mode, employeeId, onClose }: CopyDialogProps) {
  const copy = useSingleFlight();
  const [outcome, setOutcome] = useState<FiscalUiOutcome | null>(null);
  const [attempted, setAttempted] = useState(false);
  const eligibility = copyEligibility(document);

  async function handleCopy() {
    if (!eligibility.ok || attempted || !employeeId) return;
    await copy.run(async () => {
      setAttempted(true);
      try {
        setOutcome(
          resolveFiscalUiOutcome(
            mode,
            await copyFiscalInvoice(document.id, employeeId ?? ''),
            'copy'
          )
        );
      } catch (error) {
        setOutcome(outcomeFromError(error, mode, 'copy'));
      }
    });
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Kopija računa">
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Kopija računa</h2>
        </div>
        <div className="item-dialog-body">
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
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton
            variant="secondary"
            size="lg"
            disabled={copy.busy}
            onClick={() => onClose(attempted)}
          >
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
    </div>
  );
}
