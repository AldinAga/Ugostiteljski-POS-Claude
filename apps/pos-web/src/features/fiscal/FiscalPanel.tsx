import { useCallback, useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import {
  getFiscalComplianceMode,
  listFiscalDocuments,
  type FiscalComplianceMode,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { formatMinor } from '@/utils/money';
import { getActiveTenantId } from '@/utils/tenant';
import { AdvanceDialog } from './AdvanceDialog';
import { CopyDialog } from './CopyDialog';
import {
  FISCAL_PERMISSIONS,
  copyEligibility,
  hasPermission,
  refundEligibility,
} from './fiscalFlow';
import { RefundDialog } from './RefundDialog';

interface FiscalPanelProps {
  orderId: string | null;
  locationId: string | null;
  currency: string;
  employeeId: string | undefined;
  permissions: readonly string[] | undefined;
  onClose(): void;
}

type Loaded =
  | { state: 'loading' }
  | { state: 'ready'; documents: FiscalDocumentListItem[] }
  // The gateway could not be asked: say so, never show an empty list as "no documents".
  | { state: 'unavailable' };

type Active =
  | null
  | { kind: 'refund'; document: FiscalDocumentListItem }
  | { kind: 'copy'; document: FiscalDocumentListItem }
  | { kind: 'advance' };

function describe(doc: FiscalDocumentListItem): string {
  const kind =
    doc.invoice_type === 'Advance'
      ? 'Avans'
      : doc.invoice_type === 'Copy'
        ? 'Kopija'
        : doc.transaction_type === 'Refund'
          ? 'Storno'
          : 'Račun';
  const state =
    doc.status === 'succeeded'
      ? doc.invoice_number
      : doc.status === 'failed_terminal'
        ? 'nije izdat'
        : 'čeka fiskalizaciju';
  return `${kind} — ${state}`;
}

/** The "Fiskalni računi" panel: documents of the open bill plus the three till flows. */
export function FiscalPanel({
  orderId,
  locationId,
  currency,
  employeeId,
  permissions,
  onClose,
}: FiscalPanelProps) {
  const [documents, setDocuments] = useState<Loaded>({ state: 'loading' });
  const [advances, setAdvances] = useState<Loaded>({ state: 'ready', documents: [] });
  const [advanceKeys, setAdvanceKeys] = useState<string[]>([]);
  const [mode, setMode] = useState<FiscalComplianceMode>('required');
  const [active, setActive] = useState<Active>(null);

  const canRefund = hasPermission(permissions, FISCAL_PERMISSIONS.refund);
  const canCopy = hasPermission(permissions, FISCAL_PERMISSIONS.copy);
  const canAdvance = hasPermission(permissions, FISCAL_PERMISSIONS.advance);

  const load = useCallback(async () => {
    if (orderId) {
      try {
        setDocuments({ state: 'ready', documents: await listFiscalDocuments(orderId) });
      } catch {
        setDocuments({ state: 'unavailable' });
      }
    } else {
      setDocuments({ state: 'ready', documents: [] });
    }
    if (advanceKeys.length > 0) {
      try {
        const lists = await Promise.all(advanceKeys.map((key) => listFiscalDocuments(key)));
        setAdvances({ state: 'ready', documents: lists.flat() });
      } catch {
        setAdvances({ state: 'unavailable' });
      }
    }
  }, [orderId, advanceKeys]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!locationId) return;
    void getFiscalComplianceMode(getActiveTenantId(), locationId).then(setMode);
  }, [locationId]);

  function closeDialog(changed: boolean) {
    setActive(null);
    if (changed) void load();
  }

  function renderRows(list: Loaded) {
    if (list.state === 'loading') return <p role="status">Učitavanje računa…</p>;
    if (list.state === 'unavailable') {
      return (
        <div className="banner banner--warning" role="alert">
          Ne znamo stanje računa, jer veza sa fiskalnim servisom nije uspela.
          <TouchButton variant="secondary" size="sm" onClick={() => void load()}>
            Pokušaj ponovo
          </TouchButton>
        </div>
      );
    }
    if (list.documents.length === 0) return <p className="pos-empty">Nema fiskalnih računa.</p>;
    return (
      <ul className="fiscal-doc-list">
        {list.documents.map((doc) => {
          const refund = refundEligibility(doc);
          const copy = copyEligibility(doc);
          return (
            <li key={doc.id} className="fiscal-doc-row">
              <span>
                {describe(doc)} · {formatMinor(doc.total_amount_minor, currency)}
              </span>
              {canCopy && copy.ok && (
                <TouchButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setActive({ kind: 'copy', document: doc })}
                >
                  Kopija
                </TouchButton>
              )}
              {canRefund && refund.ok && (
                <TouchButton
                  variant="danger"
                  size="sm"
                  onClick={() => setActive({ kind: 'refund', document: doc })}
                >
                  Storno
                </TouchButton>
              )}
              {canRefund && !refund.ok && refund.reason && (
                <span className="fiscal-doc-note">{refund.reason}</span>
              )}
              {canCopy && !copy.ok && copy.reason && (
                <span className="fiscal-doc-note">{copy.reason}</span>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Fiskalni računi">
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Fiskalni računi</h2>
        </div>
        <div className="item-dialog-body">
          {orderId && renderRows(documents)}
          {advanceKeys.length > 0 && (
            <>
              <h3>Avansi</h3>
              {renderRows(advances)}
            </>
          )}
          {canAdvance && (
            <TouchButton variant="primary" size="md" onClick={() => setActive({ kind: 'advance' })}>
              Novi avans
            </TouchButton>
          )}
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton variant="secondary" size="lg" onClick={onClose}>
            Zatvori
          </TouchButton>
        </div>
      </div>

      {active?.kind === 'refund' && (
        <RefundDialog
          document={active.document}
          mode={mode}
          currency={currency}
          locationId={locationId}
          employeeId={employeeId}
          onClose={closeDialog}
        />
      )}
      {active?.kind === 'copy' && (
        <CopyDialog
          document={active.document}
          mode={mode}
          employeeId={employeeId}
          onClose={closeDialog}
        />
      )}
      {active?.kind === 'advance' && (
        <AdvanceDialog
          mode={mode}
          currency={currency}
          locationId={locationId}
          employeeId={employeeId}
          onIssued={(key) => setAdvanceKeys((keys) => (keys.includes(key) ? keys : [...keys, key]))}
          onClose={() => closeDialog(true)}
        />
      )}
    </div>
  );
}
