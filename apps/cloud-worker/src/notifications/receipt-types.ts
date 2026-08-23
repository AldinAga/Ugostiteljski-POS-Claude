/**
 * Push RECEIPT contract — the second half of the Expo delivery handshake.
 *
 * Why this is separate from PushProvider/PushOutcome in ./types.ts:
 * `send()` returns TICKETS. An Expo ticket with status 'ok' only means Expo
 * accepted the message for delivery, which is exactly what
 * notification_delivery_status calls 'sent'. Whether the device actually got
 * it is reported later, by a different endpoint
 * (POST https://exp.host/--/api/v2/push/getReceipts), keyed by ticket id.
 * Expo keeps receipts for ~24h and recommends waiting ~15 minutes before the
 * first poll, so this is inherently a delayed, re-pollable pass rather than
 * part of the send call.
 *
 * Not every provider issues receipts (the no-op one certainly does not), so
 * receipt support is a SEPARATE, optional interface rather than extra methods
 * on PushProvider — a provider that cannot report delivery must not be forced
 * to pretend it can.
 */

/**
 * One (ticket id, device token) pair produced by a single send.
 *
 * The token is carried alongside the ticket because a receipt reporting
 * `DeviceNotRegistered` identifies only the TICKET; revoking the right row in
 * push_tokens needs the token that ticket was sent to. Persisted verbatim in
 * notification_deliveries.provider_tickets.
 */
export interface DeliveryTicket {
  ticketId: string;
  token: string;
}

/**
 * Outcome of one receipt lookup for one ticket.
 *
 * There is deliberately no 'pending' member: "the receipt is not available
 * yet" is expressed by the ticket id being ABSENT from
 * PushReceiptLookup.receipts, so a provider can never accidentally encode
 * "not ready" as a terminal state.
 */
export interface PushReceipt {
  status: 'ok' | 'error';
  /** Human-readable reason; present for status 'error'. */
  error?: string;
  /** Expo `details.error` code, e.g. 'DeviceNotRegistered'. */
  errorCode?: string;
}

export interface PushReceiptLookup {
  /**
   * Resolved receipts keyed by ticket id. A ticket id that was requested but
   * is NOT a key here has no receipt yet and MUST be re-checked later — it is
   * not a failure.
   */
  receipts: Record<string, PushReceipt>;
  /**
   * Set when the lookup itself failed in a way another poll could fix
   * (network, 5xx, rate limit). Callers must retry, not conclude anything
   * about the deliveries.
   */
  transientError?: string;
  /**
   * Set when the lookup itself failed in a way polling cannot fix (bad
   * credentials, malformed request). Callers must stop polling; they still
   * must NOT invent a delivery outcome.
   */
  permanentError?: string;
}

export interface PushReceiptProvider {
  /** Stable identifier used in logs. */
  readonly name: string;
  /** False when the provider has no usable endpoint / fetch implementation. */
  isConfigured(): boolean;
  /** Look up receipts for the given ticket ids. Never throws for a lookup failure. */
  getReceipts(ticketIds: string[]): Promise<PushReceiptLookup>;
}

/** Expo `details.error` codes meaning "this device token is dead". */
export const RECEIPT_INVALID_TOKEN_ERRORS = new Set(['DeviceNotRegistered']);

export function isPushReceiptProvider(value: unknown): value is PushReceiptProvider {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PushReceiptProvider).getReceipts === 'function'
  );
}

/**
 * Narrow an untyped notification_deliveries.provider_tickets jsonb value back
 * to DeliveryTicket[]. Anything malformed is dropped rather than trusted —
 * the column is jsonb, so the database cannot enforce this shape.
 */
export function parseDeliveryTickets(value: unknown): DeliveryTicket[] {
  if (!Array.isArray(value)) return [];
  const tickets: DeliveryTicket[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { ticketId, token } = entry as Record<string, unknown>;
    if (typeof ticketId !== 'string' || ticketId.length === 0) continue;
    if (typeof token !== 'string' || token.length === 0) continue;
    tickets.push({ ticketId, token });
  }
  return tickets;
}
