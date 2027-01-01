import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getFiscalQueueStatus, type FiscalQueueStatus } from '@/services/fiscal';
import { useAuthStore } from '@/stores';

/** How often the till asks the gateway. Short enough to notice an outage, long enough to be cheap. */
export const PFR_OUTAGE_POLL_MS = 30_000;

// Same screens as the unfiscalized-sale banner: a guest-facing display, pairing and login never
// carry it, and the payment screen speaks for its own sale.
const HIDDEN_ON = ['/customer-display', '/pairing', '/login', '/payment'];

/**
 * Says so when the fiscal processor (PFR) is down and receipts are piling up in the gateway, and
 * when one gave up for good. The cashier cannot fix it, but a sale that looks paid and has no
 * fiscal receipt yet must not be a surprise at the end of the day.
 *
 * It shows only what the gateway calls an outage (`degraded`), so a receipt that is merely a few
 * seconds late stays silent. A failed or unanswered poll shows nothing: that is the gateway being
 * unreachable, which the till has other indicators for, and it must not read as "all clear" or as
 * a fabricated outage.
 */
export function PfrOutageBanner() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const { pathname } = useLocation();
  const hidden = HIDDEN_ON.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  const [status, setStatus] = useState<FiscalQueueStatus | null>(null);

  useEffect(() => {
    if (!isAuthenticated || hidden) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await getFiscalQueueStatus();
        if (!cancelled) setStatus(next);
      } catch {
        if (!cancelled) setStatus(null);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), PFR_OUTAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isAuthenticated, hidden]);

  if (!isAuthenticated || hidden || !status?.degraded) return null;
  // "Čekaju" is said only for an outage (`outage`): next to a rejected receipt, a fresh one that is
  // simply waiting its turn is not a fiscal processor that is down. Strictly `=== true`, so a
  // gateway that does not send the field says nothing rather than something wrong.
  const outage = status.outage === true && status.waiting > 0;
  // A receipt parked for a check raises no failure event, so it is counted on its own: without it a
  // parked receipt, which may exist at the PFR, would leave the banner hidden.
  const toCheck = status.needsPfrCheck ?? 0;
  if (!outage && status.failedTerminal === 0 && toCheck === 0) return null;

  return (
    <div className="banner banner--error" role="alert">
      {outage && (
        <div>
          Fiskalni procesor nedostupan, računi čekaju ({status.waiting}). Šalju se sami čim uređaj
          proradi; plaćanja se i dalje naplaćuju.
        </div>
      )}
      {toCheck > 0 && (
        <div>
          {toCheck === 1
            ? 'Jedan račun treba proveriti u PFR-u da li je izdat.'
            : `${toCheck} računa treba proveriti u PFR-u da li su izdati.`}{' '}
          <Link to="/fiscal">Proverite „Nedavni računi“</Link>.
        </div>
      )}
      {status.failedTerminal > 0 && (
        <div>
          {status.failedTerminal === 1
            ? 'Jedan račun nije mogao da se fiskalizuje.'
            : `${status.failedTerminal} računa nije moglo da se fiskalizuje.`}{' '}
          <Link to="/fiscal">Proverite „Nedavni računi“</Link>.
        </div>
      )}
    </div>
  );
}
