/**
 * Snapshot keys are scoped to the signed-in tenant + user, so a cached payload
 * can never be served to another account even if a sign-out wipe was cut short
 * (the cache is durable and read synchronously during render).
 *
 * Returns null when nobody is signed in: no key means no cache read and no
 * cache write.
 */
export function snapshotKey(
  user: { tenantId: string; id: string } | null | undefined,
  key: string
): string | null {
  if (!user || !user.tenantId || !user.id) return null;
  return `${user.tenantId}:${user.id}:${key}`;
}
