import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, TouchButton } from '@/components';
import { BackToTop } from '@/components/BackToTop';
import { DemoChip } from '@/components/DemoChip';
import { RecentReceipts } from '@/features/fiscal/RecentReceipts';
import { UnfiscalizedBills } from '@/features/fiscal/UnfiscalizedBills';
import { FISCAL_PERMISSIONS, hasPermission } from '@/features/fiscal/fiscalFlow';
import { useAuthStore, useCartStore } from '@/stores';

/** "Nedavni računi": refund, copy and advance on already closed bills (reached from the tables screen). */
export function RecentReceiptsPage() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const currency = useCartStore((state) => state.currency) || 'RSD';
  const listRef = useRef<HTMLDivElement>(null);
  const [locationId, setLocationId] = useState<string | null>(
    () => useCartStore.getState().locationId
  );

  useEffect(() => {
    if (locationId) return;
    // The cart holds no location until a table was opened; the cloud lookup is the same one the
    // orders screen uses. A failure leaves the compliance mode on its fail-closed default.
    useCartStore
      .getState()
      .resolveLocationId()
      .then(setLocationId)
      .catch(() => {});
  }, [locationId]);

  // The gateway refuses without these anyway; this only avoids an empty screen of dead ends.
  const allowed = Object.values(FISCAL_PERMISSIONS).some((key) =>
    hasPermission(user?.permissions, key)
  );

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <div className="pos-header-brand">
          <button
            type="button"
            className="back-button"
            onClick={() => navigate('/tables')}
            aria-label="Nazad na izbor stola"
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M15 6l-6 6 6 6"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <Logo wordmark={false} />
          <h1>
            <span className="gradient-heading">Nedavni računi</span>
          </h1>
          <DemoChip />
        </div>
        <div className="pos-header-actions">
          <TouchButton variant="secondary" size="sm" onClick={() => navigate('/tables')}>
            Izbor stola
          </TouchButton>
        </div>
      </header>
      {allowed ? (
        <>
          {/* The page itself never scrolls (html/body are overflow: hidden), so the list gets its own. */}
          <div className="pos-scroll" ref={listRef}>
            <UnfiscalizedBills locationId={locationId} currency={currency} employeeId={user?.id} />
            <RecentReceipts
              locationId={locationId}
              currency={currency}
              employeeId={user?.id}
              permissions={user?.permissions}
            />
          </div>
          <BackToTop scrollRef={listRef} />
        </>
      ) : (
        <div className="banner banner--warning" role="alert">
          Nemate dozvolu za fiskalne radnje (storno, kopija, avans).
        </div>
      )}
    </div>
  );
}
