import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useDialogA11y } from '@/hooks/useDialogA11y';
import {
  AllergenInfo,
  CategoryIcon,
  DemoChip,
  GuestRequestBar,
  ItemOptionsSheet,
  Logo,
} from '@/components';
import {
  ALLERGEN_CODES,
  allergenKey,
  hiddenByAllergenFilter,
  pickDescription,
  type AllergenCode,
} from '@/utils/allergens';
import { sortedGroups, type CartModifier } from '@/utils/modifierSelection';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore, type Category, type Product } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { formatMinor } from '@/utils/money';
import { useT } from '@/i18n';
import { useAnnouncement } from '@/hooks/useAnnouncement';
import { OfflineBar } from '@/components/OfflineBar';
import { UnavailableNotice } from '@/components/UnavailableNotice';

function PlusIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function ChevronUpIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M6 15l6-6 6 6" />
    </svg>
  );
}

/** Cart bottom sheet; its own component so the focus trap mounts and unmounts with it. */
function CartSheet({
  onClose,
  label,
  children,
}: {
  onClose: () => void;
  label: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogA11y(ref, onClose);
  return (
    <>
      <div className="cart-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        ref={ref}
        tabIndex={-1}
        className="cart-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={label}
      >
        <div className="cart-sheet-handle" aria-hidden="true" />
        {children}
      </div>
    </>
  );
}

/** Cards whose photo is above the fold on a phone (2 columns, first two rows). */
const EAGER_IMAGES = 4;

export function MenuPage() {
  const { t, lang } = useT();
  const navigate = useNavigate();
  const session = useSessionStore((state) => state.session);
  // Flags are OFF unless the session says otherwise: no flag, no change to the menu.
  const showAllergens = session?.menu?.showAllergens === true;
  const showDescriptions = session?.menu?.showDescriptions === true;
  const [avoid, setAvoid] = useState<AllergenCode[]>([]);
  const {
    categories,
    products,
    isLoading: catalogLoading,
    error: catalogError,
    errorKey: catalogErrorKey,
    loaded,
    unavailable,
    fetchCatalog,
  } = useCatalogStore();
  const {
    items,
    isSubmitting,
    error: cartError,
    errorKey: cartErrorKey,
    orderLocked,
    rateLimited,
    pendingSent,
    lastOrderId,
    addProduct,
    setNote,
    changeQuantity,
    clearError,
    submitOrder,
  } = useCartStore();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  // Shown on the page, or inside the cart sheet while it is open: the sheet's backdrop covers the page.
  const cartBanner = cartError ? (
    <div className="banner banner--error" role="alert">
      {cartErrorKey ? t(cartErrorKey) : cartError}
      <button type="button" className="banner-dismiss" onClick={clearError}>
        {t('menu.ok')}
      </button>
    </div>
  ) : orderLocked ? (
    <div className="banner banner--error" role="status">
      {t('unavailable.order')}
    </div>
  ) : null;
  // Product whose options sheet is open (only products that have modifier groups).
  const [optionsProduct, setOptionsProduct] = useState<Product | null>(null);
  // Transient "just happened" flags, cleared on a timer -- not cart state, so they don't
  // belong in the store. bumpedProductId re-plays the add-button's squash animation even if
  // the same product is tapped twice in a row (a plain CSS class toggle wouldn't re-trigger
  // without a key change); cartBump does the same for the floating pill.
  const [bumpedProductId, setBumpedProductId] = useState<string | null>(null);
  const [cartBump, setCartBump] = useState(false);
  // Screen-reader confirmation for adds: the visual feedback is only a bounce.
  const [announcement, setAnnouncement] = useAnnouncement();
  const bumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cartBumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // Derived, not synced by an effect: with an effect the first paint after the catalog lands
  // showed every product, then collapsed to the first category one frame later (CLS 0.48 and
  // ~920 kB of images in Lighthouse whenever the API answered fast).
  const activeCategoryId = selectedCategoryId ?? categories[0]?.id ?? null;

  useEffect(() => {
    if (lastOrderId) navigate('/poslato', { replace: true });
  }, [lastOrderId, navigate]);

  useEffect(() => {
    return () => {
      if (bumpTimer.current) clearTimeout(bumpTimer.current);
      if (cartBumpTimer.current) clearTimeout(cartBumpTimer.current);
    };
  }, []);

  const categoriesById = useMemo(() => {
    const map = new Map<string, Category>();
    for (const category of categories) map.set(category.id, category);
    return map;
  }, [categories]);

  const itemsByProductId = useMemo(() => {
    const map = new Map<string, (typeof items)[number]>();
    for (const item of items) map.set(item.productId, item);
    return map;
  }, [items]);

  const visibleProducts = useMemo(
    () =>
      products.filter(
        (p) =>
          (activeCategoryId ? p.categoryId === activeCategoryId : true) &&
          !(showAllergens && hiddenByAllergenFilter(p, avoid))
      ),
    [products, activeCategoryId, showAllergens, avoid]
  );

  const totalMinor = useMemo(
    () => items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0),
    [items]
  );
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const currency = session?.currency ?? 'RSD';

  function handleAdd(product: Product, options?: { modifiers?: CartModifier[]; note?: string }) {
    addProduct(product, options);
    setAnnouncement(t('cart.added', { name: product.name }));
    setBumpedProductId(product.id);
    setCartBump(true);
    if (bumpTimer.current) clearTimeout(bumpTimer.current);
    if (cartBumpTimer.current) clearTimeout(cartBumpTimer.current);
    bumpTimer.current = setTimeout(() => setBumpedProductId(null), 420);
    cartBumpTimer.current = setTimeout(() => setCartBump(false), 420);
  }

  if (!session) return null;
  // An existing order still redirects to /poslato above, so its status stays reachable.
  if (unavailable) return <UnavailableNotice />;

  const branding = session.branding;
  const hasHeroPhoto = Boolean(branding?.backgroundImageUrl);

  return (
    <main className="guest-screen guest-screen--with-requests">
      {/* Restaurant's own cover photo (admin-web Settings > Organizacija), Wolt/Glovo-style --
          shown as a hero banner above the menu rather than tiled behind the whole scrollable
          page, which would fight with card/text legibility further down. Absent for a tenant
          who hasn't uploaded one -- the plain header below still renders either way. */}
      {hasHeroPhoto && (
        <div
          className="guest-hero"
          style={{ backgroundImage: `url('${branding!.backgroundImageUrl}')` }}
        >
          <div className="guest-hero-scrim" />
          <div className="guest-hero-content">
            <Logo wordmark={false} logoUrl={branding?.logoUrl} tenantName={branding?.tenantName} />
            {branding?.tenantName && <span className="guest-hero-name">{branding.tenantName}</span>}
          </div>
        </div>
      )}

      <header className="guest-header">
        <h1 className="sr-only">{branding?.tenantName || 'Ugostiteljski POS'}</h1>
        <Logo
          wordmark={!hasHeroPhoto}
          logoUrl={branding?.logoUrl}
          tenantName={branding?.tenantName}
        />
        <DemoChip isDemo={session.isDemo} />
        <span className="guest-header-table">{session.tableLabel}</span>
      </header>

      <OfflineBar />
      {catalogError && (
        <div className="banner banner--error" role="alert">
          {catalogErrorKey ? t(catalogErrorKey) : catalogError}
          <button
            type="button"
            className="banner-dismiss"
            disabled={catalogLoading}
            onClick={() => void fetchCatalog()}
          >
            {t('menu.retry')}
          </button>
        </div>
      )}
      {!cartOpen && cartBanner}
      {pendingSent && itemCount === 0 && (
        <div className="banner banner--error" role="status" data-testid="pending-order">
          {t('order.pending')}
          <button
            type="button"
            className="banner-dismiss"
            disabled={isSubmitting}
            onClick={() => void submitOrder()}
          >
            {t('order.pending.check')}
          </button>
        </div>
      )}

      <div className="category-scroll" role="tablist" aria-label={t('menu.categories')}>
        {categories.map((category) => {
          const active = activeCategoryId === category.id;
          return (
            <button
              key={category.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`category-pill${active ? ' category-pill--active' : ''}`}
              onClick={() => setSelectedCategoryId(category.id)}
            >
              <span className="category-pill-icon">
                <CategoryIcon icon={category.icon} />
              </span>
              {category.name}
            </button>
          );
        })}
      </div>

      {showAllergens && (
        <div className="allergen-filter" role="group" aria-label={t('allergen.filter')}>
          <span className="allergen-filter-label">{t('allergen.filter')}:</span>
          {ALLERGEN_CODES.map((code) => {
            const on = avoid.includes(code);
            return (
              <button
                key={code}
                type="button"
                className={`allergen-filter-chip${on ? ' allergen-filter-chip--on' : ''}`}
                aria-pressed={on}
                onClick={() => setAvoid((a) => (on ? a.filter((c) => c !== code) : [...a, code]))}
              >
                {t(allergenKey(code))}
              </button>
            );
          })}
        </div>
      )}

      <div className="product-grid">
        {catalogLoading && !loaded && (
          <>
            <p className="sr-only" role="status">
              {t('menu.loading')}
            </p>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="product-card-skeleton" aria-hidden="true" />
            ))}
          </>
        )}
        {visibleProducts.map((product, index) => {
          const category = product.categoryId ? categoriesById.get(product.categoryId) : null;
          const hasOptions = sortedGroups(product.modifierGroups).length > 0;
          const cartItem = hasOptions ? undefined : itemsByProductId.get(product.id);
          return (
            <div key={product.id} className="product-card">
              <div className="product-card-image-wrap">
                <span className="product-card-image">
                  {product.imageUrl ? (
                    <img
                      src={product.imageUrl}
                      alt=""
                      width={400}
                      height={400}
                      decoding="async"
                      // The first row is the LCP; a lazy image waits for layout (React 18 has no fetchPriority prop).
                      {...(index < EAGER_IMAGES ? {} : { loading: 'lazy' as const })}
                      {...(index === 0 ? { fetchpriority: 'high' } : {})}
                    />
                  ) : (
                    <CategoryIcon icon={category?.icon} />
                  )}
                </span>

                {cartItem ? (
                  <div className="product-card-stepper">
                    <button
                      type="button"
                      onClick={() => changeQuantity(cartItem.id, -1)}
                      aria-label={t('menu.decrease', { name: product.name })}
                    >
                      −
                    </button>
                    <span className="product-card-stepper-qty">{cartItem.quantity}</span>
                    <button
                      type="button"
                      onClick={() => handleAdd(product)}
                      aria-label={t('menu.increase', { name: product.name })}
                    >
                      +
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`product-card-add${bumpedProductId === product.id ? ' product-card-add--bump' : ''}`}
                    onClick={() => (hasOptions ? setOptionsProduct(product) : handleAdd(product))}
                    aria-label={t('menu.add', { name: product.name })}
                  >
                    <PlusIcon />
                  </button>
                )}
              </div>
              <div className="product-card-body">
                <p className="product-card-name">{product.name}</p>
                <p className="product-card-price">
                  {formatMinor(product.basePriceMinor, currency)}
                </p>
                {showDescriptions && pickDescription(product, lang) && (
                  <p className="product-card-desc">{pickDescription(product, lang)}</p>
                )}
                {showAllergens && <AllergenInfo product={product} />}
              </div>
            </div>
          );
        })}
        {loaded && visibleProducts.length === 0 && <p className="guest-empty">{t('menu.empty')}</p>}
      </div>
      {showAllergens && <p className="allergen-disclaimer">{t('allergen.disclaimer')}</p>}

      {itemCount > 0 && (
        <button
          type="button"
          className={`cart-pill${cartBump ? ' cart-pill--bump' : ''}`}
          onClick={() => setCartOpen(true)}
          aria-haspopup="dialog"
          aria-label={`${t('cart.pill')}: ${t('cart.pillCount', { count: itemCount })}, ${formatMinor(totalMinor, currency)}`}
        >
          <span className="cart-pill-badge">{itemCount}</span>
          <span className="cart-pill-label">{t('cart.pill')}</span>
          <span className="cart-pill-total">{formatMinor(totalMinor, currency)}</span>
          <ChevronUpIcon className="cart-pill-chevron" />
        </button>
      )}

      {cartOpen && (
        <CartSheet onClose={() => setCartOpen(false)} label={t('cart.dialog')}>
          <>
            <h2 className="cart-sheet-title">{t('cart.title')}</h2>

            <div className="guest-cart-items">
              {items.map((item) => (
                <div key={item.id} className="guest-cart-item">
                  <span className="guest-cart-item-name">
                    {item.productName}
                    {item.modifiers.length > 0 && (
                      <span className="guest-cart-item-mods">
                        {item.modifiers.map((m) => m.name).join(', ')}
                      </span>
                    )}
                  </span>
                  <div className="guest-cart-item-controls">
                    <button
                      type="button"
                      className="quantity-step-button"
                      onClick={() => changeQuantity(item.id, -1)}
                      aria-label={t('menu.decrease', { name: item.productName })}
                    >
                      −
                    </button>
                    <span className="guest-cart-item-qty">{item.quantity}</span>
                    <button
                      type="button"
                      className="quantity-step-button"
                      onClick={() => changeQuantity(item.id, 1)}
                      aria-label={t('menu.increase', { name: item.productName })}
                    >
                      +
                    </button>
                  </div>
                  <span className="guest-cart-item-price">
                    {formatMinor(item.quantity * item.unitPriceMinor, currency)}
                  </span>
                  {/* Own full-width row: inside the name column it was squeezed to a few characters. */}
                  <input
                    className="guest-cart-item-note"
                    type="text"
                    maxLength={200}
                    placeholder={t('cart.notePlaceholder')}
                    aria-label={t('cart.noteFor', { name: item.productName })}
                    value={item.note}
                    onChange={(e) => setNote(item.id, e.target.value)}
                  />
                </div>
              ))}
            </div>

            {cartBanner}
            <button
              type="button"
              className="guest-submit-button"
              disabled={isSubmitting || orderLocked || rateLimited}
              onClick={() => void submitOrder()}
            >
              {isSubmitting
                ? t('cart.sending')
                : t('cart.submit', { count: itemCount, total: formatMinor(totalMinor, currency) })}
            </button>
          </>
        </CartSheet>
      )}
      {optionsProduct && (
        <ItemOptionsSheet
          product={optionsProduct}
          currency={currency}
          onClose={() => setOptionsProduct(null)}
          onAdd={(modifiers, note) => {
            handleAdd(optionsProduct, { modifiers, note });
            setOptionsProduct(null);
          }}
        />
      )}
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
      <GuestRequestBar />
    </main>
  );
}
