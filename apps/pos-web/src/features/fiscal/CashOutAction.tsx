import { useCallback, useEffect, useState } from 'react';
import { TouchButton } from '@/components';
import { apiClient } from '@/api/client';
import { resolveOpenCashSession } from '@/features/payment/useOpenCashSession';
import { extractErrorMessage } from '@/utils/errors';
import { formatMinor } from '@/utils/money';
import { useSingleFlight } from './fiscalFlow';

interface CashOutActionProps {
  /** The id of the succeeded Refund (storno) document: the idempotency key of the payout. */
  refundId: string;
  refundNumber: string | null;
  amountMinor: number;
  currency: string;
  locationId: string | null;
  employeeId: string | undefined;
}

type State =
  | { kind: 'checking' }
  | { kind: 'recorded' }
  | { kind: 'card' }
  | { kind: 'needed'; error?: string }
  | { kind: 'unknown'; reason: string };

const ledgerKey = (refundId: string) => `pos.fiscal.cashout.${refundId}`;

/** Marker inside the movement note: how a payout is found again whatever the answer to the POST was. */
const marker = (refundId: string) => `[${refundId}]`;

/**
 * Step 2 of a storno: the money leaving the drawer, kept apart from the fiscal document.
 *
 * Idempotent without cloud support (cash movements have no idempotency key): the movement note
 * carries the refund document id, and BEFORE every offer and every post the open shift's
 * movements are read and searched for it. A lost POST response therefore cannot turn the retry
 * into a second payout. A local record (this browser) covers the card choice and a shift that
 * is already closed. Limit: only the current open shift is searched.
 *
 * The list rows carry no tender, so the cashier states it: cash comes from the drawer, a card
 * refund is made outside the till and nothing is booked here.
 */
export function CashOutAction({
  refundId,
  refundNumber,
  amountMinor,
  currency,
  locationId,
  employeeId,
}: CashOutActionProps) {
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
    const local = localStorage.getItem(ledgerKey(refundId));
    if (local === 'cash') return setState({ kind: 'recorded' });
    if (local === 'card') return setState({ kind: 'card' });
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
  }, [inspect, refundId]);

  useEffect(() => {
    void check();
  }, [check]);

  async function payOutCash() {
    await flight.run(async () => {
      try {
        const { sessionId, found } = await inspect();
        if (!found) {
          await apiClient.post(`/payments/cash-sessions/${sessionId}/movements`, {
            type: 'refund',
            amountMinor,
            employeeId,
            note: `Storno računa ${refundNumber ?? refundId} ${marker(refundId)}`,
          });
        }
        localStorage.setItem(ledgerKey(refundId), 'cash');
        setState({ kind: 'recorded' });
      } catch (error) {
        setState({
          kind: 'needed',
          error: `Povraćaj novca nije evidentiran: ${extractErrorMessage(error)}`,
        });
      }
    });
  }

  function chooseCard() {
    localStorage.setItem(ledgerKey(refundId), 'card');
    setState({ kind: 'card' });
  }

  const amount = formatMinor(amountMinor, currency);
  switch (state.kind) {
    case 'checking':
      return <p role="status">Provera povraćaja novca…</p>;
    case 'recorded':
      return (
        <div className="banner banner--success" role="status">
          Povraćaj novca evidentiran.
        </div>
      );
    case 'card':
      return (
        <div className="banner banner--info" role="status">
          Povraćaj na karticu se radi van kase. U kasi ništa nije evidentirano.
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
          Povraćaj novca nije evidentiran. Iznos: {amount}. Kako je račun plaćen?
          {state.error && <div>{state.error}</div>}
          <TouchButton
            variant="primary"
            size="sm"
            disabled={flight.busy}
            onClick={() => void payOutCash()}
          >
            Gotovina iz kase
          </TouchButton>
          <TouchButton variant="secondary" size="sm" disabled={flight.busy} onClick={chooseCard}>
            Kartica (van kase)
          </TouchButton>
        </div>
      );
  }
}
