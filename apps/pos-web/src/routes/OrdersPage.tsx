import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { TouchButton, QuantityModal, ItemOptionsModal, CategoryIcon, Logo } from '@/components';
import { DemoChip } from '@/components/DemoChip';
import { ProductImage } from '@/components/ProductImage';
import { useAuthStore, useCatalogStore, useCartStore } from '@/stores';
import { canVoidItem } from '@/utils/itemVoidPermission';
import { FiscalPanel } from '@/features/fiscal/FiscalPanel';
import { FISCAL_PERMISSIONS, hasPermission } from '@/features/fiscal/fiscalFlow';
import type { Category, Product } from '@/stores';
import { formatMinor } from '@/utils/money';
import { prepAreaOf, type SelectedModifier } from '@/utils/modifierSelection';
import { readableTextColor } from '@/utils/color';
import { appPath } from '@/utils/gatewayMode';

const FALLBACK_CATEGORY_COLOR = '#f5a524';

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
    isLoadingOrder,
    isSending,
    error: cartError,
    orderId,
    locationId,
    billChoices,
    chooseBill,
    addProduct,
    removeItem,
    sendToKitchen,
    clearError,
  } = useCartStore();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [pendingProduct, setPendingProduct] = useState<Product | null>(null);
  const [fiscalOpen, setFiscalOpen] = useState(false);
  // The panel offers nothing without at least one of its permissions, so neither does the button.
  const showFiscal = Object.values(FISCAL_PERMISSIONS).some((key) =>
    hasPermission(user?.permissions, key)
  );

  // Deliberately NOT gated on `!loaded && !catalogLoading` in the dependency array: `loaded`
  // stays false forever on a failed fetch, and catalogLoading flips back to false once that
  // failed request settles -- re-evaluating "should I fetch?" on every state change this call
  // itself produces retries in a tight loop with no backoff until the server rate-limits it
  // (confirmed against guest-web's identical copy of this effect: hundreds of requests in a
  // couple seconds against an unreachable backend). fetchCatalog() already no-ops via its own
  // isLoading guard if called while in flight, so calling it once here, on mount only, is both
  // sufficient and safe -- the "Pokušaj ponovo" banner button covers a deliberate retry.
  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  useEffect(() => {
    if (!selectedCategoryId && categories.length > 0) {
      setSelectedCategoryId(categories[0].id);
    }
  }, [categories, selectedCategoryId]);

  const visibleProducts = useMemo(
    () => products.filter((p) => (selectedCategoryId ? p.categoryId === selectedCategoryId : true)),
    [products, selectedCategoryId]
  );

  const categoriesById = useMemo(() => {
    const map = new Map<string, Category>();
    for (const category of categories) map.set(category.id, category);
    return map;
  }, [categories]);

  const pendingCount = items.filter((i) => i.status === 'pending').length;
  const hasSendableItems = pendingCount > 0;
  const canPay = items.length > 0 && orderStatus !== 'idle';

  async function handleConfirmItem(
    quantity: number,
    options?: { modifiers?: SelectedModifier[]; note?: string }
  ) {
    if (!pendingProduct || !user) return;
    // Close only on success: a failed add keeps the dialog (and its choices) open for a retry.
    if (await addProduct(pendingProduct, quantity, user.id, options)) {
      setPendingProduct(null);
    }
  }

  async function handleSend() {
    if (!user) return;
    await sendToKitchen(user.id);
  }

  function handleGoToPayment() {
    navigate('/payment');
  }

  function handleBackToTables() {
    // The order itself isn't deleted by reset() -- it stays on the server under the
    // table it was opened for. This only abandons the CLIENT's reference to it, so a
    // cashier who already added items needs an explicit confirmation before that happens
    // by accident -- an empty cart (e.g. a table tapped by mistake, nothing ordered yet)
    // goes back in one tap with no interruption.
    if (items.length > 0 && !window.confirm('Napustiti ovu narudžbu i izabrati drugi sto?')) {
      return;
    }
    useCartStore.getState().reset();
    navigate('/tables');
  }

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <div className="pos-header-brand">
          <button
            type="button"
            className="back-button"
            onClick={handleBackToTables}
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
            <span className="gradient-heading">Narudžba</span>
            {tableLabel && <span className="pos-header-table">{tableLabel}</span>}
          </h1>
          <DemoChip />
        </div>
        <div className="pos-header-actions">
          <span className="pos-employee">
            {user?.employeeCode || [user?.firstName, user?.lastName].filter(Boolean).join(' ')}
          </span>
          <TouchButton
            variant="secondary"
            size="sm"
            onClick={() =>
              window.open(
                appPath('/customer-display'),
                'pos-customer-display',
                'noopener,noreferrer'
              )
            }
          >
            Ekran za gosta
          </TouchButton>
          {showFiscal && (
            <TouchButton variant="secondary" size="sm" onClick={() => setFiscalOpen(true)}>
              Fiskalni računi
            </TouchButton>
          )}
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
            {categories.map((category) => {
              const active = selectedCategoryId === category.id;
              const color = category.color || FALLBACK_CATEGORY_COLOR;
              return (
                <button
                  key={category.id}
                  type="button"
                  className={`category-tab${active ? ' category-tab--active' : ''}`}
                  style={
                    {
                      '--category-color': color,
                      '--category-text-color': readableTextColor(color),
                    } as CSSProperties
                  }
                  onClick={() => setSelectedCategoryId(category.id)}
                >
                  <CategoryIcon icon={category.icon} className="category-tab-icon" />
                  {category.name}
                </button>
              );
            })}
          </div>

          <div className="product-grid">
            {visibleProducts.map((product) => {
              const category = product.categoryId ? categoriesById.get(product.categoryId) : null;
              const color = category?.color || FALLBACK_CATEGORY_COLOR;
              return (
                <button
                  key={product.id}
                  type="button"
                  className="product-tile"
                  onClick={() => {
                    // The dialog shows the cart error; one left over from an earlier action
                    // must not greet a freshly opened dialog.
                    clearError();
                    setPendingProduct(product);
                  }}
                >
                  <span
                    className="product-tile-image"
                    style={{ '--category-color': color } as CSSProperties}
                  >
                    {product.imageUrl ? (
                      <ProductImage src={product.imageUrl} />
                    ) : (
                      <CategoryIcon icon={category?.icon} />
                    )}
                  </span>
                  <span className="product-tile-name">{product.name}</span>
                  <span className="product-tile-price">
                    {formatMinor(product.basePriceMinor, product.currency)}
                  </span>
                </button>
              );
            })}
            {loaded && visibleProducts.length === 0 && (
              <p className="pos-empty">Nema artikala u ovoj kategoriji.</p>
            )}
          </div>
        </section>

        <aside className="pos-cart">
          <div className="pos-cart-head">
            <h2>Račun</h2>
            {/* The table is already named in the page header; repeated here for the eye only, so
                a screen reader is not read it twice. */}
            {tableLabel && (
              <span className="pos-cart-table" aria-hidden="true">
                {tableLabel}
              </span>
            )}
          </div>

          {cartError && (
            <div className="banner banner--error" role="alert">
              {cartError}
              <TouchButton variant="secondary" size="sm" onClick={clearError}>
                U redu
              </TouchButton>
            </div>
          )}

          {billChoices.length > 0 && (
            // Every open bill of this table when there is more than one (reviews N2/R2): the
            // waiter's bill and QR bills never hide one another. Each is its own bill; picking one
            // opens it (a cloud-only QR bill is taken over first). Nothing is merged or guessed.
            <section className="qr-bill-picker" aria-label="Otvoreni računi za ovaj sto">
              <span className="qr-bill-picker__title">
                {orderId ? 'Računi za ovaj sto' : 'Izaberite račun'}
              </span>
              <ul className="qr-bill-picker__list">
                {billChoices.map((bill) => {
                  const current = bill.id === orderId;
                  return (
                    <li key={bill.id}>
                      <button
                        type="button"
                        className="qr-bill-picker__option"
                        aria-current={current || undefined}
                        disabled={current}
                        onClick={() => void chooseBill(bill.id)}
                      >
                        <span>
                          {bill.label}
                          {bill.orderNumber !== undefined ? ` #${bill.orderNumber}` : ''}
                        </span>
                        {bill.totalMinor !== undefined && (
                          <strong>{formatMinor(bill.totalMinor, currency)}</strong>
                        )}
                        <span className="qr-bill-picker__action">
                          {current ? 'Otvoren' : bill.order ? 'Otvori' : 'Preuzmi'}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <div className="cart-items">
            {isLoadingOrder && items.length === 0 && (
              <div className="pos-loading" role="status">
                Učitavanje otvorenog računa…
              </div>
            )}
            {!isLoadingOrder && items.length === 0 && <p className="pos-empty">Korpa je prazna.</p>}
            {items.map((item) => (
              <div key={item.id} className="cart-item">
                <div className="cart-item-main">
                  <span className="cart-item-name">
                    <span className="cart-item-qty">{item.quantity}×</span> {item.productName}
                  </span>
                  <span className="cart-item-price">
                    {formatMinor(item.lineTotalMinor, currency)}
                  </span>
                </div>
                {/* Own row rather than inside .cart-item-main, so the name/price row keeps its layout. */}
                {(item.modifiers.length > 0 || item.note) && (
                  <span className="cart-item-extras">
                    {item.modifiers.map((m) => m.name).join(', ')}
                    {item.note && <em> „{item.note}“</em>}
                  </span>
                )}
                <div className="cart-item-meta">
                  <span className={`cart-item-status cart-item-status--${item.status}`}>
                    {item.status === 'pending'
                      ? 'Novo'
                      : item.status === 'sent'
                        ? 'Poslato'
                        : item.status}
                  </span>
                  {/* Removal is offered for lines not yet sent, and only to users holding
                      orders.add_item -- the gateway refuses anyone else. Voiding a line already
                      in the kitchen (orders.cancel_sent_item) has no control on this screen. */}
                  {item.status === 'pending' && canVoidItem(user?.permissions, item.status) && (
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
              variant="primary"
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

      {fiscalOpen && showFiscal && (
        <FiscalPanel
          orderId={orderId}
          locationId={locationId}
          currency={currency}
          employeeId={user?.id}
          permissions={user?.permissions}
          onClose={() => setFiscalOpen(false)}
        />
      )}

      {pendingProduct &&
        (pendingProduct.modifierGroups?.length ? (
          <ItemOptionsModal
            product={pendingProduct}
            isSubmitting={isAddingItem}
            error={cartError}
            onConfirm={(quantity, options) => handleConfirmItem(quantity, options)}
            onCancel={() => setPendingProduct(null)}
          />
        ) : (
          <QuantityModal
            productName={pendingProduct.name}
            prepArea={prepAreaOf(pendingProduct.kitchenStation)}
            isSubmitting={isAddingItem}
            error={cartError}
            onConfirm={(quantity, note) => handleConfirmItem(quantity, { note })}
            onCancel={() => setPendingProduct(null)}
          />
        ))}
    </div>
  );
}
