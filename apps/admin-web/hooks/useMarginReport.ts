import type { CogsGroupBy, CogsReportState } from '@/types/cogs';

export interface CogsReportParams {
  locationId: string;
  from: string;
  to: string;
  groupBy: CogsGroupBy;
}

/**
 * Data source for the "Marža" report. The backend endpoint does not exist yet,
 * so this honestly reports "unavailable" instead of inventing numbers. Replace
 * the body with a real query once the endpoint is confirmed.
 */
export function useCogsReport(_params: CogsReportParams): CogsReportState {
  return { status: 'unavailable' };
}
