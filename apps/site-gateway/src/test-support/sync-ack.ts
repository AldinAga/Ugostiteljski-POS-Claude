/**
 * What cloud-api's POST /sync/events answers for a delivered non-KDS event
 * (SyncController @HttpCode(200) + SyncService.ingestEvent -> {status, eventId}); verified
 * against sync-device-auth.e2e-spec.ts. The worker accepts nothing else as "delivered".
 */
export function syncAck(
  init: { body?: unknown } | undefined,
  status: 'accepted' | 'duplicate' | 'rejected' = 'accepted'
): Response {
  const eventId = JSON.parse(String(init?.body)).eventId as string;
  return new Response(JSON.stringify({ status, eventId }), { status: 200 });
}

/** A fetch implementation that acks every posted event, for `mockImplementation`. */
export const ackAnswer = async (_url: string, init: { body?: unknown }): Promise<Response> =>
  syncAck(init);
