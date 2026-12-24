import { useCallback, useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import { apiClient } from '@/api/client';
import { resolveOpenCashSession } from '@/features/payment/useOpenCashSession';
import { tenderKind, type TenderKind } from '@/services/fiscal';
import { extractErrorMessage } from '@/utils/errors';
import { formatMinor } from '@/utils/money';
import { useSingleFlight } from './fiscalFlow';

interface CashOutActionProps {
  /** The id of the succeeded Refund (storno) document: the idempotency key of the payout. */
  refundId: string;
  refundNumber: string | null;
  amountMinor: number;
  /** How the document was paid, as the gateway returned it (list, JSON text or absent = unknown). */
  tender: unknown;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
}

type State =
  | { kind: 'checking' }
  | { kind: 'recorded' }
  | { kind: 'needed'; error?: string }
  | { kind: 'confirming' }
  | { kind: 'unknown'; reason: string };

const ledgerKey = (refundId: string) => `pos.fiscal.cashout.${refundId}`;

/** Marker inside the movement note: how a payout is found again whatever the answer to the POST was. */
const marker = (refundId: string) => `[${refundId}]`;

/** The cloud's idempotency key for this storno's payout: a repeat returns the first movement. */
const idempotencyKey = (refundId: string) => `fiscal-refund-cashout:${refundId}`;

/**
 * A failure that says nothing about whether the payout was booked: the request went out but no
 * answer came (network drop, client timeout), or the gateway gave up waiting for the cloud (504).
 * Any other answer is a refusal and the payout is known not to be recorded.
 */
function outcomeUnknown(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('isAxiosError' in error)) return false;
  const { response } = error as { response?: { status?: number } };
  return response ? response.status === 504 : true;
}

/**
 * Guarded here as well as in the UI: a card or mixed document can never reach the POST, and an
 * unknown one only after the explicit confirmation. `run` is the whole payout; it is not called
 * when the guard refuses. Exported so the guard can be tested without a way to render the
 * buttons that the UI itself never shows for such a document.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper, imported by tests and sibling modules
export async function payOutCash(
  kind: TenderKind,
  confirmed: boolean,
  run: () => Promise<void>
): Promise<boolean> {
  if (kind === 'unknown' ? !confirmed : kind !== 'cash-only') return false;
  await run();
  return true;
}

/**
 * Step 2 of a storno: the money leaving the drawer, kept apart from the fiscal document.
 *
 * The payout is offered only when the document itself says it was paid in cash (owner decision
 * 2026-12-08): the cashier never picks the tender. A card, a mixed or an unknown tender is never
 * paid from the drawer silently; the one exception is an unknown tender (a document from before
 * the gateway recorded payment types), which needs an explicit confirmation naming the amount.
 *
 * Idempotent: the POST carries a key derived from the storno document id, which the cloud turns
 * into "return the first movement" (unique per tenant), so a lost response or a second tap cannot
 * pay twice. The same key on another shift is refused (409) rather than answered with the first
 * movement, so after a shift change the payout shows as not recorded with the cloud's reason and
 * never as a second payment. The note marker and the re-read of the open shift before every
 * offer and post stay as defence in depth: they also find payouts booked before keys existed,
 * and show "recorded" without a POST.
 */
export function CashOutAction({
  refundId,
  refundNumber,
  amountMinor,
  tender,
  currency,
  locationId,
  employeeId,
}: CashOutActionProps) {
  const kind = tenderKind(tender, amountMinor);
  const canPayCash = kind === 'cash-only' || kind === 'unknown';
  const [state, setState] = useState<State>({ kind: 'checking' });
  const flight = useSingleFlight();

  /** Resolves to the shift id and whether a movement for this storno already exists on it. */
  const inspect = useCallback(async () => {
    if (!locationId) throw new Error('Lokacija nije poznata.');
    const session = await resolveOpenCashSession(locationId);
    if (session.status !== 'open') throw new Error('Nema poznate otvorene smene.');
    const res = await apiClient.get<{ items?: Array<{ note?: string | null }> }>(
      `/payments/cash-sessions/${session.id}/movements`,
      { params: { pageSize: 200 } }
    );
    const found = (res.items ?? []).some((m) => m.note?.includes(marker(refundId)));
    return { sessionId: session.id, found };
  }, [locationId, refundId]);

  const check = useCallback(async () => {
    // A non-cash document never reads the drawer: there is nothing to look for or to offer.
    if (!canPayCash) return;
    if (localStorage.getItem(ledgerKey(refundId)) === 'cash') {
      return setState({ kind: 'recorded' });
    }
    setState({ kind: 'checking' });
    try {
      const { found } = await inspect();
      if (found) {
        localStorage.setItem(ledgerKey(refundId), 'cash');
        setState({ kind: 'recorded' });
      } else {
        setState({ kind: 'needed' });
      }
    } catch (error) {
      setState({ kind: 'unknown', reason: extractErrorMessage(error, 'Provera nije uspela.') });
    }
  }, [inspect, refundId, canPayCash]);

  useEffect(() => {
    void check();
  }, [check]);

  async function payOut(confirmed: boolean) {
    await payOutCash(kind, confirmed, () =>
      flight.run(async () => {
        try {
          const { sessionId, found } = await inspect();
          if (!found) {
            await apiClient.post(`/payments/cash-sessions/${sessionId}/movements`, {
              type: 'refund',
              amountMinor,
              employeeId,
              note: `Storno računa ${refundNumber ?? refundId} ${marker(refundId)}`,
              idempotencyKey: idempotencyKey(refundId),
            });
          }
          localStorage.setItem(ledgerKey(refundId), 'cash');
          setState({ kind: 'recorded' });
        } catch (error) {
          if (outcomeUnknown(error)) {
            // The POST may have been booked even though no answer came back. "Check again" reads
            // the shift's movements (the note marker) and only then offers the payout again,
            // with the same idempotency key, so a late first success cannot be paid twice.
            setState({
              kind: 'unknown',
              reason:
                'Server nije odgovorio na vreme, pa isplata možda jeste upisana. Proverite pre ponavljanja isplate.',
            });
            return;
          }
          setState({
            kind: 'needed',
            error: `Povraćaj novca nije evidentiran: ${extractErrorMessage(error)}`,
          });
        }
      })
    );
  }

  const amount = formatMinor(amountMinor, currency);
  if (kind === 'non-cash' || kind === 'mixed') {
    return (
      <div className="banner banner--info" role="status">
        {kind === 'non-cash'
          ? 'Račun nije plaćen gotovinom.'
          : 'Račun je plaćen na više načina (gotovina i drugo sredstvo).'}{' '}
        Povraćaj novca se radi van kase (kartica, virman i slično). U kasi ništa nije evidentirano.
      </div>
    );
  }
  switch (state.kind) {
    case 'checking':
      return <p role="status">Provera povraćaja novca…</p>;
    case 'recorded':
      return (
        <div className="banner banner--success" role="status">
          Povraćaj novca evidentiran.
        </div>
      );
    case 'unknown':
      return (
        <div className="banner banner--warning" role="alert">
          Ne znamo da li je povraćaj novca evidentiran. {state.reason}
          <TouchButton variant="secondary" size="sm" onClick={() => void check()}>
            Proveri ponovo
          </TouchButton>
        </div>
      );
    case 'needed':
      return (
        <div className="banner banner--warning" role="alert">
          Povraćaj novca nije evidentiran. Iznos: {amount}.{' '}
          {kind === 'unknown'
            ? 'Ne znamo kako je račun plaćen (stariji račun bez podatka o plaćanju).'
            : 'Račun je plaćen gotovinom.'}
          {state.error && <div>{state.error}</div>}
          {kind === 'cash-only' ? (
            <TouchButton
              variant="primary"
              size="sm"
              disabled={flight.busy}
              onClick={() => void payOut(false)}
            >
              Isplati gotovinu iz kase
            </TouchButton>
          ) : (
            <TouchButton
              variant="secondary"
              size="sm"
              disabled={flight.busy}
              onClick={() => setState({ kind: 'confirming' })}
            >
              Plaćeno gotovinom — isplati iz kase…
            </TouchButton>
          )}
        </div>
      );
    case 'confirming':
      return (
        <div className="banner banner--warning" role="alert">
          Potvrđujem da je račun plaćen isključivo gotovinom. Iz kase izlazi {amount}.
          <TouchButton
            variant="primary"
            size="sm"
            disabled={flight.busy}
            onClick={() => void payOut(true)}
          >
            Potvrdi isplatu
          </TouchButton>
          <TouchButton
            variant="secondary"
            size="sm"
            disabled={flight.busy}
            onClick={() => setState({ kind: 'needed' })}
          >
            Odustani
          </TouchButton>
        </div>
      );
  }
}
