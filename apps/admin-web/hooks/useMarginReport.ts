import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { licenceErrorText } from '@/lib/licenceError';
import { cogsErrorMessage, parseCogsReport } from '@/lib/cogs';
import type { CogsGroupBy, CogsReportDto, CogsReportState } from '@/types/cogs';

export interface CogsReportParams {
  locationId: string;
  from: string;
  to: string;
  groupBy: CogsGroupBy;
}

/**
 * GET /analytics/cogs-margin (analytics.reports.view; the reports page is already behind that
 * permission). locationId is required by the server; a range with more than one currency is a 400.
 */
export function useCogsReport(params: CogsReportParams): CogsReportState {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const ready = Boolean(tenantId && params.locationId && params.from && params.to);
  const query = useQuery({
    queryKey: ['analytics', 'cogs-margin', tenantId, JSON.stringify(params)],
    queryFn: async () =>
      parseCogsReport(
        await apiClient.get<CogsReportDto>(
          `/analytics/cogs-margin?${new URLSearchParams({ ...params }).toString()}`
        )
      ),
    enabled: ready,
    retry: false,
  });
  if (query.isError) {
    return {
      status: 'error',
      message: licenceErrorText(
        query.error,
        cogsErrorMessage((query.error as { status?: number }).status)
      ),
    };
  }
  if (query.data) return { status: 'ready', report: query.data };
  return { status: 'loading' };
}
