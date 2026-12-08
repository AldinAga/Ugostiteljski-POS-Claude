import { useCallback, useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import {
  getFiscalComplianceMode,
  listRecentFiscalDocuments,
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

interface RecentReceiptsProps {
  locationId: string | null;
  currency: string;
  employeeId: string | undefined;
  permissions: readonly string[] | undefined;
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

function kindOf(doc: FiscalDocumentListItem): string {
  if (doc.invoice_type === 'Advance') {
    return doc.transaction_type === 'Refund' ? 'Storno avansa' : 'Avans';
  }
  if (doc.invoice_type === 'Copy') return 'Kopija';
  return doc.transaction_type === 'Refund' ? 'Storno' : 'Račun';
}

function stateOf(doc: FiscalDocumentListItem): string {
  if (doc.status === 'succeeded') return doc.invoice_number ?? '';
  if (doc.status === 'failed_terminal') return 'nije izdat';
  return 'čeka fiskalizaciju';
}

function timeOf(doc: FiscalDocumentListItem): string {
  const at = doc.sdc_date_time ?? doc.created_at;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('sr-RS');
}

/**
 * Recent fiscal documents of this location (newest first, bounded by the gateway) with the till
 * flows per row: Kopija, Storno (also of an advance) and "Novi avans". Reads the gateway, so it
 * works for CLOSED bills, which no longer exist in the till's cart. The advance list comes from
 * the same read.
 */
export function RecentReceipts({
  locationId,
  currency,
  employeeId,
  permissions,
}: RecentReceiptsProps) {
  const [documents, setDocuments] = useState<Loaded>({ state: 'loading' });
  const [mode, setMode] = useState<FiscalComplianceMode>('required');
  const [active, setActive] = useState<Active>(null);

  const canRefund = hasPermission(permissions, FISCAL_PERMISSIONS.refund);
  const canCopy = hasPermission(permissions, FISCAL_PERMISSIONS.copy);
  const canAdvance = hasPermission(permissions, FISCAL_PERMISSIONS.advance);

  const load = useCallback(async () => {
    try {
      setDocuments({ state: 'ready', documents: await listRecentFiscalDocuments() });
    } catch {
      setDocuments({ state: 'unavailable' });
    }
  }, []);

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

  function renderRows(list: FiscalDocumentListItem[]) {
    return (
      <ul className="fiscal-doc-list">
        {list.map((doc) => {
          const refund = refundEligibility(doc);
          const copy = copyEligibility(doc);
          return (
            <li key={doc.id} className="fiscal-doc-row">
              <span>
                {kindOf(doc)} — {stateOf(doc)} · {timeOf(doc)} ·{' '}
                {formatMinor(doc.total_amount_minor, currency)}
                {doc.refundedBy && ' · storniran'}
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

  function renderBody() {
    if (documents.state === 'loading') return <p role="status">Učitavanje računa…</p>;
    if (documents.state === 'unavailable') {
      return (
        <div className="banner banner--warning" role="alert">
          Ne znamo stanje računa, jer veza sa fiskalnim servisom nije uspela.
          <TouchButton variant="secondary" size="sm" onClick={() => void load()}>
            Pokušaj ponovo
          </TouchButton>
        </div>
      );
    }
    if (documents.documents.length === 0) {
      return <p className="pos-empty">Nema nedavnih fiskalnih računa.</p>;
    }
    const advances = documents.documents.filter((d) => d.invoice_type === 'Advance');
    const others = documents.documents.filter((d) => d.invoice_type !== 'Advance');
    return (
      <>
        {others.length > 0 && renderRows(others)}
        {advances.length > 0 && (
          <>
            <h2>Avansi</h2>
            {renderRows(advances)}
          </>
        )}
      </>
    );
  }

  return (
    <section className="fiscal-recent" aria-label="Nedavni računi">
      {canAdvance && (
        <TouchButton variant="primary" size="md" onClick={() => setActive({ kind: 'advance' })}>
          Novi avans
        </TouchButton>
      )}
      {renderBody()}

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
          onClose={() => closeDialog(true)}
        />
      )}
    </section>
  );
}
