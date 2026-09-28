import { UnrecoverableError } from 'bullmq';

export interface DailySummaryResult {
  raised: number;
  skipped: number;
}

export async function runDailySummary(
  cfg: { apiUrl: string; token: string },
  fetchImpl: typeof fetch = fetch
): Promise<DailySummaryResult> {
  if (!cfg.apiUrl || !cfg.token) {
    // Unrecoverable: retrying cannot fix missing configuration.
    throw new UnrecoverableError(
      `daily summary not configured: ${!cfg.apiUrl ? 'CLOUD_API_INTERNAL_URL' : 'INTERNAL_JOB_TOKEN'} is empty`
    );
  }
  const res = await fetchImpl(
    `${cfg.apiUrl.replace(/\/$/, '')}/api/v1/internal/jobs/daily-summary`,
    {
      method: 'POST',
      headers: { 'x-internal-job-token': cfg.token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(60_000),
    }
  );
  if (!res.ok) {
    throw new Error(`daily summary trigger failed: HTTP ${res.status}`);
  }
  return (await res.json()) as DailySummaryResult;
}
