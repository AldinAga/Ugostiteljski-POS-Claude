import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { CategoryIcon, Logo } from '@/components';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore, type Category } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { formatMinor } from '@/utils/money';
import { readableTextColor } from '@/utils/color';

const FALLBACK_CATEGORY_COLOR = '#60a5fa';

export function MenuPage() {
  const navigate = useNavigate();
  const session = useSessionStore((state) => state.session);
  const {
    categories,
    products,
    isLoading: catalogLoading,
    error: catalogError,
    loaded,
    fetchCatalog,
  } = useCatalogStore();
  const {
    items,
    isSubmitting,
    error: cartError,
    lastOrderId,
    addProduct,
    changeQuantity,
    clearError,
    submitOrder,
  } = useCartStore();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);

  useEffect(() => {
    if (!session) navigate('/', { replace: true });
  }, [session, navigate]);

  // Deliberately NOT gated on `!loaded && !catalogLoading` in the dependency array: `loaded`
  // stays false forever on a failed fetch, and catalogLoading flips back to false once that
  // failed request settles -- re-evaluating "should I fetch?" on every state change this call
  // itself produces retries in a tight loop with no backoff until the server 429s (confirmed:
  // 500 requests in a couple seconds against an unreachable backend). fetchCatalog() already
  // no-ops via its own isLoading guard if called while in flight, so calling it once here, on
  // mount only, is both sufficient and safe -- the "Pokušaj ponovo" banner button covers a
  // deliberate retry.
  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  useEffect(() => {
    if (!selectedCategoryId && categories.length > 0) setSelectedCategoryId(categories[0].id);
  }, [categories, selectedCategoryId]);

  useEffect(() => {
    if (lastOrderId) navigate('/poslato', { replace: true });
  }, [lastOrderId, navigate]);

  const categoriesById = useMemo(() => {
    const map = new Map<string, Category>();
    for (const category of categories) map.set(category.id, category);
    return map;
  }, [categories]);

  const visibleProducts = useMemo(
    () => products.filter((p) => (selectedCategoryId ? p.categoryId === selectedCategoryId : true)),
    [products, selectedCategoryId]
  );

  const totalMinor = useMemo(
    () => items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0),
    [items]
  );
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const currency = session?.currency ?? 'RSD';

  if (!session) return null;

  return (
    <div className="guest-screen">
      <header className="guest-header">
        <Logo wordmark={false} />
        <span className="guest-header-table">{session.tableLabel}</span>
      </header>

      {catalogError && (
        <div className="banner banner--error" role="alert">
          {catalogError}
        </div>
      )}
      {cartError && (
        <div className="banner banner--error" role="alert">
          {cartError}
          <button type="button" className="banner-dismiss" onClick={clearError}>
            U redu
          </button>
        </div>
      )}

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
                { '--category-color': color, '--category-text-color': readableTextColor(color) } as CSSProperties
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
        {catalogLoading && !loaded && <p className="guest-empty">Učitavanje menija…</p>}
        {visibleProducts.map((product) => {
          const category = product.categoryId ? categoriesById.get(product.categoryId) : null;
          const color = category?.color || FALLBACK_CATEGORY_COLOR;
          return (
            <button
              key={product.id}
              type="button"
              className="product-tile"
              onClick={() => addProduct(product)}
            >
              <span
                className="product-tile-image"
                style={{ '--category-color': color } as CSSProperties}
              >
                {product.imageUrl ? (
                  <img src={product.imageUrl} alt="" loading="lazy" />
                ) : (
                  <CategoryIcon icon={category?.icon} />
                )}
              </span>
              <span className="product-tile-name">{product.name}</span>
              <span className="product-tile-price">{formatMinor(product.basePriceMinor, currency)}</span>
            </button>
          );
        })}
        {loaded && visibleProducts.length === 0 && (
          <p className="guest-empty">Nema artikala u ovoj kategoriji.</p>
        )}
      </div>

      {items.length > 0 && (
        <div className="guest-cart">
          <div className="guest-cart-items">
            {items.map((item) => (
              <div key={item.id} className="guest-cart-item">
                <span className="guest-cart-item-name">{item.productName}</span>
                <div className="guest-cart-item-controls">
                  <button
                    type="button"
                    className="quantity-step-button"
                    onClick={() => changeQuantity(item.id, -1)}
                    aria-label={`Umanji ${item.productName}`}
                  >
                    −
                  </button>
                  <span className="guest-cart-item-qty">{item.quantity}</span>
                  <button
                    type="button"
                    className="quantity-step-button"
                    onClick={() => changeQuantity(item.id, 1)}
                    aria-label={`Uvećaj ${item.productName}`}
                  >
                    +
                  </button>
                </div>
                <span className="guest-cart-item-price">
                  {formatMinor(item.quantity * item.unitPriceMinor, currency)}
                </span>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="guest-submit-button"
            disabled={isSubmitting}
            onClick={() => void submitOrder()}
          >
            {isSubmitting
              ? 'Slanje…'
              : `Pošalji narudžbinu (${itemCount}) · ${formatMinor(totalMinor, currency)}`}
          </button>
        </div>
      )}
    </div>
  );
}
