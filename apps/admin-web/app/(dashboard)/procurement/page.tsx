'use client';

import { FormEvent, useMemo, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useCancelPurchaseOrder,
  useCreatePurchaseOrder,
  useInventoryProducts,
  usePurchaseOrders,
  useReceivePurchaseOrder,
  useReorderReport,
  useStockReceipts,
  useSubmitPurchaseOrder,
  useSuppliers,
  useWarehouses,
} from '@/hooks';
import type { CreatePurchaseOrderLineDto } from '@/types';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import DateField from '@/components/DateField';
import ReceivePurchaseOrderDialog from '@/components/ReceivePurchaseOrderDialog';
import {
  procurementErrorMessage,
  RECEIPT_STATUS,
  RECEIVABLE_STATUSES,
} from '@/lib/procurementMessages';
import type { PurchaseOrder } from '@/types';
import type { ReceiveSubmit } from '@/types/procurement';
import StockCountsTab from '@/components/stockcount/StockCountsTab';
import ReorderSuggestions from '@/components/procurement/ReorderSuggestions';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { formatMinorAmount } from '@/lib/money';

const PO_STATUS: Record<string, string> = {
  draft: 'Nacrt',
  submitted: 'Poslano',
  confirmed: 'Potvrđeno',
  partially_received: 'Delimično primljeno',
  received: 'Primljeno',
  cancelled: 'Otkazano',
};

export default function ProcurementPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const [tab, setTab] = useState<'orders' | 'receipts' | 'counts' | 'reorder'>('orders');
  // Mirrors the @RequirePermission keys on the matching cloud-api routes:
  // POST /inventory/purchase-orders -> procurement.po.create
  // PATCH .../submit                -> procurement.po.submit
  // PATCH .../receive               -> procurement.goods_receipt.post
  // PATCH .../cancel                -> procurement.po.cancel
  // POST /inventory/stock-counts    -> inventory.adjustment.create
  const canCreatePo = usePermission(PERMISSIONS.PROCUREMENT_PO_CREATE);
  const canSubmitPo = usePermission(PERMISSIONS.PROCUREMENT_PO_SUBMIT);
  const canReceivePo = usePermission(PERMISSIONS.PROCUREMENT_GOODS_RECEIPT_POST);
  const canCancelPo = usePermission(PERMISSIONS.PROCUREMENT_PO_CANCEL);
  const canCreateCount = usePermission(PERMISSIONS.INVENTORY_ADJUSTMENT_CREATE);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [receiving, setReceiving] = useState<PurchaseOrder | null>(null);
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [orderFormVersion, setOrderFormVersion] = useState(0);
  const [lines, setLines] = useState<CreatePurchaseOrderLineDto[]>([
    { inventoryProductId: '', quantity: 1, unitCostMinor: 0 },
  ]);

  const enabled = Boolean(tenantId);
  const ordersQuery = usePurchaseOrders(tenantId, { status: status || undefined }, { enabled });
  const suppliersQuery = useSuppliers(tenantId, { enabled });
  const warehousesQuery = useWarehouses(tenantId, { enabled });
  const productsQuery = useInventoryProducts(tenantId, { limit: 200 }, { enabled });
  const receiptsQuery = useStockReceipts(tenantId, undefined, {
    enabled: enabled && tab === 'receipts',
  });
  const reorderQuery = useReorderReport(tenantId, undefined, {
    enabled: enabled && tab === 'reorder',
  });

  const createPo = useCreatePurchaseOrder();
  const submitPo = useSubmitPurchaseOrder();
  const receivePo = useReceivePurchaseOrder();
  const cancelPo = useCancelPurchaseOrder();

  const products = useMemo(() => productsQuery.data?.data ?? [], [productsQuery.data]);
  const orders = ordersQuery.data ?? [];
  const suppliers = suppliersQuery.data ?? [];
  const warehouses = warehousesQuery.data ?? [];

  const productOptions = useMemo(
    () => products.map((p) => ({ id: p.id, label: `${p.name}${p.sku ? ` (${p.sku})` : ''}` })),
    [products]
  );

  async function onCreateOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const orderForm = event.currentTarget;
    setError(null);
    const form = new FormData(orderForm);
    const validLines = lines.filter((line) => line.inventoryProductId && line.quantity > 0);
    if (validLines.length === 0) {
      setError('Dodajte barem jednu stavku.');
      return;
    }
    try {
      await createPo.mutateAsync({
        tenantId,
        supplierId: String(form.get('supplierId') || '') || undefined,
        warehouseId: String(form.get('warehouseId') || '') || undefined,
        expectedDeliveryDate: String(form.get('expectedDeliveryDate') || '') || undefined,
        note: String(form.get('note') || '') || undefined,
        lines: validLines.map((line) => ({
          ...line,
          unitCostMinor: Math.round(Number(line.unitCostMinor) || 0),
        })),
      });
      setLines([{ inventoryProductId: '', quantity: 1, unitCostMinor: 0 }]);
      orderForm.reset();
      // Reset the date's React state together with the native form controls.
      setOrderFormVersion((version) => version + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kreiranje naloga nije uspelo.');
    }
  }

  async function onReceive(data: ReceiveSubmit) {
    if (!receiving) return;
    setReceiveError(null);
    try {
      await receivePo.mutateAsync({ id: receiving.id, tenantId, data });
      setSuccess(`Prijem za narudžbenicu #${receiving.orderNumber} je evidentiran.`);
      setError(null);
      setReceiving(null);
    } catch (err) {
      setReceiveError(procurementErrorMessage(err, 'Prijem nije uspeo.'));
    }
  }

  async function runAction(kind: 'submit' | 'cancel', order: { id: string; orderNumber: number }) {
    setError(null);
    setSuccess(null);
    try {
      await (kind === 'submit' ? submitPo : cancelPo).mutateAsync({ id: order.id, tenantId });
      setSuccess(
        `Narudžbenica #${order.orderNumber} je ${kind === 'submit' ? 'poslata' : 'otkazana'}.`
      );
    } catch (err) {
      setError(
        procurementErrorMessage(
          err,
          kind === 'submit' ? 'Slanje nije uspelo.' : 'Otkazivanje nije uspelo.'
        )
      );
    }
  }

  return (
    <div>
      <PageHeader title="Nabava" />

      <div role="group" aria-label="Odeljci nabave" className="mb-6 flex flex-wrap gap-2">
        {(
          [
            ['orders', 'Narudžbenice'],
            ['receipts', 'Prijemnice'],
            ['counts', 'Popisi'],
            ['reorder', 'Ponovna nabava'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className={`min-h-11 rounded-lg px-3 py-2 text-sm ${tab === key ? 'bg-primary-500 text-on-primary press' : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'}`}
          >
            {label}
          </button>
        ))}
      </div>

      <WriteLockNotice />
      {error && (
        <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="mb-4 text-sm text-green-700 dark:text-green-400">
          {success}
        </p>
      )}

      {tab === 'orders' && (
        <div className="space-y-6">
          {canCreatePo && (
            <WriteLock>
              <form onSubmit={onCreateOrder} className="space-y-3 admin-card p-6">
                <h2 className="font-semibold text-gray-900 dark:text-white">Nova narudžbenica</h2>
                <div className="grid gap-3 md:grid-cols-3 md:items-end md:[&>select]:mb-5">
                  <select
                    name="supplierId"
                    aria-label="Dobavljač"
                    className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                  >
                    <option value="">Dobavljač</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                  <select
                    name="warehouseId"
                    aria-label="Skladište"
                    className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                  >
                    <option value="">Skladište</option>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                  <div className="flex flex-col">
                    <label
                      htmlFor="po-expected-delivery"
                      className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                    >
                      Očekivana isporuka
                    </label>
                    <DateField
                      key={orderFormVersion}
                      id="po-expected-delivery"
                      name="expectedDeliveryDate"
                      optional
                    />
                  </div>
                </div>
                {lines.map((line, index) => (
                  <div key={index} className="grid gap-3 md:grid-cols-3">
                    <select
                      value={line.inventoryProductId}
                      aria-label={`Artikal, stavka ${index + 1}`}
                      onChange={(e) => {
                        const next = [...lines];
                        next[index] = { ...next[index], inventoryProductId: e.target.value };
                        setLines(next);
                      }}
                      className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                    >
                      <option value="">Artikal</option>
                      {productOptions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={line.quantity}
                      onChange={(e) => {
                        const next = [...lines];
                        next[index] = { ...next[index], quantity: Number(e.target.value) };
                        setLines(next);
                      }}
                      className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                      placeholder="Količina"
                      aria-label={`Količina, stavka ${index + 1}`}
                    />
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={line.unitCostMinor}
                      onChange={(e) => {
                        const next = [...lines];
                        next[index] = { ...next[index], unitCostMinor: Number(e.target.value) };
                        setLines(next);
                      }}
                      className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                      placeholder="Cena (minor)"
                      aria-label={`Cena po jedinici (minor), stavka ${index + 1}`}
                    />
                  </div>
                ))}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setLines([
                        ...lines,
                        { inventoryProductId: '', quantity: 1, unitCostMinor: 0 },
                      ])
                    }
                    className="min-h-11 rounded border px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:focus-visible:ring-primary-500"
                  >
                    Dodaj stavku
                  </button>
                  <button type="submit" className="btn-primary">
                    Kreiraj nacrt
                  </button>
                </div>
                <input
                  name="note"
                  aria-label="Napomena"
                  placeholder="Napomena"
                  className="w-full rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                />
              </form>
            </WriteLock>
          )}

          <div className="admin-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Narudžbenice</h2>
              <select
                value={status}
                aria-label="Filter po statusu"
                onChange={(e) => setStatus(e.target.value)}
                className="min-h-11 rounded border px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-900"
              >
                <option value="">Svi statusi</option>
                {Object.entries(PO_STATUS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {ordersQuery.isLoading ? (
              <p role="status" className="py-6 text-center text-gray-500 dark:text-gray-400">
                Učitavanje…
              </p>
            ) : ordersQuery.isError ? (
              <QueryErrorNotice error={ordersQuery.error}>
                <p role="alert" className="py-6 text-center text-red-600 dark:text-red-400">
                  Nije moguće učitati narudžbenice.
                </p>
              </QueryErrorNotice>
            ) : orders.length === 0 ? (
              <p role="status" className="py-6 text-center text-gray-500 dark:text-gray-400">
                Nema narudžbenica.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <caption className="sr-only">Narudžbenice</caption>
                  <thead>
                    <tr className="border-b text-gray-500 dark:text-gray-400">
                      <th scope="col" className="py-2">
                        Broj
                      </th>
                      <th scope="col">Dobavljač</th>
                      <th scope="col">Status</th>
                      <th scope="col">Iznos</th>
                      <th scope="col">
                        <span className="sr-only">Akcije</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((order) => (
                      <tr key={order.id} className="border-b border-gray-100 dark:border-gray-700">
                        <td className="py-2">#{order.orderNumber}</td>
                        <td>{order.supplier?.name ?? '—'}</td>
                        <td>{PO_STATUS[order.status] ?? order.status}</td>
                        <td>{formatMinorAmount(order.totalMinor)}</td>
                        <td className="space-x-2 text-right">
                          <WriteLock>
                            {canSubmitPo && order.status === 'draft' && (
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
                                aria-label={`Pošalji narudžbenicu #${order.orderNumber}`}
                                onClick={() => runAction('submit', order)}
                              >
                                Pošalji
                              </button>
                            )}
                            {canReceivePo && RECEIVABLE_STATUSES.includes(order.status) && (
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-primary-600"
                                aria-label={`Primi robu za narudžbenicu #${order.orderNumber}`}
                                onClick={() => {
                                  setReceiveError(null);
                                  setSuccess(null);
                                  setReceiving(order);
                                }}
                              >
                                Primi
                              </button>
                            )}
                            {canCancelPo && !['received', 'cancelled'].includes(order.status) && (
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 text-red-600 dark:text-red-400"
                                aria-label={`Otkaži narudžbenicu #${order.orderNumber}`}
                                onClick={() => runAction('cancel', order)}
                              >
                                Otkaži
                              </button>
                            )}
                          </WriteLock>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {receiving && (
        <ReceivePurchaseOrderDialog
          order={receiving}
          warehouses={warehouses}
          pending={receivePo.isPending}
          error={receiveError}
          onClose={() => setReceiving(null)}
          onSubmit={onReceive}
        />
      )}

      {tab === 'receipts' && (
        <div className="admin-card p-6">
          {receiptsQuery.isLoading ? (
            <p role="status" className="text-center text-gray-500 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : receiptsQuery.isError ? (
            <QueryErrorNotice error={receiptsQuery.error}>
              <p role="alert" className="text-center text-red-600 dark:text-red-400">
                Nije moguće učitati prijemnice.
              </p>
            </QueryErrorNotice>
          ) : (receiptsQuery.data ?? []).length === 0 ? (
            <p role="status" className="text-center text-gray-500 dark:text-gray-400">
              Nema prijemnica.
            </p>
          ) : (
            <ul className="space-y-2">
              {(receiptsQuery.data ?? []).map((receipt) => (
                <li
                  key={receipt.id}
                  className="flex justify-between rounded border px-3 py-2 dark:border-gray-700"
                >
                  <span>
                    #{receipt.receiptNumber} · {RECEIPT_STATUS[receipt.status] ?? receipt.status}
                  </span>
                  <span>{formatMinorAmount(receipt.totalMinor)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'counts' && (
        <StockCountsTab tenantId={tenantId} warehouses={warehouses} canEdit={canCreateCount} />
      )}

      {tab === 'reorder' &&
        (reorderQuery.isLoading ? (
          <div className="admin-card p-6">
            <p role="status" className="text-center text-gray-500 dark:text-gray-400">
              Učitavanje…
            </p>
          </div>
        ) : reorderQuery.isError ? (
          <div className="admin-card p-6">
            <QueryErrorNotice error={reorderQuery.error}>
              <p role="alert" className="text-center text-red-700 dark:text-red-400">
                Nije moguće učitati predloge za naručivanje.
              </p>
            </QueryErrorNotice>
          </div>
        ) : (
          <ReorderSuggestions
            tenantId={tenantId}
            items={(reorderQuery.data ?? []).filter((item) => item.needsReorder)}
            suppliers={suppliers}
            warehouses={warehouses}
            canCreate={canCreatePo}
          />
        ))}
    </div>
  );
}
