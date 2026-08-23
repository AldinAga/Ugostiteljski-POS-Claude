import type { PushMessage, PushOutcome, PushProvider } from './types.js';

/**
 * Real Expo Push API provider.
 *
 * WHY EXPO AND NOT RAW FCM/APNs:
 * apps/owner-mobile/src/hooks/usePushNotifications.ts registers tokens with
 * `Notifications.getExpoPushTokenAsync({ projectId })`, i.e. the values that
 * land in push_tokens.token are Expo tokens (`ExponentPushToken[...]`), not
 * FCM registration ids or APNs device tokens. Expo tokens are only
 * resolvable by Expo's push service, so an FCM/APNs client would reject
 * every single token this system actually has. Expo itself fans out to
 * FCM/APNs behind that token. If owner-mobile ever moves off Expo
 * (bare workflow + `getDevicePushTokenAsync`), a sibling FcmPushProvider
 * implementing the same PushProvider interface is the change to make.
 *
 * API: POST https://exp.host/--/api/v2/push/send
 * Docs behaviour this implements:
 *  - up to 100 messages per request (we chunk);
 *  - HTTP 200 with `{ data: PushTicket[] }`, one ticket per message,
 *    in request order;
 *  - a ticket is `{ status: 'ok', id }` or
 *    `{ status: 'error', message, details?: { error?: ExpoErrorCode } }`;
 *  - a request-level failure returns `{ errors: [...] }` and/or a non-2xx.
 *
 * NOTE ON RECEIPTS: an `ok` ticket means Expo accepted the message, not that
 * the device received it, so this provider reconciles only up to `sent` —
 * exactly what notification_delivery_status distinguishes ('sent' vs
 * 'delivered'). The second endpoint (/push/getReceipts) is a separate,
 * DELAYED pass and lives in ./expo-receipts.provider.ts +
 * ./receipt-reconciliation.service.ts; it is what moves a row on to
 * `delivered` (or to `failed`, revoking the token, on a late
 * `DeviceNotRegistered`). The (ticket id, token) pairs it needs are handed
 * over by PushDeliveryService via notification_deliveries.provider_tickets.
 */

/** Expo `details.error` codes that mean "this token is dead, stop using it". */
const EXPO_INVALID_TOKEN_ERRORS = new Set(['DeviceNotRegistered']);
/** Expo `details.error` codes that are worth retrying. */
const EXPO_TRANSIENT_ERRORS = new Set(['MessageRateExceeded', 'TooManyExperienceIds']);

/** Max messages Expo accepts in a single /push/send call. */
const EXPO_MAX_BATCH = 100;

interface ExpoTicket {
  status?: string;
  id?: string;
  message?: string;
  details?: { error?: string } | null;
}

interface ExpoSendResponse {
  data?: ExpoTicket[];
  errors?: Array<{ code?: string; message?: string }>;
}

export interface ExpoPushProviderOptions {
  apiUrl: string;
  accessToken?: string | undefined;
  timeoutMs: number;
  /** Injectable for tests; defaults to global fetch (Node >= 18). */
  fetchImpl?: typeof fetch;
}

export class ExpoPushProvider implements PushProvider {
  readonly name = 'expo';

  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ExpoPushProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /**
   * Expo accepts unauthenticated sends unless the project has "enhanced push
   * security" enabled, so a missing EXPO_ACCESS_TOKEN is not by itself an
   * unconfigured provider. What makes this provider usable at all is being
   * explicitly selected (PUSH_PROVIDER=expo) and having a reachable endpoint
   * plus a fetch implementation.
   */
  isConfigured(): boolean {
    return Boolean(this.options.apiUrl) && typeof this.fetchImpl === 'function';
  }

  async send(messages: PushMessage[]): Promise<PushOutcome[]> {
    if (messages.length === 0) return [];

    const outcomes: PushOutcome[] = [];
    for (let i = 0; i < messages.length; i += EXPO_MAX_BATCH) {
      const chunk = messages.slice(i, i + EXPO_MAX_BATCH);
      outcomes.push(...(await this.sendChunk(chunk)));
    }
    return outcomes;
  }

  private async sendChunk(messages: PushMessage[]): Promise<PushOutcome[]> {
    const body = messages.map((m) => ({
      to: m.token,
      title: m.title,
      body: m.body,
      data: m.data,
      sound: 'default',
      priority: 'high',
    }));

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'accept-encoding': 'gzip, deflate',
    };
    if (this.options.accessToken) {
      headers.authorization = `Bearer ${this.options.accessToken}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.options.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      // Network error / DNS / timeout — always worth retrying.
      const reason = error instanceof Error ? error.message : String(error);
      return messages.map((m) => ({
        token: m.token,
        status: 'transient_failure' as const,
        error: `Expo push request failed: ${reason}`,
      }));
    }

    if (!response.ok) {
      const text = await safeText(response);
      // 429 and 5xx are retryable; every other non-2xx (400/401/403/413) is
      // a request we must not repeat unchanged.
      const transient = response.status === 429 || response.status >= 500;
      return messages.map((m) => ({
        token: m.token,
        status: transient ? ('transient_failure' as const) : ('permanent_failure' as const),
        error: `Expo push HTTP ${response.status}: ${truncate(text)}`,
      }));
    }

    let parsed: ExpoSendResponse;
    try {
      parsed = (await response.json()) as ExpoSendResponse;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return messages.map((m) => ({
        token: m.token,
        status: 'transient_failure' as const,
        error: `Expo push response was not JSON: ${reason}`,
      }));
    }

    if (parsed.errors?.length) {
      const reason = parsed.errors.map((e) => e.message ?? e.code ?? 'unknown').join('; ');
      return messages.map((m) => ({
        token: m.token,
        status: 'permanent_failure' as const,
        error: `Expo push rejected the request: ${truncate(reason)}`,
      }));
    }

    const tickets = parsed.data ?? [];
    return messages.map((m, idx) => this.ticketToOutcome(m, tickets[idx]));
  }

  private ticketToOutcome(message: PushMessage, ticket: ExpoTicket | undefined): PushOutcome {
    if (!ticket) {
      // Expo returned fewer tickets than messages: we genuinely do not know
      // what happened to this one, so do not claim success.
      return {
        token: message.token,
        status: 'transient_failure',
        error: 'Expo push returned no ticket for this message',
      };
    }

    if (ticket.status === 'ok') {
      return {
        token: message.token,
        status: 'ok',
        ...(ticket.id ? { providerMessageId: ticket.id } : {}),
      };
    }

    const code = ticket.details?.error;
    const reason = `Expo push error${code ? ` (${code})` : ''}: ${ticket.message ?? 'no message'}`;

    if (code && EXPO_INVALID_TOKEN_ERRORS.has(code)) {
      return { token: message.token, status: 'invalid_token', error: reason };
    }
    if (code && EXPO_TRANSIENT_ERRORS.has(code)) {
      return { token: message.token, status: 'transient_failure', error: reason };
    }
    // MessageTooBig, MismatchSenderId, InvalidCredentials and any unknown
    // code: retrying the identical payload cannot help.
    return { token: message.token, status: 'permanent_failure', error: reason };
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable body>';
  }
}

function truncate(value: string, max = 300): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}
