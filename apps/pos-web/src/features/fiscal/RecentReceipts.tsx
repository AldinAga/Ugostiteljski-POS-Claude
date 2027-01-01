import { useCallback, useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import {
  getFiscalComplianceMode,
  listRecentFiscalDocuments,
  listStornoCandidates,
  type FiscalComplianceMode,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';
import { formatMinor } from '@/utils/money';
import { licenceLockHeadline, licenceLockOf } from '@/utils/licenceLock';
import { getActiveTenantId } from '@/utils/tenant';
import { AdvanceDialog, type AdvanceDraft } from './AdvanceDialog';
import { CashOutAction } from './CashOutAction';
import { readAdvanceDraft, releaseAdvanceDraft, writeAdvanceDraft } from './advanceDraftStorage';
import { CopyDialog } from './CopyDialog';
import {
  FISCAL_PERMISSIONS,
  copyEligibility,
  hasPermission,
  refundEligibility,
} from './fiscalFlow';
import { RefundDialog } from './RefundDialog';
import { ResendDialog } from './ResendDialog';

interface RecentReceiptsProps {
  locationId: string | null;
  currency: string;
  employeeId: string | undefined;
  permissions: readonly string[] | undefined;
}

type Loaded =
  | { state: 'loading' }
  | { state: 'ready'; documents: FiscalDocumentListItem[]; stornoOnly: boolean }
  // The gateway could not be asked: say so, never show an empty list as "no documents".
  // `lock`: the answer was the licence lock, which is not a lost connection and is told as such.
  | { state: 'unavailable'; lock?: string };

type Active =
  | null
  | { kind: 'refund'; document: FiscalDocumentListItem }
  | { kind: 'copy'; document: FiscalDocumentListItem }
  | { kind: 'resend'; document: FiscalDocumentListItem }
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
  if (doc.status === 'failed_terminal') {
    // The request may have reached the PFR: "not issued" would be a guess, so say what to do.
    return doc.needsPfrCheck ? 'Proverite u PFR-u da li je račun izdat' : 'nije izdat';
  }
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
  // Attempts whose outcome is unknown, kept across close/reopen so the cashier is warned instead of
  // tapping again into a possible duplicate. In memory only: a reload re-reads the list anyway.
  const [unknownKeys, setUnknownKeys] = useState<ReadonlySet<string>>(new Set());
  const [advanceDraft, setAdvanceDraft] = useState<AdvanceDraft | null>(() =>
    readAdvanceDraft(locationId)
  );

  const canRefund = hasPermission(permissions, FISCAL_PERMISSIONS.refund);
  const stornoOnly = documents.state === 'ready' && documents.stornoOnly;
  const canCopy = !stornoOnly && hasPermission(permissions, FISCAL_PERMISSIONS.copy);
  const canAdvance = !stornoOnly && hasPermission(permissions, FISCAL_PERMISSIONS.advance);

  const load = useCallback(async (): Promise<FiscalDocumentListItem[] | null> => {
    try {
      let stornoOnly = false;
      const list = await listRecentFiscalDocuments().catch((error: unknown) => {
        const lock = licenceLockOf(error);
        if (!canRefund || lock?.source !== 'gateway' || lock.reason !== 'suspended') throw error;
        stornoOnly = true;
        return listStornoCandidates();
      });
      setDocuments({ state: 'ready', documents: list, stornoOnly });
      // A sale the till warned about (UnfiscalizedSaleBanner) that now has its receipt: the
      // warning would only invite a second, manual one.
      for (const sale of useUnfiscalizedStore.getState().sales) {
        const issued = list.some(
          (d) =>
            d.order_id === sale.orderId &&
            d.status === 'succeeded' &&
            d.invoice_type !== 'Advance' &&
            d.transaction_type === 'Sale'
        );
        if (issued) useUnfiscalizedStore.getState().dismiss(sale.orderId);
      }
      return list;
    } catch (err) {
      const lock = licenceLockOf(err);
      setDocuments({
        state: 'unavailable',
        ...(lock
          ? { lock: `${licenceLockHeadline(lock)} Spisak računa trenutno nije dostupan.` }
          : {}),
      });
      return null;
    }
  }, [canRefund]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!locationId) return;
    // Fail closed: if the lookup itself throws, behave as 'required' (the strictest wording).
    getFiscalComplianceMode(getActiveTenantId(), locationId)
      .then(setMode)
      .catch(() => setMode('required'));
  }, [locationId]);

  function closeDialog(changed: boolean, unknown = false) {
    const closing = active;
    setActive(null);
    if (closing && closing.kind !== 'advance') {
      const key = `${closing.kind}:${closing.document.id}`;
      setUnknownKeys((prev) => {
        const next = new Set(prev);
        if (unknown) next.add(key);
        else if (changed) next.delete(key);
        return next;
      });
    }
    if (changed) void load();
  }

  // After a reload the location arrives late (first null): read the stored draft once it is known.
  useEffect(() => {
    if (locationId) setAdvanceDraft(readAdvanceDraft(locationId));
  }, [locationId]);

  function keepAdvanceDraft(draft: AdvanceDraft) {
    writeAdvanceDraft(locationId, draft);
    setAdvanceDraft(draft);
  }

  function releaseDraft(key: string) {
    releaseAdvanceDraft(locationId, key);
    setAdvanceDraft((current) => (current?.key === key ? null : current));
  }

  function closeAdvance(unresolved: AdvanceDraft | null) {
    setActive(null);
    // The stored draft is written and released by the dialog; closing only reflects an unresolved
    // one (a null here must not wipe a draft another advance has stored meanwhile).
    if (unresolved) setAdvanceDraft(unresolved);
    void load();
  }

  function renderRows(list: FiscalDocumentListItem[]) {
    return (
      <ul className="fiscal-doc-list">
        {list.map((doc) => {
          const refund = refundEligibility(doc);
          const copy = copyEligibility(doc);
          const refundNoteId = `fiscal-note-refund-${doc.id}`;
          const copyNoteId = `fiscal-note-copy-${doc.id}`;
          const showRefundNote = canRefund && !refund.ok && !!refund.reason;
          const showCopyNote = canCopy && !copy.ok && !!copy.reason;
          // A button is described by the reasons shown beside it, so a screen reader hears why
          // the sibling action is missing.
          const describedBy =
            [showRefundNote && refundNoteId, showCopyNote && copyNoteId]
              .filter(Boolean)
              .join(' ') || undefined;
          // A sale the PFR never took (gave up): a person may send it again, with a supervisor.
          const canResend =
            canRefund &&
            doc.transaction_type === 'Sale' &&
            doc.invoice_type !== 'Copy' &&
            doc.status === 'failed_terminal';
          const cashOut =
            canRefund &&
            doc.transaction_type === 'Refund' &&
            doc.invoice_type !== 'Copy' &&
            doc.status === 'succeeded';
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
                  aria-describedby={describedBy}
                  onClick={() => setActive({ kind: 'copy', document: doc })}
                >
                  Kopija
                </TouchButton>
              )}
              {canRefund && refund.ok && (
                <TouchButton
                  variant="danger"
                  size="sm"
                  aria-describedby={describedBy}
                  onClick={() => setActive({ kind: 'refund', document: doc })}
                >
                  Storno
                </TouchButton>
              )}
              {canResend && (
                <TouchButton
                  variant="danger"
                  size="sm"
                  onClick={() => setActive({ kind: 'resend', document: doc })}
                >
                  Pošalji ponovo
                </TouchButton>
              )}
              {showRefundNote && (
                <span className="fiscal-doc-note" id={refundNoteId}>
                  {refund.ok ? '' : refund.reason}
                </span>
              )}
              {showCopyNote && (
                <span className="fiscal-doc-note" id={copyNoteId}>
                  {copy.ok ? '' : copy.reason}
                </span>
              )}
              {cashOut && (
                <CashOutAction
                  refundId={doc.id}
                  refundNumber={doc.invoice_number}
                  amountMinor={doc.total_amount_minor}
                  tender={doc.payments}
                  currency={currency}
                  locationId={locationId}
                  employeeId={employeeId}
                />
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
          {documents.lock ?? 'Ne znamo stanje računa, jer veza sa fiskalnim servisom nije uspela.'}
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
        // Without a location there is nowhere to keep the advance key (and the request would go out
        // without one): wait for it, which is a moment after a reload.
        <TouchButton
          variant="primary"
          size="md"
          disabled={!locationId}
          onClick={() => setActive({ kind: 'advance' })}
        >
          Novi avans
        </TouchButton>
      )}
      {!stornoOnly && advanceDraft && active?.kind !== 'advance' && (
        <p className="banner banner--warning" role="status">
          Jedan avans nije potvrđen i možda je već izdat. Otvorite „Novi avans“ da pošaljete isti
          zahtev (neće nastati drugi avans).
        </p>
      )}
      {renderBody()}

      {active?.kind === 'refund' && (
        <RefundDialog
          document={active.document}
          mode={mode}
          currency={currency}
          locationId={locationId}
          employeeId={employeeId}
          warnPossiblyIssued={unknownKeys.has(`refund:${active.document.id}`)}
          loadList={load}
          onClose={closeDialog}
        />
      )}
      {active?.kind === 'resend' && (
        <ResendDialog
          document={active.document}
          currency={currency}
          employeeId={employeeId}
          onClose={(queued) => closeDialog(queued)}
        />
      )}
      {active?.kind === 'copy' && (
        <CopyDialog
          document={active.document}
          mode={mode}
          employeeId={employeeId}
          warnPossiblyIssued={unknownKeys.has(`copy:${active.document.id}`)}
          loadList={load}
          onClose={closeDialog}
        />
      )}
      {active?.kind === 'advance' && (
        <AdvanceDialog
          mode={mode}
          currency={currency}
          locationId={locationId}
          employeeId={employeeId}
          initial={advanceDraft ?? undefined}
          onDraft={keepAdvanceDraft}
          onRelease={releaseDraft}
          onClose={closeAdvance}
        />
      )}
    </section>
  );
}
