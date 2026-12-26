export type ParentLinkTask = 'feed' | 'sweep';

export interface ParentLinkResult {
  /** false = nothing was synced because a link in the chain is not configured. */
  configured: boolean;
  [key: string]: unknown;
}

const ROUTES: Record<ParentLinkTask, string> = {
  feed: 'parent-feed',
  sweep: 'parent-licence-sweep',
};

/**
 * Triggers cloud-api's parent-link work. cloud-api owns the parent client, the database and the
 * rules; this process only supplies the schedule (same split as the owner daily summary).
 *
 * Unconfigured is reported as `configured:false`, not as a failure: in a dev stack without a
 * parent this fires every minute and must not fill the dead-letter queue, but it must also never
 * look like a completed sync -- the result says plainly that nothing happened.
 * A parent outage, on the other hand, throws (cloud-api answers 503) so BullMQ retries and the
 * failure is visible.
 */
export async function runParentLinkTask(
  cfg: { apiUrl: string; token: string },
  task: ParentLinkTask,
  fetchImpl: typeof fetch = fetch
): Promise<ParentLinkResult> {
  if (!cfg.apiUrl || !cfg.token) {
    return {
      configured: false,
      reason: 'CLOUD_API_INTERNAL_URL ili INTERNAL_JOB_TOKEN nije podešen',
    };
  }
  const res = await fetchImpl(
    `${cfg.apiUrl.replace(/\/$/, '')}/api/v1/internal/jobs/${ROUTES[task]}`,
    {
      method: 'POST',
      headers: { 'x-internal-job-token': cfg.token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(120_000),
    }
  );
  if (!res.ok) {
    throw new Error(`parent link ${task} failed: HTTP ${res.status}`);
  }
  const result = (await res.json()) as ParentLinkResult;
  // A sweep that answered 200 but could not check some restaurants must stay visible in the
  // queue, not look like a finished run.
  if (typeof result.failed === 'number' && result.failed > 0) {
    const status = typeof result.lastStatus === 'number' ? `, HTTP ${result.lastStatus}` : '';
    throw new Error(`parent link ${task} completed with ${result.failed} failed${status}`);
  }
  return result;
}
