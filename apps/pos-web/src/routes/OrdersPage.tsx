import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { TouchButton, QuantityModal } from '@/components';
import { useAuthStore, useCatalogStore, useCartStore } from '@/stores';
import type { Product } from '@/stores';
import { formatMinor } from '@/utils/money';

export function OrdersPage() {
  const navigate = useNavigate();
  const { user, logout } = useAuthStore();
  const {
    categories,
    products,
    isLoading: catalogLoading,
    error: catalogError,
    loaded,
    fetchCatalog,
  } = useCatalogStore();
  const {
    tableLabel,
    items,
    totalMinor,
    currency,
    status: orderStatus,
    isAddingItem,
    isSending,
    error: cartError,
    addProduct,
    removeItem,
    sendToKitchen,
    clearError,
  } = useCartStore();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [pendingProduct, setPendingProduct] = useState<Product | null>(null);

  useEffect(() => {
    if (!loaded && !catalogLoading) {
      void fetchCatalog();
    }
  }, [loaded, catalogLoading, fetchCatalog]);

  useEffect(() => {
    if (!selectedCategoryId && categories.length > 0) {
      setSelectedCategoryId(categories[0].id);
    }
  }, [categories, selectedCategoryId]);

  const visibleProducts = useMemo(
    () => products.filter((p) => (selectedCategoryId ? p.categoryId === selectedCategoryId : true)),
    [products, selectedCategoryId]
  );

  const pendingCount = items.filter((i) => i.status === 'pending').length;
  const hasSendableItems = pendingCount > 0;
  const canPay = items.length > 0 && orderStatus !== 'idle';

  async function handleConfirmQuantity(quantity: number) {
    if (!pendingProduct || !user) return;
    await addProduct(pendingProduct, quantity, user.id);
    setPendingProduct(null);
  }

  async function handleSend() {
    if (!user) return;
    await sendToKitchen(user.id);
  }

  function handleGoToPayment() {
    navigate('/payment');
  }

  function handleChangeTable() {
    // The order itself isn't deleted by reset() -- it stays on the server under the
    // table it was opened for. This only abandons the CLIENT's reference to it, so a
    // cashier who already added items needs an explicit confirmation before that happens
    // by accident.
    if (items.length > 0 && !window.confirm('Napustiti ovu narudžbu i izabrati drugi sto?')) {
      return;
    }
    useCartStore.getState().reset();
    navigate('/tables');
  }

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <h1>
          Narudžba
          {tableLabel && <span className="pos-header-table">{tableLabel}</span>}
        </h1>
        <div className="pos-header-actions">
          <span className="pos-employee">
            {user?.employeeCode || [user?.firstName, user?.lastName].filter(Boolean).join(' ')}
          </span>
          <TouchButton variant="secondary" size="sm" onClick={handleChangeTable}>
            Promeni sto
          </TouchButton>
          <TouchButton variant="secondary" size="sm" onClick={() => void logout()}>
            Odjava
          </TouchButton>
        </div>
      </header>

      {catalogError && (
        <div className="banner banner--error" role="alert">
          {catalogError}
          <TouchButton variant="secondary" size="sm" onClick={() => fetchCatalog()}>
            Pokušaj ponovo
          </TouchButton>
        </div>
      )}

      <div className="pos-body">
        <section className="pos-catalog">
          {catalogLoading && !loaded && <div className="pos-loading">Učitavanje kataloga…</div>}

          <div className="category-tabs">
            {categories.map((category) => (
              <TouchButton
                key={category.id}
                variant={selectedCategoryId === category.id ? 'primary' : 'secondary'}
                size="lg"
                onClick={() => setSelectedCategoryId(category.id)}
                className="category-tab"
              >
                {category.name}
              </TouchButton>
            ))}
          </div>

          <div className="product-grid">
            {visibleProducts.map((product) => (
              <TouchButton
                key={product.id}
                variant="secondary"
                size="xl"
                className="product-tile"
                onClick={() => setPendingProduct(product)}
              >
                <span className="product-tile-name">{product.name}</span>
                <span className="product-tile-price">
                  {formatMinor(product.basePriceMinor, product.currency)}
                </span>
              </TouchButton>
            ))}
            {loaded && visibleProducts.length === 0 && (
              <p className="pos-empty">Nema artikala u ovoj kategoriji.</p>
            )}
          </div>
        </section>

        <aside className="pos-cart">
          <h2>Račun</h2>

          {cartError && (
            <div className="banner banner--error" role="alert">
              {cartError}
              <TouchButton variant="secondary" size="sm" onClick={clearError}>
                U redu
              </TouchButton>
            </div>
          )}

          <div className="cart-items">
            {items.length === 0 && <p className="pos-empty">Korpa je prazna.</p>}
            {items.map((item) => (
              <div key={item.id} className="cart-item">
                <div className="cart-item-main">
                  <span className="cart-item-name">
                    {item.quantity}× {item.productName}
                  </span>
                  <span className="cart-item-price">
                    {formatMinor(item.lineTotalMinor, currency)}
                  </span>
                </div>
                <div className="cart-item-meta">
                  <span className={`cart-item-status cart-item-status--${item.status}`}>
                    {item.status === 'pending'
                      ? 'Novo'
                      : item.status === 'sent'
                        ? 'Poslato'
                        : item.status}
                  </span>
                  {item.status === 'pending' && (
                    <TouchButton
                      variant="danger"
                      size="sm"
                      disabled={!user || isAddingItem}
                      onClick={() => user && removeItem(item.id, user.id)}
                    >
                      Ukloni
                    </TouchButton>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="cart-total">
            <span>Ukupno</span>
            <span>{formatMinor(totalMinor, currency)}</span>
          </div>

          <div className="cart-actions">
            <TouchButton
              variant="secondary"
              size="xl"
              fullWidth
              disabled={!hasSendableItems || isSending}
              onClick={handleSend}
            >
              {isSending
                ? 'Slanje…'
                : `Pošalji u kuhinju${pendingCount ? ` (${pendingCount})` : ''}`}
            </TouchButton>
            <TouchButton
              variant="success"
              size="xl"
              fullWidth
              disabled={!canPay}
              onClick={handleGoToPayment}
            >
              Naplati
            </TouchButton>
          </div>
        </aside>
      </div>

      {pendingProduct && (
        <QuantityModal
          productName={pendingProduct.name}
          isSubmitting={isAddingItem}
          onConfirm={handleConfirmQuantity}
          onCancel={() => setPendingProduct(null)}
        />
      )}
    </div>
  );
}
