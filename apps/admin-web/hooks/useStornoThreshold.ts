import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { thresholdStatus } from '@/lib/stornoThreshold';
import type { StornoThreshold, UpdateStornoThresholdBody } from '@/types/storno';

const PATH = '/fiscal/storno-approval-threshold';
const POLL_MS = 15_000;

export const stornoThresholdKey = (locationId: string) => ['storno-threshold', locationId] as const;

/** GET — polls every 15 s while the till has not yet pulled the requested value. */
export function useStornoThreshold(locationId: string) {
  return useQuery({
    queryKey: stornoThresholdKey(locationId),
    queryFn: () =>
      apiClient.get<StornoThreshold>(`${PATH}?locationId=${encodeURIComponent(locationId)}`),
    enabled: Boolean(locationId),
    refetchInterval: (query) =>
      query.state.data && thresholdStatus(query.state.data) === 'pending' ? POLL_MS : false,
  });
}

/** PUT — the response replaces the cached row so the status flips to "pending" at once. */
export function useSaveStornoThreshold() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateStornoThresholdBody) => apiClient.put<StornoThreshold>(PATH, body),
    onSuccess: (data) => qc.setQueryData(stornoThresholdKey(data.locationId), data),
  });
}
