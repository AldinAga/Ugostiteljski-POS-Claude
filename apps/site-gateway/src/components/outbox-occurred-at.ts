/**
 * `occurredAt` for events that carry a business time (kds.item.bumped.offline and
 * order.status_changed.offline): ISO 8601 UTC. The cloud ignores an event stamped more than
 * 5 minutes in the future and audits clock_skew above 60 s, so when the gateway's own clock
 * runs more than 5 minutes ahead of the trusted clock (TrustedClock.getTrustedNow) the trusted
 * time is sent instead. A clock that is behind is left alone: the cloud only rejects the future.
 *
 * Call it where the event payload is built, e.g.
 * `occurredAtFor(new Date(), trustedClock.getTrustedNow())`.
 *
 * NO CALLER IN THIS PR: occurredAtFor and MAX_CLOCK_AHEAD_MS are exported for the KDS board
 * branch (feat/gateway-local-kds-board), which builds the bump payloads. They are tested here
 * (outbox-occurred-at.test.ts) so the rule is pinned before the first caller lands.
 */
export const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;

export function occurredAtFor(localNow: Date, trustedNow: Date): string {
  const ahead = localNow.getTime() - trustedNow.getTime();
  return (ahead > MAX_CLOCK_AHEAD_MS ? trustedNow : localNow).toISOString();
}
