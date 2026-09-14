'use client';

import { FormEvent, useMemo, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useCancelPurchaseOrder,
  useCreatePurchaseOrder,
  useCreateStockCount,
  useInventoryProducts,
  usePurchaseOrders,
  useReceivePurchaseOrder,
  useReorderReport,
  useStockCounts,
  useStockReceipts,
  useSubmitPurchaseOrder,
  useSuppliers,
  useWarehouses,
} from '@/hooks';
import type { CreatePurchaseOrderLineDto } from '@/types';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';

const PO_STATUS: Record<string, string> = {
  draft: 'Nacrt',
  submitted: 'Poslano',
  confirmed: 'Potvrđeno',
  partially_received: 'Djelomično primljeno',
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
  const countsQuery = useStockCounts(tenantId, undefined, { enabled: enabled && tab === 'counts' });
  const reorderQuery = useReorderReport(tenantId, undefined, {
    enabled: enabled && tab === 'reorder',
  });

  const createPo = useCreatePurchaseOrder();
  const submitPo = useSubmitPurchaseOrder();
  const receivePo = useReceivePurchaseOrder();
  const cancelPo = useCancelPurchaseOrder();
  const createCount = useCreateStockCount();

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
    setError(null);
    const form = new FormData(event.currentTarget);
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
      event.currentTarget.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kreiranje naloga nije uspjelo.');
    }
  }

  async function receiveOrder(orderId: string, warehouseId?: string | null) {
    const order = orders.find((o) => o.id === orderId);
    if (!order?.lines?.length || !warehouseId) {
      setError('Nalog nema stavke ili skladište.');
      return;
    }
    const receivedByLine = Object.fromEntries(
      order.lines.map((line) => [
        line.id,
        Number(line.quantity) - Number(line.receivedQuantity || 0),
      ])
    );
    try {
      await receivePo.mutateAsync({ id: orderId, tenantId, data: { warehouseId, receivedByLine } });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Prijem nije uspio.');
    }
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold text-gray-900 dark:text-white">Nabava</h1>

      <div className="mb-6 flex flex-wrap gap-2">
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
            className={`rounded-lg px-3 py-2 text-sm ${tab === key ? 'bg-primary-600 text-white press' : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'}`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

      {tab === 'orders' && (
        <div className="space-y-6">
          {canCreatePo && (
            <form
              onSubmit={onCreateOrder}
              className="space-y-3 rounded-lg bg-white p-6 shadow dark:bg-gray-800"
            >
              <h2 className="font-semibold text-gray-900 dark:text-white">Nova narudžbenica</h2>
              <div className="grid gap-3 md:grid-cols-3">
                <select
                  name="supplierId"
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
                  className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                >
                  <option value="">Skladište</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
                <input
                  name="expectedDeliveryDate"
                  type="date"
                  className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                />
              </div>
              {lines.map((line, index) => (
                <div key={index} className="grid gap-3 md:grid-cols-3">
                  <select
                    value={line.inventoryProductId}
                    onChange={(e) => {
                      const next = [...lines];
                      next[index] = { ...next[index], inventoryProductId: e.target.value };
                      setLines(next);
                    }}
                    className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                  >
                    <option value="">Artikl</option>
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
                    placeholder="Cijena (minor)"
                  />
                </div>
              ))}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setLines([...lines, { inventoryProductId: '', quantity: 1, unitCostMinor: 0 }])
                  }
                  className="rounded border px-3 py-2 text-sm"
                >
                  Dodaj stavku
                </button>
                <button
                  type="submit"
                  className="rounded bg-primary-600 px-4 py-2 text-sm text-white"
                >
                  Kreiraj nacrt
                </button>
              </div>
              <input
                name="note"
                placeholder="Napomena"
                className="w-full rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              />
            </form>
          )}

          <div className="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Narudžbenice</h2>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="rounded border px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-900"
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
              <p className="py-6 text-center text-gray-500">Učitavanje…</p>
            ) : orders.length === 0 ? (
              <p className="py-6 text-center text-gray-500">Nema narudžbenica.</p>
            ) : (
              <table className="min-w-full text-left text-sm">
                <thead>
                  <tr className="border-b text-gray-500">
                    <th className="py-2">Broj</th>
                    <th>Dobavljač</th>
                    <th>Status</th>
                    <th>Iznos</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => (
                    <tr key={order.id} className="border-b border-gray-100 dark:border-gray-700">
                      <td className="py-2">#{order.orderNumber}</td>
                      <td>{order.supplier?.name ?? '—'}</td>
                      <td>{PO_STATUS[order.status] ?? order.status}</td>
                      <td>{(order.totalMinor / 100).toFixed(2)}</td>
                      <td className="space-x-2 text-right">
                        {canSubmitPo && order.status === 'draft' && (
                          <button
                            type="button"
                            className="text-primary-600"
                            onClick={() => submitPo.mutate({ id: order.id, tenantId })}
                          >
                            Pošalji
                          </button>
                        )}
                        {canReceivePo &&
                          ['submitted', 'confirmed', 'partially_received'].includes(
                            order.status
                          ) && (
                            <button
                              type="button"
                              className="text-primary-600"
                              onClick={() => receiveOrder(order.id, order.warehouseId)}
                            >
                              Primi
                            </button>
                          )}
                        {canCancelPo && !['received', 'cancelled'].includes(order.status) && (
                          <button
                            type="button"
                            className="text-red-600"
                            onClick={() => cancelPo.mutate({ id: order.id, tenantId })}
                          >
                            Otkaži
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === 'receipts' && (
        <div className="rounded-lg bg-white p-6 shadow dark:bg-gray-800">
          {receiptsQuery.isLoading ? (
            <p className="text-center text-gray-500">Učitavanje…</p>
          ) : (receiptsQuery.data ?? []).length === 0 ? (
            <p className="text-center text-gray-500">Nema prijemnica.</p>
          ) : (
            <ul className="space-y-2">
              {(receiptsQuery.data ?? []).map((receipt) => (
                <li
                  key={receipt.id}
                  className="flex justify-between rounded border px-3 py-2 dark:border-gray-700"
                >
                  <span>
                    #{receipt.receiptNumber} · {receipt.status}
                  </span>
                  <span>{(receipt.totalMinor / 100).toFixed(2)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'counts' && (
        <div className="space-y-4 rounded-lg bg-white p-6 shadow dark:bg-gray-800">
          {canCreateCount && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={async (event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const warehouseId = String(form.get('warehouseId') ?? '');
                if (!warehouseId) return;
                await createCount.mutateAsync({ tenantId, warehouseId });
              }}
            >
              <select
                name="warehouseId"
                className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              >
                <option value="">Skladište za popis</option>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
              <button type="submit" className="rounded bg-primary-600 px-4 py-2 text-sm text-white">
                Novi popis
              </button>
            </form>
          )}
          {(countsQuery.data ?? []).length === 0 ? (
            <p className="text-center text-gray-500">Nema popisa zaliha.</p>
          ) : (
            <ul className="space-y-2">
              {(countsQuery.data ?? []).map((count) => (
                <li key={count.id} className="rounded border px-3 py-2 dark:border-gray-700">
                  {count.id.slice(0, 8)} · {count.status}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'reorder' && (
        <div className="rounded-lg bg-white p-6 shadow dark:bg-gray-800">
          {reorderQuery.isLoading ? (
            <p className="text-center text-gray-500">Učitavanje…</p>
          ) : (reorderQuery.data ?? []).filter((item) => item.needsReorder).length === 0 ? (
            <p className="text-center text-gray-500">Nema artikala ispod minimalne zalihe.</p>
          ) : (
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="border-b text-gray-500">
                  <th className="py-2">Artikl</th>
                  <th>Na stanju</th>
                  <th>Min.</th>
                  <th>Predloženo</th>
                </tr>
              </thead>
              <tbody>
                {(reorderQuery.data ?? [])
                  .filter((item) => item.needsReorder)
                  .map((item) => (
                    <tr
                      key={`${item.inventoryProductId}-${item.warehouseId}`}
                      className="border-b border-gray-100"
                    >
                      <td className="py-2">{item.name}</td>
                      <td>{item.onHand}</td>
                      <td>{item.reorderLevel}</td>
                      <td>{item.reorderQuantity ?? '—'}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
