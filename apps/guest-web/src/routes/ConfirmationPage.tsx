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
      <h1 className="confirmation-title">{t('confirm.title')}</h1>
      <p>{t('confirm.body', { table: session.tableLabel })}</p>
      <OrderStatusTracker orderId={lastOrderId} />
      <button type="button" className="guest-submit-button" onClick={handleOrderMore}>
        {t('confirm.orderMore')}
      </button>
      {/* The menu redirects here once an order exists, so without the bar a guest could never ask for
          the bill (or the waiter) after ordering. */}
      <GuestRequestBar />
    </main>
  );
}
