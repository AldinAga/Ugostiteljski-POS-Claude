import type { PushReceipt, PushReceiptLookup, PushReceiptProvider } from './receipt-types.js';

/**
 * Real Expo push RECEIPTS provider.
 *
 * API: POST https://exp.host/--/api/v2/push/getReceipts
 * Request:  { "ids": ["<ticket id>", ...] }        (Expo caps this at 1000)
 * Response: { "data": { "<ticket id>": { "status": "ok" }
 *                     | { "status": "error", "message": "...",
 *                         "details": { "error": "DeviceNotRegistered" } } } }
 *           plus an optional request-level { "errors": [...] }.
 *
 * Two behaviours this implements that are easy to get wrong:
 *  1. A ticket id that is simply MISSING from `data` has no receipt yet. Expo
 *     documents receipts as becoming available some time after the send (it
 *     recommends waiting ~15 minutes) and as being retained for ~24h. Absence
 *     is "ask again later", NOT a failure — so absent ids are left out of the
 *     returned map rather than synthesised as errors.
 *  2. A receipt is per TICKET, not per delivery. Mapping it back to the device
 *     token (to revoke on DeviceNotRegistered) is the caller's job, using the
 *     ticket -> token pairs persisted at send time.
 */

/** Max ticket ids Expo accepts in a single /push/getReceipts call. */
const EXPO_MAX_RECEIPT_IDS = 1000;

interface ExpoReceipt {
  status?: string;
  message?: string;
  details?: { error?: string } | null;
}

interface ExpoReceiptsResponse {
  data?: Record<string, ExpoReceipt> | null;
  errors?: Array<{ code?: string; message?: string }>;
}

export interface ExpoReceiptsProviderOptions {
  apiUrl: string;
  accessToken?: string | undefined;
  timeoutMs: number;
  /** Injectable for tests; defaults to global fetch (Node >= 18). */
  fetchImpl?: typeof fetch;
}

export class ExpoReceiptsProvider implements PushReceiptProvider {
  readonly name = 'expo-receipts';

  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ExpoReceiptsProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.options.apiUrl) && typeof this.fetchImpl === 'function';
  }

  async getReceipts(ticketIds: string[]): Promise<PushReceiptLookup> {
    if (ticketIds.length === 0) return { receipts: {} };

    const receipts: Record<string, PushReceipt> = {};
    for (let i = 0; i < ticketIds.length; i += EXPO_MAX_RECEIPT_IDS) {
      const chunk = ticketIds.slice(i, i + EXPO_MAX_RECEIPT_IDS);
      const result = await this.fetchChunk(chunk);
      // A chunk-level failure is a lookup-level failure: we deliberately do
      // not return a half-answer that a caller could mistake for "the rest
      // have no receipt yet".
      if (result.transientError || result.permanentError) return result;
      Object.assign(receipts, result.receipts);
    }
    return { receipts };
  }

  private async fetchChunk(ids: string[]): Promise<PushReceiptLookup> {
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
        body: JSON.stringify({ ids }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { receipts: {}, transientError: `Expo receipts request failed: ${reason}` };
    }

    if (!response.ok) {
      const text = await safeText(response);
      const transient = response.status === 429 || response.status >= 500;
      const message = `Expo receipts HTTP ${response.status}: ${truncate(text)}`;
      return transient
        ? { receipts: {}, transientError: message }
        : { receipts: {}, permanentError: message };
    }

    let parsed: ExpoReceiptsResponse;
    try {
      parsed = (await response.json()) as ExpoReceiptsResponse;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { receipts: {}, transientError: `Expo receipts response was not JSON: ${reason}` };
    }

    if (parsed.errors?.length) {
      const reason = parsed.errors.map((e) => e.message ?? e.code ?? 'unknown').join('; ');
      return {
        receipts: {},
        permanentError: `Expo rejected the receipts request: ${truncate(reason)}`,
      };
    }

    const receipts: Record<string, PushReceipt> = {};
    for (const [ticketId, receipt] of Object.entries(parsed.data ?? {})) {
      if (!receipt || typeof receipt !== 'object') continue;
      if (receipt.status === 'ok') {
        receipts[ticketId] = { status: 'ok' };
        continue;
      }
      const code = receipt.details?.error;
      receipts[ticketId] = {
        status: 'error',
        error: `Expo receipt error${code ? ` (${code})` : ''}: ${receipt.message ?? 'no message'}`,
        ...(code ? { errorCode: code } : {}),
      };
    }
    return { receipts };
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
