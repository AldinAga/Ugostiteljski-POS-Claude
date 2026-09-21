'use client';

import {
  useCancelSubscription,
  useChangeSubscriptionPlan,
  usePlans,
  useReactivateSubscription,
  useRenewSubscription,
  useSubscriptions,
  useSuspendSubscription,
} from '@/hooks/useApi';
import { useState } from 'react';
import { Pagination } from '@/components/Pagination';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { LIST_PAGE_SIZE } from '@/lib/pagination';
import { formatDateTime } from '@/lib/format';
import { subscriptionStatusClass } from '@/lib/status-styles';
import { cn } from '@/lib/utils';
import type { Subscription } from '@/types';
import { CalendarClock, PauseCircle, PlayCircle, RefreshCcw, X } from 'lucide-react';

function StatusBadge({ status, classes }: { status: string; classes?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium',
        classes
      )}
    >
      {status}
    </span>
  );
}

type DialogState =
  | { type: 'plan'; subscription: Subscription }
  | { type: 'renew'; subscription: Subscription }
  | null;

/** "Promeni plan" / "Produži" — the two row actions that need extra input before confirming. */
function SubscriptionActionDialog({
  dialog,
  onClose,
}: {
  dialog: DialogState;
  onClose: () => void;
}) {
  const { data: plans } = usePlans();
  const changePlan = useChangeSubscriptionPlan();
  const renew = useRenewSubscription();

  const [planId, setPlanId] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');

  if (!dialog) return null;

  const busy = changePlan.isPending || renew.isPending;
  const errorMessage =
    (changePlan.error as Error | undefined)?.message ?? (renew.error as Error | undefined)?.message;

  async function handleConfirm() {
    if (dialog?.type === 'plan') {
      if (!planId) return;
      await changePlan.mutateAsync({ id: dialog.subscription.id, planId });
      onClose();
    } else if (dialog?.type === 'renew') {
      if (!periodEnd) return;
      await renew.mutateAsync({
        id: dialog.subscription.id,
        periodEnd: new Date(periodEnd).toISOString(),
      });
      onClose();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="admin-card w-full max-w-sm rounded-2xl border border-white/60 bg-white p-6 shadow-2xl dark:border-white/10 dark:bg-gray-900">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {dialog.type === 'plan' ? 'Promeni plan' : 'Produži pretplatu'}
          </h2>
          <button
            onClick={onClose}
            className="rounded-full p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800"
            aria-label="Zatvori"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
          {dialog.subscription.tenantName}
        </p>

        {dialog.type === 'plan' ? (
          <select
            value={planId}
            onChange={(e) => setPlanId(e.target.value)}
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 dark:border-gray-600 dark:bg-gray-800"
          >
            <option value="">Izaberi plan...</option>
            {plans?.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="date"
            value={periodEnd}
            onChange={(e) => setPeriodEnd(e.target.value)}
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 dark:border-gray-600 dark:bg-gray-800"
          />
        )}

        {errorMessage && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{errorMessage}</p>}

        <div className="mt-6 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            Otkaži
          </button>
          <button
            onClick={handleConfirm}
            disabled={busy || (dialog.type === 'plan' ? !planId : !periodEnd)}
            className="btn-primary press rounded-lg px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? 'Sačuvavam...' : 'Potvrdi'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function SubscriptionsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<DialogState>(null);
  const { data, isLoading, isError, error, isFetching, refetch } = useSubscriptions({
    page,
    pageSize: LIST_PAGE_SIZE,
  });

  const suspend = useSuspendSubscription();
  const reactivate = useReactivateSubscription();
  const cancel = useCancelSubscription();

  const filtered =
    data?.data?.filter(
      (s) =>
        s.tenantName?.toLowerCase().includes(search.toLowerCase()) ||
        s.planName?.toLowerCase().includes(search.toLowerCase())
    ) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold admin-heading">Pretplate</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Upravljanje statusom pretplata i periodima naplate
          </p>
        </div>
        <input
          type="search"
          placeholder="Pretraži pretplate..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-64 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
        />
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="subscriptions-error" />
      ) : (
        <div className="admin-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                  <th className="p-4 font-medium">Tenant</th>
                  <th className="p-4 font-medium">Plan</th>
                  <th className="p-4 font-medium">Status</th>
                  <th className="p-4 font-medium">Trenutni period</th>
                  <th className="p-4 font-medium">Valid until</th>
                  <th className="p-4 font-medium">Auto-renew</th>
                  <th className="p-4 font-medium">Napomena</th>
                  <th className="p-4 font-medium">Akcije</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {filtered.map((s) => (
                  <tr key={s.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="p-4 font-medium text-gray-900 dark:text-white">
                      {s.tenantName}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">{s.planName}</td>
                    <td className="p-4">
                      <StatusBadge status={s.status} classes={subscriptionStatusClass(s.status)} />
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(s.currentPeriodStart)} – {formatDateTime(s.currentPeriodEnd)}
                    </td>
                    <td className="p-4 text-sm text-gray-600 dark:text-gray-300">
                      {formatDateTime(s.validUntil)}
                    </td>
                    <td className="p-4">
                      <span
                        className={cn(
                          'px-2 py-1 text-xs rounded-full',
                          s.cancelAtPeriodEnd
                            ? 'bg-red-100 text-red-800'
                            : 'bg-green-100 text-green-800'
                        )}
                      >
                        {s.cancelAtPeriodEnd ? 'Otkazano na kraju' : 'Auto-obnova'}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-500 dark:text-gray-400">
                      {s.notes ?? '—'}
                    </td>
                    <td className="p-4">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => setDialog({ type: 'plan', subscription: s })}
                          title="Promeni plan"
                          className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-primary-50 hover:text-primary-600 dark:text-gray-400 dark:hover:bg-primary-900/30 dark:hover:text-primary-400"
                        >
                          <RefreshCcw className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => setDialog({ type: 'renew', subscription: s })}
                          title="Produži"
                          className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-primary-50 hover:text-primary-600 dark:text-gray-400 dark:hover:bg-primary-900/30 dark:hover:text-primary-400"
                        >
                          <CalendarClock className="h-4 w-4" />
                        </button>
                        {s.status === 'SUSPENDED' ? (
                          <button
                            onClick={() => reactivate.mutate(s.id)}
                            disabled={reactivate.isPending}
                            title="Aktiviraj"
                            className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-green-50 hover:text-green-600 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-green-900/30 dark:hover:text-green-400"
                          >
                            <PlayCircle className="h-4 w-4" />
                          </button>
                        ) : (
                          <button
                            onClick={() => suspend.mutate(s.id)}
                            disabled={suspend.isPending}
                            title="Suspenduj"
                            className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-orange-50 hover:text-orange-600 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-orange-900/30 dark:hover:text-orange-400"
                          >
                            <PauseCircle className="h-4 w-4" />
                          </button>
                        )}
                        {!s.cancelAtPeriodEnd && (
                          <button
                            onClick={() => {
                              if (confirm(`Otkazati pretplatu za ${s.tenantName} na kraju perioda?`)) {
                                cancel.mutate(s.id);
                              }
                            }}
                            disabled={cancel.isPending}
                            title="Otkaži na kraju perioda"
                            className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-red-900/30 dark:hover:text-red-400"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td
                      colSpan={8}
                      className="px-4 py-12 text-center text-gray-500 dark:text-gray-400"
                    >
                      Nema pronađenih pretplata
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {data && (
            <Pagination
              label="Pretplate"
              page={data.page}
              totalPages={data.totalPages}
              total={data.total}
              isFetching={isFetching}
              onPageChange={setPage}
            />
          )}
        </div>
      )}

      <SubscriptionActionDialog dialog={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
