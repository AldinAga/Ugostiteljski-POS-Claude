import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { GuestRequestBar, Logo } from '@/components';
import { useT } from '@/i18n';
import { useSessionStore } from '@/stores/session';
import { useCartStore } from '@/stores/cart';
import { OrderStatusTracker } from '@/orderStatus/OrderStatusTracker';

export function ConfirmationPage() {
  const { t } = useT();
  const navigate = useNavigate();
  const session = useSessionStore((state) => state.session);
  const reset = useCartStore((state) => state.reset);
  const lastOrderId = useCartStore((state) => state.lastOrderId);

  // Arriving here from the cart is a page change a screen reader cannot see: focus the heading so
  // it reads "order sent" instead of staying on a button that no longer exists.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  // An order that was already finished when this page loaded (re-scan of the same table in this
  // tab) is dropped and the guest lands on the menu; the stored record is cleared by the store.
  const dropLeftover = useCallback(() => {
    useCartStore.setState({ lastOrderId: null });
    navigate('/meni', { replace: true });
  }, [navigate]);

  if (!session) {
    navigate('/', { replace: true });
    return null;
  }

  function handleOrderMore() {
    reset();
    navigate('/meni', { replace: true });
  }

  return (
    <main className="redeem-page">
      <Logo
        wordmark={false}
        logoUrl={session.branding?.logoUrl}
        tenantName={session.branding?.tenantName}
      />
      <h1 className="confirmation-title" ref={titleRef} tabIndex={-1}>
        {t('confirm.title')}
      </h1>
      <p>{t('confirm.body', { table: session.tableLabel })}</p>
      <OrderStatusTracker orderId={lastOrderId} onLeftover={dropLeftover} />
      <button type="button" className="guest-submit-button" onClick={handleOrderMore}>
        {t('confirm.orderMore')}
      </button>
      {/* The menu redirects here once an order exists, so without the bar a guest could never ask for
          the bill (or the waiter) after ordering. */}
      <GuestRequestBar />
    </main>
  );
}
