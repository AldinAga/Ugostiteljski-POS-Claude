'use client';

import { FormEvent, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ImagePlus,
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
import type {
  Category,
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateProductDto,
  UpdateProductDto,
  Product,
} from '@/types';

const inputClass =
  'rounded-lg border px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900 dark:text-white';

// basePriceMinor je u parama/centima -- UI uvijek prikazuje i prima cijenu u
// glavnoj valuti (npr. 12.50), a konverzija ide ovdje na jednom mjestu.
function minorToDisplay(minor: number): string {
  return (minor / 100).toFixed(2);
}

function displayToMinor(display: string): number {
  const n = Number(display.replace(',', '.'));
  return Math.round((Number.isFinite(n) ? n : 0) * 100);
}

export default function CatalogPage() {
  const canManage = usePermission(PERMISSIONS.CATALOG_MANAGE);

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [editingCategory, setEditingCategory] = useState<Category | 'new' | null>(null);
  const [editingProduct, setEditingProduct] = useState<Product | 'new' | null>(null);

  const categoriesQuery = useCategories({ activeOnly: true });
  const categories = categoriesQuery.data ?? [];

  const productsQuery = useProducts({
    categoryId: selectedCategoryId ?? undefined,
    activeOnly: true,
    limit: 100,
  });
  const products = productsQuery.data?.data ?? [];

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

  async function handleDeactivateCategory(category: Category) {
    if (!confirm(`Deaktivirati kategoriju "${category.name}"? Proizvodi ostaju, ali kategorija se sakriva.`))
      return;
    setDeleteError(null);
    try {
      await deactivateCategory.mutateAsync(category.id);
      if (selectedCategoryId === category.id) setSelectedCategoryId(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Deaktivacija nije uspjela.');
    }
  }

  async function handleDeleteCategory(category: Category) {
    if (
      !confirm(
        `TRAJNO obrisati kategoriju "${category.name}"? Ovo se ne može poništiti. Proizvodi u ovoj kategoriji NEĆE biti obrisani, samo će izgubiti kategoriju.`
      )
    )
      return;
    setDeleteError(null);
    try {
      await deleteCategory.mutateAsync(category.id);
      if (selectedCategoryId === category.id) setSelectedCategoryId(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Brisanje nije uspjelo.');
    }
  }

  async function handleDeleteProduct(product: Product) {
    if (!confirm(`TRAJNO obrisati proizvod "${product.name}"? Ovo se ne može poništiti.`)) return;
    setDeleteError(null);
    try {
      await deleteProduct.mutateAsync(product.id);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Brisanje nije uspjelo.');
    }
  }

  return (
    <div>
      <div className="mb-6 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold admin-heading">Katalog</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Kategorije i proizvodi menija — dodajte vrste jela/pića i njihove slike.
          </p>
        </div>
      </div>

      {!canManage && (
        <p className="mb-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
          Za upravljanje katalogom (dodavanje/izmjena kategorija i proizvoda) potrebno je ovlaštenje{' '}
          <code>catalog.manage</code>. Trenutno imate samo prikaz.
        </p>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Kategorije */}
      {/* ------------------------------------------------------------------ */}
      <section className="admin-card p-5" aria-label="Kategorije">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Kategorije</h2>
          {canManage && (
            <button
              type="button"
              onClick={() => setEditingCategory('new')}
              className="btn-primary press flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" strokeWidth={2.5} />
              Nova kategorija
            </button>
          )}
        </div>

        {categoriesQuery.isLoading && (
          <p role="status" className="py-6 text-center text-sm text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        )}
        {categoriesQuery.isError && (
          <p role="alert" className="py-6 text-center text-sm text-red-600">
            Nije moguće učitati kategorije.
          </p>
        )}

        {!categoriesQuery.isLoading && !categoriesQuery.isError && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSelectedCategoryId(null)}
              className={`rounded-full px-4 py-2 text-sm font-medium transition ${
                selectedCategoryId === null
                  ? 'bg-gradient-to-b from-primary-500 to-primary-700 text-white shadow-sm'
                  : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
              }`}
            >
              Sve
            </button>
            {categories.map((category) => (
              <div key={category.id} className="group relative">
                <button
                  type="button"
                  onClick={() => setSelectedCategoryId(category.id)}
                  className={`flex items-center gap-2 rounded-full py-2 pl-2 pr-4 text-sm font-medium transition ${
                    selectedCategoryId === category.id
                      ? 'bg-gradient-to-b from-primary-500 to-primary-700 text-white shadow-sm'
                      : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'
                  }`}
                >
                  <span
                    className="flex h-6 w-6 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-primary-100 to-primary-300 text-primary-700 dark:from-primary-900 dark:to-primary-700 dark:text-primary-100"
                    style={category.color ? { background: category.color } : undefined}
                  >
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
                  <div className="pointer-events-none absolute -right-1 -top-1 flex gap-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label={`Uredi kategoriju ${category.name}`}
                      onClick={() => setEditingCategory(category)}
                      className="flex h-5 w-5 items-center justify-center rounded-full bg-white text-gray-600 shadow ring-1 ring-gray-200 dark:bg-gray-700 dark:text-gray-200"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Deaktiviraj kategoriju ${category.name}`}
                      title="Deaktiviraj (sakrij, može se vratiti iz baze po potrebi)"
                      onClick={() => handleDeactivateCategory(category)}
                      className="flex h-5 w-5 items-center justify-center rounded-full bg-white text-gray-600 shadow ring-1 ring-gray-200 dark:bg-gray-700 dark:text-gray-200"
                    >
                      <Archive className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Trajno obriši kategoriju ${category.name}`}
                      title="Trajno obriši"
                      onClick={() => handleDeleteCategory(category)}
                      className="flex h-5 w-5 items-center justify-center rounded-full bg-white text-red-600 shadow ring-1 ring-gray-200 dark:bg-gray-700"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
            ))}
            {categories.length === 0 && (
              <p className="py-2 text-sm text-gray-400">Još nema kategorija.</p>
            )}
          </div>
        )}
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* Proizvodi */}
      {/* ------------------------------------------------------------------ */}
      <section className="mt-6" aria-label="Proizvodi">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Proizvodi {selectedCategoryId && '— filtrirano po kategoriji'}
          </h2>
          {canManage && (
            <button
              type="button"
              onClick={() => setEditingProduct('new')}
              className="btn-primary press flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" strokeWidth={2.5} />
              Novi proizvod
            </button>
          )}
        </div>

        {productsQuery.isLoading && (
          <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        )}
        {productsQuery.isError && (
          <p role="alert" className="py-8 text-center text-red-600">
            Nije moguće učitati proizvode.
          </p>
        )}
        {deleteError && (
          <p role="alert" className="mb-3 text-sm text-red-600">
            {deleteError}
          </p>
        )}

        {!productsQuery.isLoading && !productsQuery.isError && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {products.map((product) => (
              <ProductCard
                key={product.id}
                product={product}
                canManage={canManage}
                onEdit={() => setEditingProduct(product)}
                onDelete={() => handleDeleteProduct(product)}
              />
            ))}
            {products.length === 0 && (
              <p className="col-span-full py-8 text-center text-sm text-gray-400">
                Nema proizvoda{selectedCategoryId ? ' u ovoj kategoriji' : ''}.
              </p>
            )}
          </div>
        )}
      </section>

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
  canManage,
  onEdit,
  onDelete,
}: {
  product: Product;
  canManage: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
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
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-gray-400 dark:text-gray-500">
            <ImagePlus className="h-8 w-8" strokeWidth={1.5} />
            <span className="text-xs">Bez slike</span>
          </div>
        )}
        {canManage && (
          <div className="absolute right-2 top-2 flex gap-1.5">
            <button
              type="button"
              onClick={onEdit}
              aria-label={`Uredi ${product.name}`}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/90 text-gray-700 shadow backdrop-blur-sm transition hover:bg-white dark:bg-gray-900/80 dark:text-gray-200"
            >
              <Pencil className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onDelete}
              aria-label={`Trajno obriši ${product.name}`}
              title="Trajno obriši"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/90 text-red-600 shadow backdrop-blur-sm transition hover:bg-white dark:bg-gray-900/80"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
      <div className="p-3">
        <p className="truncate text-sm font-medium text-gray-900 dark:text-white">{product.name}</p>
        <div className="mt-1 flex items-center justify-between">
          <span className="text-sm font-semibold text-primary-600 dark:text-primary-400" data-numeric>
            {minorToDisplay(product.basePriceMinor)} {product.currency}
          </span>
          {!product.isActive && (
            <span className="text-xs text-gray-400">Neaktivan</span>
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
        setError(err instanceof Error ? err.message : 'Upload slike nije uspio.');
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
          | { id: string }
          | undefined;
        // Korak 2: ako je korisnik odabrao fajl prije kreiranja, sad ga upload-uj.
        const file = fileInputRef.current?.files?.[0];
        if (created?.id && file) {
          try {
            await onUploadImage(created.id, file);
          } catch (err) {
            setError(err instanceof Error ? `Kategorija je kreirana, ali upload slike nije uspio: ${err.message}` : 'Kategorija je kreirana, ali upload slike nije uspio.');
            return;
          }
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <form
        onSubmit={onSubmit}
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {category ? `Uredi kategoriju` : 'Nova kategorija'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zatvori"
            className="rounded-full p-1 text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mb-4 flex justify-center">
          <label className="group relative flex h-24 w-24 cursor-pointer items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-gray-100 to-gray-200 text-gray-400 ring-2 ring-white shadow dark:from-gray-700 dark:to-gray-900">
            {previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <ImagePlus className="h-8 w-8" strokeWidth={1.5} />
            )}
            <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
              <Upload className="h-5 w-5" />
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => handleFileChange(e.target.files?.[0])}
            />
          </label>
        </div>
        {uploading && (
          <p className="mb-2 text-center text-xs text-gray-500">Otpremanje slike…</p>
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

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200"
          >
            Otkaži
          </button>
          <button type="submit" disabled={saving} className="btn-primary press">
            {saving ? 'Čuvanje…' : 'Sačuvaj'}
          </button>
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
  const fileInputRef = useRef<HTMLInputElement>(null);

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
        setError(err instanceof Error ? err.message : 'Upload slike nije uspio.');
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

    if (!name) {
      setError('Naziv je obavezan.');
      return;
    }
    const basePriceMinor = displayToMinor(priceStr);
    if (!priceStr || basePriceMinor <= 0) {
      setError('Cijena mora biti veća od 0.');
      return;
    }

    const allergens = allergensStr
      ? allergensStr.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const tags = tagsStr
      ? tagsStr.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    setSaving(true);
    try {
      if (product) {
        await onUpdate(product.id, {
          name,
          basePriceMinor,
          categoryId,
          description: description || undefined,
          allergens,
          tags,
          kitchenStation: kitchenStation || undefined,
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
        })) as { id: string } | undefined;
        const file = fileInputRef.current?.files?.[0];
        if (created?.id && file) {
          try {
            await onUploadImage(created.id, file);
          } catch (err) {
            setError(err instanceof Error ? `Proizvod je kreiran, ali upload slike nije uspio: ${err.message}` : 'Proizvod je kreiran, ali upload slike nije uspio.');
            return;
          }
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <form
        onSubmit={onSubmit}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {product ? `Uredi proizvod` : 'Novi proizvod'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zatvori"
            className="rounded-full p-1 text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mb-4 flex justify-center">
          <label className="group relative flex aspect-[4/3] w-full max-w-xs cursor-pointer items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br from-gray-100 to-gray-200 text-gray-400 ring-1 ring-gray-200 dark:from-gray-700 dark:to-gray-900 dark:ring-gray-700">
            {previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <div className="flex flex-col items-center gap-1.5">
                <ImagePlus className="h-8 w-8" strokeWidth={1.5} />
                <span className="text-xs">Dodaj sliku</span>
              </div>
            )}
            <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
              <Upload className="h-6 w-6" />
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => handleFileChange(e.target.files?.[0])}
            />
          </label>
        </div>
        {uploading && (
          <p className="mb-2 text-center text-xs text-gray-500">Otpremanje slike…</p>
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
              Cijena ({product?.currency ?? 'BAM'})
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
            <label htmlFor="prod-category" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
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
            <label htmlFor="prod-station" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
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
            <label htmlFor="prod-allergens" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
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
        </div>

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200"
          >
            Otkaži
          </button>
          <button type="submit" disabled={saving} className="btn-primary press">
            {saving ? 'Čuvanje…' : 'Sačuvaj'}
          </button>
        </div>
      </form>
    </div>
  );
}
