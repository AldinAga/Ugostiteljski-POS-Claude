/**
 * Generates a fresh idempotency key for a single distinct user action
 * (e.g. one order-create tap, one send-to-kitchen tap, one payment-capture
 * tap). Must NOT be reused across different actions — apps/cloud-api's
 * IdempotencyInterceptor treats a repeated key as "same request, replay the
 * cached response," so reusing a key across genuinely different actions
 * would silently drop the second action.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID (older WebViews).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
