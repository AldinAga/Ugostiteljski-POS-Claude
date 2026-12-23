import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { isLicenceError, licenceErrorText } from '@/lib/licenceError';
import {
  mergeItemBalances,
  receiptErrorMessage,
  isRetryable,
  type ItemBalanceDto,
  type OrderDetailDto,
  type ReceiptLine,
} from '@/lib/itemBalances';

export type ReceiptDetailState =
  | { status: 'loading' }
  | { status: 'error'; message: string; retryable: boolean }
  | { status: 'ready'; lines: ReceiptLine[] };

/**
 * GET /orders/:id + GET /orders/:id/item-balances (both orders.read), joined on orderItemId === item.id.
 * `orderId: null` or `enabled: false` makes no request at all.
 */
export function useReceiptDetail(
  orderId: string | null,
  enabled: boolean
): ReceiptDetailState & { retry: () => void } {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const on = Boolean(enabled && orderId && tenantId);
  const order = useQuery({
    queryKey: ['orders', tenantId, orderId],
    queryFn: () => apiClient.get<OrderDetailDto>(`/orders/${orderId}`),
    enabled: on,
    retry: false,
  });
  const balances = useQuery({
    queryKey: ['orders', tenantId, orderId, 'item-balances'],
    queryFn: () => apiClient.get<ItemBalanceDto[]>(`/orders/${orderId}/item-balances`),
    enabled: on,
    retry: false,
  });
  const retry = () => {
    void order.refetch();
    void balances.refetch();
  };
  const failed = order.isError ? order.error : balances.isError ? balances.error : null;
  if (failed) {
    const status = (failed as { status?: number }).status;
    return {
      status: 'error',
      message: licenceErrorText(failed, receiptErrorMessage(status)),
      retryable: isRetryable(status) && !isLicenceError(failed),
      retry,
    };
  }
  if (order.data && balances.data) {
    return { status: 'ready', lines: mergeItemBalances(order.data, balances.data), retry };
  }
  return { status: 'loading', retry };
}
