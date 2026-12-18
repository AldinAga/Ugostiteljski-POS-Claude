/**
 * The gateway's side of the cloud's `/fiscal/storno-approval-threshold` routes. The owner sets the
 * threshold in the cloud; this gateway pulls it, as itself (its own device id and credential).
 * Tenant and location come from the credential on the cloud side, never from this request.
 */

/** A threshold the owner set that this gateway has not confirmed yet. */
export interface PendingStornoThreshold {
  locationId: string;
  thresholdMinor: number;
  version: number;
}

/**
 * `ok`: the cloud recorded the version as applied (also when it was already recorded).
 * `unknown`: the cloud never issued that version for this location (404).
 * `stale`: the cloud already confirmed a newer version (409); the local value must not be reverted.
 */
export type StornoThresholdAck = 'ok' | 'unknown' | 'stale';

/** Every method throws when the call does not end in a readable answer; the puller retries later. */
export interface StornoThresholdClient {
  pending(): Promise<PendingStornoThreshold | null>;
  acknowledge(version: number): Promise<StornoThresholdAck>;
}

export interface HttpStornoThresholdClientOptions {
  /** Cloud API base including the `/api/v1` prefix (`config.cloudApiBaseUrl`). */
  baseUrl: string;
  deviceId: string;
  deviceCredential: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const PATH = '/fiscal/storno-approval-threshold';
const MAX_VERSION = 2147483647;

/** A body the gateway cannot trust is refused whole: a wrong threshold is worse than an old one. */
function readPending(body: unknown): PendingStornoThreshold | null {
  if (!body || typeof body !== 'object')
    throw new Error(`Cloud GET ${PATH}/pending: unreadable body`);
  const { pending } = body as { pending?: unknown };
  if (pending === null) return null;
  if (!pending || typeof pending !== 'object') {
    throw new Error(`Cloud GET ${PATH}/pending: no pending field`);
  }
  const p = pending as Record<string, unknown>;
  if (
    typeof p.locationId !== 'string' ||
    p.locationId.length === 0 ||
    typeof p.thresholdMinor !== 'number' ||
    !Number.isSafeInteger(p.thresholdMinor) ||
    p.thresholdMinor < 0 ||
    typeof p.version !== 'number' ||
    !Number.isInteger(p.version) ||
    p.version < 1 ||
    p.version > MAX_VERSION
  ) {
    throw new Error(`Cloud GET ${PATH}/pending: invalid pending threshold`);
  }
  return { locationId: p.locationId, thresholdMinor: p.thresholdMinor, version: p.version };
}

export class HttpStornoThresholdClient implements StornoThresholdClient {
  constructor(private readonly options: HttpStornoThresholdClientOptions) {}

  private request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    const { baseUrl, deviceId, deviceCredential } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    return fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        'x-device-id': deviceId,
        'x-device-credential': deviceCredential,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
  }

  async pending(): Promise<PendingStornoThreshold | null> {
    const res = await this.request('GET', `${PATH}/pending`);
    if (!res.ok) throw new Error(`Cloud GET ${PATH}/pending answered ${res.status}`);
    return readPending(await res.json().catch(() => null));
  }

  async acknowledge(version: number): Promise<StornoThresholdAck> {
    const res = await this.request('POST', `${PATH}/acknowledge`, { version });
    if (res.ok) return 'ok';
    if (res.status === 404) return 'unknown';
    if (res.status === 409) return 'stale';
    throw new Error(`Cloud POST ${PATH}/acknowledge answered ${res.status}`);
  }
}
