'use client';

import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Grid2x2,
  Grid3x3,
  ImagePlus,
  LayoutGrid,
  Pencil,
  Plus,
  Trash2,
  Upload,
  UtensilsCrossed,
  X,
} from 'lucide-react';
import {
  useCategories,
  useCreateCategory,
  useUpdateCategory,
  useDeactivateCategory,
  useDeleteCategory,
  useUploadCategoryImage,
  useProducts,
  useCreateProduct,
  useUpdateProduct,
  useDeleteProduct,
  useUploadProductImage,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import type {
  Category,
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateProductDto,
  UpdateProductDto,
  Product,
  RefundDisposition,
} from '@/types';

import { formatMinorInput, formatMoney } from '@/lib/money';
import { ModifiersPanel } from '@/components/catalog/ModifiersPanel';
import { useConfirm } from '@/components/ConfirmDialog';
import { COGS_ENABLED } from '@/lib/cogsFlag';
import { useModalFocus } from '@/hooks/useModalFocus';
import { useModifierGroups, useSyncProductModifierGroups } from '@/hooks/useModifiers';
import { assignedGroupIds, diffGroupIds, modifierErrorMessage } from '@/lib/modifiers';
import type { ProductModifierFields } from '@/types/modifiers';

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 dark:focus-visible:ring-primary-300 dark:focus-visible:ring-offset-gray-900';

const inputClass =
  'min-h-11 rounded-lg border px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900 dark:text-white';

// basePriceMinor je u parama -- polje cene prima i prikazuje glavnu valutu (npr. 12,50),
// a konverzija ide ovde na jednom mestu. Polje je type=number, pa traži tačku kao decimalni znak.
function minorToDisplay(minor: number): string {
  return formatMinorInput(minor).replace(',', '.');
}

function displayToMinor(display: string): number {
  const n = Number(display.replace(',', '.'));
  return Math.round((Number.isFinite(n) ? n : 0) * 100);
}

// ---------------------------------------------------------------------------
// Prikaz: veličina kartica + broj po stranici -- perzistirano po uređaju
// ---------------------------------------------------------------------------

type CardDensity = 'compact' | 'comfortable' | 'spacious';

const DENSITY_OPTIONS: { key: CardDensity; label: string; icon: typeof Grid3x3 }[] = [
  { key: 'compact', label: 'Malo', icon: Grid3x3 },
  { key: 'comfortable', label: 'Srednje', icon: Grid2x2 },
  { key: 'spacious', label: 'Veliko', icon: LayoutGrid },
];

const DENSITY_GRID_CLASS: Record<CardDensity, string> = {
  compact: 'grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8',
  comfortable: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4',
  spacious: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
};

const PAGE_SIZE_OPTIONS = [12, 24, 48, 96] as const;

const VIEW_PREFS_STORAGE_KEY = 'catalog-view-prefs';

function loadViewPrefs(): { density: CardDensity; pageSize: number } {
  if (typeof window === 'undefined') return { density: 'comfortable', pageSize: 24 };
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (!raw) return { density: 'comfortable', pageSize: 24 };
    const parsed = JSON.parse(raw);
    const density: CardDensity = ['compact', 'comfortable', 'spacious'].includes(parsed.density)
      ? parsed.density
      : 'comfortable';
    const pageSize = PAGE_SIZE_OPTIONS.includes(parsed.pageSize) ? parsed.pageSize : 24;
    return { density, pageSize };
  } catch {
    return { density: 'comfortable', pageSize: 24 };
  }
}

export default function CatalogPage() {
  const canManage = usePermission(PERMISSIONS.CATALOG_MANAGE);

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [editingCategory, setEditingCategory] = useState<Category | 'new' | null>(null);
  const [editingProduct, setEditingProduct] = useState<Product | 'new' | null>(null);

  // Učitano samo jednom, na klijentu (SSR nema pristup localStorage) -- prazno
  // podrazumijevano stanje na serveru se odmah zamijeni pravom vrijednošću odmah nakon
  // hidratacije, prije nego korisnik uopšte vidi grid.
  const [density, setDensity] = useState<CardDensity>('comfortable');
  const [pageSize, setPageSize] = useState<number>(24);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const prefs = loadViewPrefs();
    setDensity(prefs.density);
    setPageSize(prefs.pageSize);
  }, []);

  function changeDensity(next: CardDensity) {
    setDensity(next);
    window.localStorage.setItem(
      VIEW_PREFS_STORAGE_KEY,
      JSON.stringify({ density: next, pageSize })
    );
  }

  function changePageSize(next: number) {
    setPageSize(next);
    setPage(1);
    window.localStorage.setItem(
      VIEW_PREFS_STORAGE_KEY,
      JSON.stringify({ density, pageSize: next })
    );
  }

  // Promjena kategorije vraća na prvu stranicu -- ostajanje na npr. strani 3 dok filter
  // odsiječe rezultate na 1 stranicu bi ostavilo grid prazan bez objašnjenja.
  function changeCategory(id: string | null) {
    setSelectedCategoryId(id);
    setPage(1);
  }

  const categoriesQuery = useCategories({ activeOnly: true });
  const categories = categoriesQuery.data ?? [];

  const productsQuery = useProducts({
    categoryId: selectedCategoryId ?? undefined,
    activeOnly: true,
    limit: pageSize,
    page,
  });
  const products = productsQuery.data?.data ?? [];
  const total = productsQuery.data?.meta?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);

  const createCategory = useCreateCategory();
  const updateCategory = useUpdateCategory();
  const deactivateCategory = useDeactivateCategory();
  const deleteCategory = useDeleteCategory();
  const uploadCategoryImage = useUploadCategoryImage();

  const createProduct = useCreateProduct();
  const updateProduct = useUpdateProduct();
  const deleteProduct = useDeleteProduct();
  const uploadProductImage = useUploadProductImage();

  const [deleteError, setDeleteError] = useState<string | null>(null);
  const { ask, dialog: confirmDialog } = useConfirm();

  async function handleDeactivateCategory(category: Category) {
    const ok = await ask({
      title: 'Deaktivirati kategoriju?',
      message: `Kategorija "${category.name}" se sakriva. Proizvodi ostaju.`,
      confirmLabel: 'Deaktiviraj',
    });
    if (!ok) return;
    setDeleteError(null);
    try {
      await deactivateCategory.mutateAsync(category.id);
      if (selectedCategoryId === category.id) setSelectedCategoryId(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Deaktivacija nije uspela.');
    }
  }

  async function handleDeleteCategory(category: Category) {
    const ok = await ask({
      title: 'Trajno obrisati kategoriju?',
      message: `Kategorija "${category.name}" se briše i to se ne može poništiti. Proizvodi u njoj NEĆE biti obrisani, samo gube kategoriju.`,
      confirmLabel: 'Trajno obriši',
      danger: true,
    });
    if (!ok) return;
    setDeleteError(null);
    try {
      await deleteCategory.mutateAsync(category.id);
      if (selectedCategoryId === category.id) setSelectedCategoryId(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Brisanje nije uspelo.');
    }
  }

  async function handleDeleteProduct(product: Product) {
    const ok = await ask({
      title: 'Trajno obrisati proizvod?',
      message: `Proizvod "${product.name}" se briše i to se ne može poništiti.`,
      confirmLabel: 'Trajno obriši',
      danger: true,
    });
    if (!ok) return;
    setDeleteError(null);
    try {
      await deleteProduct.mutateAsync(product.id);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Brisanje nije uspelo.');
    }
  }

  return (
    <div>
      <PageHeader
        title="Katalog"
        description="Kategorije i proizvodi menija — dodajte vrste jela/pića i njihove slike."
      />

      {!canManage && (
        <p className="mb-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
          Za upravljanje katalogom (dodavanje/izmena kategorija i proizvoda) potrebno je ovlašćenje{' '}
          <code>catalog.manage</code>. Trenutno imate samo prikaz.
        </p>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Kategorije */}
      {/* ------------------------------------------------------------------ */}
      {canManage && <WriteLockNotice />}
      <section className="admin-card p-5" aria-label="Kategorije">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Kategorije</h2>
          {canManage && (
            <WriteLock>
              <button
                type="button"
                onClick={() => setEditingCategory('new')}
                className="btn-primary press flex items-center gap-1.5"
              >
                <Plus className="h-4 w-4" strokeWidth={2.5} />
                Nova kategorija
              </button>
            </WriteLock>
          )}
        </div>

        {categoriesQuery.isLoading && (
          <p role="status" className="py-6 text-center text-sm text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        )}
        {categoriesQuery.isError && (
          <QueryErrorNotice error={categoriesQuery.error}>
            <p role="alert" className="py-6 text-center text-sm text-red-600 dark:text-red-400">
              Nije moguće učitati kategorije.
            </p>
          </QueryErrorNotice>
        )}

        {!categoriesQuery.isLoading && !categoriesQuery.isError && (
          <div role="group" aria-label="Filter po kategoriji" className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => changeCategory(null)}
              aria-pressed={selectedCategoryId === null}
              className={`min-h-11 rounded-full px-4 py-2 text-sm font-medium transition ${focusRing} ${
                selectedCategoryId === null
                  ? 'bg-primary-500 text-on-primary shadow-sm'
                  : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
              }`}
            >
              Sve
            </button>
            {categories.map((category) => (
              <div key={category.id} className="group relative flex items-center gap-1 sm:block">
                <button
                  type="button"
                  onClick={() => changeCategory(category.id)}
                  aria-pressed={selectedCategoryId === category.id}
                  className={`flex min-h-11 items-center gap-2 rounded-full py-2 pl-2 pr-4 text-sm font-medium transition ${focusRing} ${
                    selectedCategoryId === category.id
                      ? 'bg-primary-500 text-on-primary shadow-sm'
                      : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
                  }`}
                >
                  <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-primary-100 to-primary-300 text-primary-700 dark:from-primary-900 dark:to-primary-700 dark:text-primary-100">
                    {category.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={category.imageUrl} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <UtensilsCrossed className="h-3.5 w-3.5" strokeWidth={2.25} />
                    )}
                  </span>
                  {category.name}
                </button>
                {canManage && (
                  <WriteLock>
                    <div className="flex gap-1 transition-opacity sm:pointer-events-none sm:absolute sm:-right-1 sm:-top-1 sm:opacity-0 sm:group-focus-within:pointer-events-auto sm:group-focus-within:opacity-100 sm:group-hover:pointer-events-auto sm:group-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={`Uredi kategoriju ${category.name}`}
                        onClick={() => setEditingCategory(category)}
                        className={`rounded-full p-2 bg-white text-gray-600 shadow ring-1 ring-gray-200 dark:bg-gray-700 dark:text-gray-200 sm:h-5 sm:w-5 ${focusRing}`}
                      >
                        <Pencil className="h-4 w-4 sm:h-3 sm:w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Deaktiviraj kategoriju ${category.name}`}
                        title="Deaktiviraj (sakrij, može se vratiti iz baze po potrebi)"
                        onClick={() => handleDeactivateCategory(category)}
                        className={`rounded-full p-2 bg-white text-gray-600 shadow ring-1 ring-gray-200 dark:bg-gray-700 dark:text-gray-200 sm:h-5 sm:w-5 ${focusRing}`}
                      >
                        <Archive className="h-4 w-4 sm:h-3 sm:w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Trajno obriši kategoriju ${category.name}`}
                        title="Trajno obriši"
                        onClick={() => handleDeleteCategory(category)}
                        className={`rounded-full p-2 bg-white text-red-600 shadow ring-1 ring-gray-200 dark:bg-gray-700 dark:text-red-400 sm:h-5 sm:w-5 ${focusRing}`}
                      >
                        <Trash2 className="h-4 w-4 sm:h-3 sm:w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </WriteLock>
                )}
              </div>
            ))}
            {categories.length === 0 && (
              <p className="py-2 text-sm text-gray-500 dark:text-gray-400">Još nema kategorija.</p>
            )}
          </div>
        )}
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* Proizvodi */}
      {/* ------------------------------------------------------------------ */}
      <section className="mt-6" aria-label="Proizvodi">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Proizvodi {selectedCategoryId && '— filtrirano po kategoriji'}
          </h2>
          {canManage && (
            <WriteLock>
              <button
                type="button"
                onClick={() => setEditingProduct('new')}
                className="btn-primary press flex items-center gap-1.5"
              >
                <Plus className="h-4 w-4" strokeWidth={2.5} />
                Novi proizvod
              </button>
            </WriteLock>
          )}
        </div>

        {/* Prikaz: veličina kartica (segmentirani kontroler) + broj po stranici. Perzistira
            se po uređaju (localStorage), ne po tenantu -- svaki radnik radi u prikazu koji
            njemu odgovara. */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/60 bg-white/60 px-3 py-2 backdrop-blur-sm dark:border-white/10 dark:bg-gray-800/40">
          <div
            role="group"
            aria-label="Veličina kartica"
            className="flex items-center gap-1 rounded-lg bg-gray-100/80 p-1 dark:bg-gray-900/60"
          >
            {DENSITY_OPTIONS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                onClick={() => changeDensity(key)}
                aria-pressed={density === key}
                title={`Veličina kartica: ${label}`}
                className={`flex min-h-11 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${focusRing} ${
                  density === key
                    ? 'bg-white text-primary-600 shadow-sm dark:bg-gray-700 dark:text-primary-300'
                    : 'text-gray-600 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={2.25} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="catalog-page-size" className="text-xs text-gray-600 dark:text-gray-400">
              Po stranici
            </label>
            <select
              id="catalog-page-size"
              value={pageSize}
              onChange={(e) => changePageSize(Number(e.target.value))}
              className={`min-h-11 rounded-lg border bg-white px-2 py-1.5 text-xs dark:border-gray-600 dark:bg-gray-900 dark:text-white ${focusRing}`}
            >
              {PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </div>
        </div>

        {productsQuery.isLoading && (
          <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        )}
        {productsQuery.isError && (
          <QueryErrorNotice error={productsQuery.error}>
            <p role="alert" className="py-8 text-center text-red-600 dark:text-red-400">
              Nije moguće učitati proizvode.
            </p>
          </QueryErrorNotice>
        )}
        {deleteError && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {deleteError}
          </p>
        )}

        {!productsQuery.isLoading && !productsQuery.isError && (
          <>
            <div
              className={`grid gap-4 transition-all duration-300 ${DENSITY_GRID_CLASS[density]}`}
            >
              {products.map((product) => (
                <ProductCard
                  key={product.id}
                  product={product}
                  density={density}
                  canManage={canManage}
                  onEdit={() => setEditingProduct(product)}
                  onDelete={() => handleDeleteProduct(product)}
                />
              ))}
              {products.length === 0 && (
                <p className="col-span-full py-8 text-center text-sm text-gray-500 dark:text-gray-400">
                  Nema proizvoda{selectedCategoryId ? ' u ovoj kategoriji' : ''}.
                </p>
              )}
            </div>

            {total > 0 && (
              <nav
                aria-label="Straničenje proizvoda"
                className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-gray-600 dark:text-gray-400"
              >
                <span>
                  {rangeStart}–{rangeEnd} od {total}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={page <= 1}
                    className={`press flex h-11 w-11 items-center justify-center rounded-lg border bg-white disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:bg-gray-800 ${focusRing}`}
                    aria-label="Prethodna stranica"
                  >
                    <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <span className="min-w-[4.5rem] text-center" aria-live="polite">
                    Strana {page} / {pageCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                    disabled={page >= pageCount}
                    className={`press flex h-11 w-11 items-center justify-center rounded-lg border bg-white disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:bg-gray-800 ${focusRing}`}
                    aria-label="Sledeća stranica"
                  >
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </nav>
            )}
          </>
        )}
      </section>

      <ModifiersPanel />
      {confirmDialog}

      {editingCategory && (
        <CategoryFormModal
          category={editingCategory === 'new' ? null : editingCategory}
          onClose={() => setEditingCategory(null)}
          onCreate={(data) => createCategory.mutateAsync(data)}
          onUpdate={(id, data) => updateCategory.mutateAsync({ id, data })}
          onUploadImage={(id, file) => uploadCategoryImage.mutateAsync({ id, file })}
        />
      )}

      {editingProduct && (
        <ProductFormModal
          product={editingProduct === 'new' ? null : editingProduct}
          categories={categories}
          defaultCategoryId={selectedCategoryId}
          onClose={() => setEditingProduct(null)}
          onCreate={(data) => createProduct.mutateAsync(data)}
          onUpdate={(id, data) => updateProduct.mutateAsync({ id, data })}
          onUploadImage={(id, file) => uploadProductImage.mutateAsync({ id, file })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kartica proizvoda
// ---------------------------------------------------------------------------

function ProductCard({
  product,
  density,
  canManage,
  onEdit,
  onDelete,
}: {
  product: Product;
  density: CardDensity;
  canManage: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const compact = density === 'compact';
  const spacious = density === 'spacious';

  return (
    <div className="admin-card group overflow-hidden">
      <div className="relative aspect-[4/3] w-full overflow-hidden bg-gradient-to-br from-gray-100 to-gray-200 dark:from-gray-700 dark:to-gray-800">
        {product.imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={product.imageUrl}
            alt={product.name}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-gray-500 dark:text-gray-400">
            <ImagePlus
              aria-hidden="true"
              className={compact ? 'h-5 w-5' : 'h-8 w-8'}
              strokeWidth={1.5}
            />
            {!compact && <span className="text-xs">Bez slike</span>}
          </div>
        )}
        {canManage && (
          <WriteLock>
            <div className="absolute right-2 top-2 flex gap-1.5">
              <button
                type="button"
                onClick={onEdit}
                aria-label={`Uredi ${product.name}`}
                className={`flex h-11 w-11 items-center justify-center rounded-full bg-white/90 text-gray-700 shadow backdrop-blur-sm transition hover:bg-white dark:bg-gray-900/80 dark:text-gray-200 ${focusRing}`}
              >
                <Pencil className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={onDelete}
                aria-label={`Trajno obriši ${product.name}`}
                title="Trajno obriši"
                className={`flex h-11 w-11 items-center justify-center rounded-full bg-white/90 text-red-600 shadow backdrop-blur-sm transition hover:bg-white dark:bg-gray-900/80 dark:text-red-400 ${focusRing}`}
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </WriteLock>
        )}
      </div>
      <div className={compact ? 'p-2' : spacious ? 'p-4' : 'p-3'}>
        <p
          className={`truncate font-medium text-gray-900 dark:text-white ${spacious ? 'text-base' : 'text-sm'}`}
        >
          {product.name}
        </p>
        <div className="mt-1 flex items-center justify-between">
          <span
            className={`font-semibold text-primary-600 dark:text-primary-400 ${spacious ? 'text-base' : 'text-sm'}`}
            data-numeric
          >
            {formatMoney(product.basePriceMinor, product.currency)}
          </span>
          {!product.isActive && !compact && (
            <span className="text-xs text-gray-500 dark:text-gray-400">Neaktivan</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal: kategorija
// ---------------------------------------------------------------------------

function CategoryFormModal({
  category,
  onClose,
  onCreate,
  onUpdate,
  onUploadImage,
}: {
  category: Category | null;
  onClose: () => void;
  onCreate: (data: CreateCategoryDto) => Promise<unknown>;
  onUpdate: (id: string, data: UpdateCategoryDto) => Promise<unknown>;
  onUploadImage: (id: string, file: File) => Promise<unknown>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(category?.imageUrl ?? null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFileChange(file: File | undefined) {
    if (!file) return;
    setPreviewUrl(URL.createObjectURL(file));
    // Za izmjenu postojeće kategorije, upload ide odmah -- kategorija već postoji.
    if (category) {
      setUploading(true);
      setError(null);
      try {
        await onUploadImage(category.id, file);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Upload slike nije uspeo.');
      } finally {
        setUploading(false);
      }
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const code = String(form.get('code') ?? '').trim();
    const description = String(form.get('description') ?? '').trim();

    if (!name) {
      setError('Naziv je obavezan.');
      return;
    }
    if (!category && !code) {
      setError('Šifra je obavezna.');
      return;
    }

    setSaving(true);
    try {
      if (category) {
        await onUpdate(category.id, { name, description: description || undefined });
      } else {
        // Korak 1: kreiraj kategoriju bez slike.
        const created = (await onCreate({ name, code, description: description || undefined })) as
          { id: string } | undefined;
        // Korak 2: ako je korisnik odabrao fajl prije kreiranja, sad ga upload-uj.
        const file = fileInputRef.current?.files?.[0];
        if (created?.id && file) {
          try {
            await onUploadImage(created.id, file);
          } catch (err) {
            setError(
              err instanceof Error
                ? `Kategorija je kreirana, ali upload slike nije uspeo: ${err.message}`
                : 'Kategorija je kreirana, ali upload slike nije uspeo.'
            );
            return;
          }
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje nije uspelo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cat-modal-title"
    >
      <form
        onSubmit={onSubmit}
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 id="cat-modal-title" className="text-lg font-semibold text-gray-900 dark:text-white">
            {category ? `Uredi kategoriju` : 'Nova kategorija'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zatvori"
            className={`flex h-11 w-11 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700 ${focusRing}`}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <WriteLock>
          <div className="mb-4 flex justify-center">
            <label className="group relative flex h-24 w-24 cursor-pointer items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-gray-100 to-gray-200 text-gray-500 ring-2 ring-white shadow focus-within:ring-primary-500 dark:from-gray-700 dark:to-gray-900 dark:text-gray-300">
              {previewUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewUrl} alt="" className="h-full w-full object-cover" />
              ) : (
                <ImagePlus className="h-8 w-8" strokeWidth={1.5} aria-hidden="true" />
              )}
              <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                <Upload className="h-5 w-5" aria-hidden="true" />
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label="Slika kategorije"
                className="sr-only"
                onChange={(e) => handleFileChange(e.target.files?.[0])}
              />
            </label>
          </div>
          {uploading && (
            <p role="status" className="mb-2 text-center text-xs text-gray-500 dark:text-gray-400">
              Otpremanje slike…
            </p>
          )}

          <div className="grid gap-3">
            <div className="flex flex-col">
              <label htmlFor="cat-name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Naziv
              </label>
              <input
                id="cat-name"
                name="name"
                required
                defaultValue={category?.name ?? ''}
                className={inputClass}
              />
            </div>
            {!category && (
              <div className="flex flex-col">
                <label htmlFor="cat-code" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                  Šifra
                </label>
                <input id="cat-code" name="code" required className={inputClass} />
              </div>
            )}
            <div className="flex flex-col">
              <label htmlFor="cat-desc" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Opis (opciono)
              </label>
              <textarea
                id="cat-desc"
                name="description"
                defaultValue={category?.description ?? ''}
                rows={2}
                className={inputClass}
              />
            </div>
          </div>
        </WriteLock>

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className={`min-h-11 rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200 ${focusRing}`}
          >
            Otkaži
          </button>
          <WriteLock>
            <button type="submit" disabled={saving} className="btn-primary press">
              {saving ? 'Čuvanje…' : 'Sačuvaj'}
            </button>
          </WriteLock>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal: proizvod
// ---------------------------------------------------------------------------

function ProductFormModal({
  product,
  categories,
  defaultCategoryId,
  onClose,
  onCreate,
  onUpdate,
  onUploadImage,
}: {
  product: Product | null;
  categories: Category[];
  defaultCategoryId: string | null;
  onClose: () => void;
  onCreate: (data: CreateProductDto) => Promise<unknown>;
  onUpdate: (id: string, data: UpdateProductDto) => Promise<unknown>;
  onUploadImage: (id: string, file: File) => Promise<unknown>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(product?.imageUrl ?? null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const groupsQuery = useModifierGroups();
  const syncGroups = useSyncProductModifierGroups();
  const currentGroupIds = useMemo(
    () => assignedGroupIds(product as (Product & ProductModifierFields) | null),
    [product]
  );
  const [groupIds, setGroupIds] = useState<string[]>(currentGroupIds);

  const priceDisplay = useMemo(
    () => (product ? minorToDisplay(product.basePriceMinor) : ''),
    [product]
  );

  async function handleFileChange(file: File | undefined) {
    if (!file) return;
    setPreviewUrl(URL.createObjectURL(file));
    // Za izmjenu postojećeg proizvoda, upload ide odmah, bez čekanja na dugme "Sačuvaj".
    if (product) {
      setUploading(true);
      setError(null);
      try {
        await onUploadImage(product.id, file);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Upload slike nije uspeo.');
      } finally {
        setUploading(false);
      }
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const priceStr = String(form.get('price') ?? '').trim();
    const categoryId = String(form.get('categoryId') ?? '') || undefined;
    const description = String(form.get('description') ?? '').trim();
    const allergensStr = String(form.get('allergens') ?? '').trim();
    const tagsStr = String(form.get('tags') ?? '').trim();
    const kitchenStation = String(form.get('kitchenStation') ?? '').trim();
    // Flag off: the field is not rendered and the payload stays exactly as before.
    // ASSUMPTION until the chat 9 contract: camelCase `refundDisposition`, like the other product fields.
    const disposition: { refundDisposition?: RefundDisposition } = COGS_ENABLED
      ? {
          refundDisposition:
            form.get('refundDisposition') === 'restocked' ? 'restocked' : 'written_off',
        }
      : {};

    if (!name) {
      setError('Naziv je obavezan.');
      return;
    }
    const basePriceMinor = displayToMinor(priceStr);
    if (!priceStr || basePriceMinor <= 0) {
      setError('Cena mora biti veća od 0.');
      return;
    }

    const allergens = allergensStr
      ? allergensStr
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const tags = tagsStr
      ? tagsStr
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    setSaving(true);
    try {
      let productId = product?.id;
      if (product) {
        await onUpdate(product.id, {
          name,
          basePriceMinor,
          categoryId,
          description: description || undefined,
          allergens,
          tags,
          kitchenStation: kitchenStation || undefined,
          ...disposition,
        });
      } else {
        const created = (await onCreate({
          name,
          basePriceMinor,
          categoryId,
          description: description || undefined,
          allergens,
          tags,
          kitchenStation: kitchenStation || undefined,
          ...disposition,
        })) as { id: string } | undefined;
        productId = created?.id;
        const file = fileInputRef.current?.files?.[0];
        if (created?.id && file) {
          try {
            await onUploadImage(created.id, file);
          } catch (err) {
            setError(
              err instanceof Error
                ? `Proizvod je kreiran, ali upload slike nije uspeo: ${err.message}`
                : 'Proizvod je kreiran, ali upload slike nije uspeo.'
            );
            return;
          }
        }
      }
      if (productId) {
        const { add, remove } = diffGroupIds(currentGroupIds, groupIds);
        if (add.length || remove.length) {
          try {
            await syncGroups.mutateAsync({ productId, add, remove });
          } catch (err) {
            setError(
              `Proizvod je sačuvan, ali grupe modifikatora nisu: ${modifierErrorMessage(err)}`
            );
            return;
          }
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje nije uspelo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prod-modal-title"
    >
      <form
        onSubmit={onSubmit}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 id="prod-modal-title" className="text-lg font-semibold text-gray-900 dark:text-white">
            {product ? `Uredi proizvod` : 'Novi proizvod'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zatvori"
            className={`flex h-11 w-11 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700 ${focusRing}`}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <WriteLock>
          <div className="mb-4 flex justify-center">
            <label className="group relative flex aspect-[4/3] w-full max-w-xs cursor-pointer items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br from-gray-100 to-gray-200 text-gray-500 ring-1 ring-gray-200 focus-within:ring-2 focus-within:ring-primary-500 dark:from-gray-700 dark:to-gray-900 dark:text-gray-300 dark:ring-gray-700">
              {previewUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewUrl} alt="" className="h-full w-full object-cover" />
              ) : (
                <div className="flex flex-col items-center gap-1.5">
                  <ImagePlus className="h-8 w-8" strokeWidth={1.5} aria-hidden="true" />
                  <span className="text-xs">Dodaj sliku</span>
                </div>
              )}
              <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                <Upload className="h-6 w-6" aria-hidden="true" />
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label="Slika proizvoda"
                className="sr-only"
                onChange={(e) => handleFileChange(e.target.files?.[0])}
              />
            </label>
          </div>
          {uploading && (
            <p role="status" className="mb-2 text-center text-xs text-gray-500 dark:text-gray-400">
              Otpremanje slike…
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col sm:col-span-2">
              <label htmlFor="prod-name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Naziv
              </label>
              <input
                id="prod-name"
                name="name"
                required
                defaultValue={product?.name ?? ''}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="prod-price" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Cena ({!product || product.currency === 'RSD' ? 'din.' : product.currency})
              </label>
              <input
                id="prod-price"
                name="price"
                type="number"
                step="0.01"
                min="0"
                required
                defaultValue={priceDisplay}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col">
              <label
                htmlFor="prod-category"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Kategorija
              </label>
              <select
                id="prod-category"
                name="categoryId"
                defaultValue={product?.categoryId ?? defaultCategoryId ?? ''}
                className={inputClass}
              >
                <option value="">Bez kategorije</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col sm:col-span-2">
              <label htmlFor="prod-desc" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Opis (opciono)
              </label>
              <textarea
                id="prod-desc"
                name="description"
                defaultValue={product?.description ?? ''}
                rows={2}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col">
              <label
                htmlFor="prod-station"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Kuhinjska stanica (opciono)
              </label>
              <input
                id="prod-station"
                name="kitchenStation"
                defaultValue={product?.kitchenStation ?? ''}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col">
              <label
                htmlFor="prod-allergens"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Alergeni (odvojeni zarezom)
              </label>
              <input
                id="prod-allergens"
                name="allergens"
                defaultValue={(product?.allergens ?? []).join(', ')}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col sm:col-span-2">
              <label htmlFor="prod-tags" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Oznake (odvojene zarezom)
              </label>
              <input
                id="prod-tags"
                name="tags"
                defaultValue={(product?.tags ?? []).join(', ')}
                className={inputClass}
              />
            </div>
            {COGS_ENABLED && (
              <fieldset className="sm:col-span-2">
                <legend className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                  Ishod robe pri stornu
                </legend>
                {(
                  [
                    ['written_off', 'Otpis', 'Vraćeno jelo ne ide na zalihu (hrana).'],
                    [
                      'restocked',
                      'Nazad na zalihu',
                      'Pakovana roba se vraća na zalihu po snimljenoj ceni.',
                    ],
                  ] as const
                ).map(([value, label, hint]) => (
                  <label
                    key={value}
                    className="flex min-h-11 items-start gap-2 py-1 text-sm text-gray-800 dark:text-gray-200"
                  >
                    <input
                      type="radio"
                      name="refundDisposition"
                      value={value}
                      defaultChecked={(product?.refundDisposition ?? 'written_off') === value}
                      className={`mt-0.5 h-5 w-5 ${focusRing}`}
                    />
                    <span>
                      {label}
                      <span className="block text-xs text-gray-500 dark:text-gray-400">{hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            <fieldset className="sm:col-span-2">
              <legend className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                Modifikatori (grupe opcija)
              </legend>
              {(groupsQuery.data ?? []).filter((g) => g.isActive || groupIds.includes(g.id))
                .length === 0 && (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Još nema grupa. Napravite ih u odeljku Modifikatori.
                </p>
              )}
              {(groupsQuery.data ?? [])
                .filter((g) => g.isActive || groupIds.includes(g.id))
                .map((g) => (
                  <label
                    key={g.id}
                    className="flex min-h-11 items-center gap-2 text-sm text-gray-800 dark:text-gray-200"
                  >
                    <input
                      type="checkbox"
                      className="h-5 w-5"
                      checked={groupIds.includes(g.id)}
                      onChange={(e) =>
                        setGroupIds((cur) =>
                          e.target.checked ? [...cur, g.id] : cur.filter((x) => x !== g.id)
                        )
                      }
                    />
                    {g.name}
                    {!g.isActive && (
                      <span className="text-xs text-amber-700 dark:text-amber-300">
                        (sakrivena)
                      </span>
                    )}
                  </label>
                ))}
            </fieldset>
          </div>
        </WriteLock>

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className={`min-h-11 rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200 ${focusRing}`}
          >
            Otkaži
          </button>
          <WriteLock>
            <button type="submit" disabled={saving} className="btn-primary press">
              {saving ? 'Čuvanje…' : 'Sačuvaj'}
            </button>
          </WriteLock>
        </div>
      </form>
    </div>
  );
}
